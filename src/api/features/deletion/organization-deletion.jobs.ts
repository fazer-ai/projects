// NOTE: fazer-ai/projects#885 (docs/deletion.md). The jobs of a scheduled organization deletion:
// - `organization_deletion` at the due date, in three steps, each safe to run again:
//   1. one transaction, under the organization's row lock, checks the request is still open and due,
//      hides the organization (`deleted_at`, which every way into it reads, so nobody reaches it any
//      more), drops its pending jobs and closes its pushes not handed out yet, and commits; right after
//      it, the members' sockets in it close, its keys and OAuth tokens are revoked, and every bucket
//      key the organization holds is listed onto the request a page at a time, each page its own
//      transaction, going on in the next run when the listing outlives its budget;
//   2. with no transaction open, those keys are deleted from the bucket in bounded batches, the
//      progress kept on the request; a key the bucket refuses goes to the end of the list and the
//      others go on; while one is refused (or the bucket is turned off) the job comes back for
//      another try in five minutes, with the organization hidden and its rows intact, and a run that
//      deleted objects hands step 3 to the next run, so each run fits in one claim;
//   3. one transaction, under the lock again, adds any key that appeared since step 1, deletes every
//      row of the organization from every table that names it (the list below, held to the catalog
//      by a test) and then the organization, and marks the request executed;
// - `deletion_objects` deletes the keys once more a day later (a PUT that started before its URL
//   expired may still be streaming at the first delete, as the attachments sweep knows), and clears
//   them from the request; it keeps trying while the bucket refuses;
// - in both, only a trouble that passes (`willPass`) sends the job back with its attempts untouched;
//   any other error is the queue's to retry and then to show as DEAD (docs/jobs.md);
// - `organization_deletion_warning` a week before the due date: the owners' e-mail;
// - `organization_deletion_notice` one owner's e-mail (`organization-deletion.notices.ts`).
// The jobs name no organization (`org_id` null): the purge deletes every job of the organization, and
// these must outlive it. Each runs its work in the organization, under its row-level policies, so a
// bug in a statement cannot reach another organization's rows. No bucket I/O happens inside a
// transaction, and the keys are on the request before any row goes, so an object never outlives the
// last row a later pass acts on.

import { CLOCK_SKEW_MS } from "@/api/features/attachments/attachments.jobs";
import { deleteObject } from "@/api/features/attachments/attachments.storage";
import { releaseDuplicatesOfOrganization } from "@/api/features/bug-reports/bug-reports.service";
import {
  type ClaimedJob,
  type JobHandler,
  type JobResult,
  registerJobHandler,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import {
  objectKey,
  PHOTO_SIZES,
  type PhotoSize,
} from "@/api/features/core/principals/photos.service";
import { bucketOf } from "@/api/features/deletion/deletion.rules";
import {
  activeOwnerIds,
  ORGANIZATION_DELETION_NOTICE_KIND,
  planOwnerNotices,
  runOwnerNotice,
  sendOwnerNotice,
} from "@/api/features/deletion/organization-deletion.notices";
import {
  deletionJobKey,
  ORGANIZATION_DELETION_KIND,
  ORGANIZATION_DELETION_WARNING_KIND,
} from "@/api/features/deletion/organization-deletion.service";
import {
  EMAIL_SENDING,
  PUSH_SENDING,
} from "@/api/features/notifications/comment-retraction";
import { invalidateEntitlements } from "@/api/features/plans/plans";
import {
  abortMultipart,
  exportObjectsOf,
  removeLocal,
  removePrefix,
} from "@/api/features/portability/exports.storage";
import { dropOwnedArchive } from "@/api/features/portability/imports.service";
import { closeUserSocketsIn } from "@/api/features/realtime/realtime.service";
import {
  isCommitCutShort,
  isTransientDatabaseError,
  isWriteConflictError,
} from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { lockOrganization } from "@/shared/organizations";

export const DELETION_OBJECTS_KIND = "deletion_objects";
// NOTE: the second delete of every key waits this long after the first, the attachments sweep's
// tombstone day: a PUT that started before its URL expired may still be streaming when the first
// delete runs.
export const DELETION_OBJECTS_SECOND_PASS_MS = 24 * 60 * 60_000;
// NOTE: a bucket that refuses is tried again this much later, for as long as it takes.
export const DELETION_OBJECTS_RETRY_MS = 5 * 60_000;
// NOTE: the budgets of the two transactions. A run does the hide (re-run, cheap, on every run) and
// then one heavy step at most, the rows or a bucket pass, so a run stays inside the queue's claim
// lifetime (`JOBS_CLAIM_TTL_MS`, 5 minutes) and the reaper never hands a live purge to another
// replica: hide 1 minute plus rows 3, or plus a pass of 1.
const HIDE_TIMEOUT_MS = 60_000;
const PURGE_TIMEOUT_MS = 60_000;
// NOTE: the rows go a batch at a time, each batch its own transaction, for at most this long per run
// (the next run goes on from the rows left), so a large organization never needs one transaction
// longer than the claim: hide 1 minute, batches 2, the last transaction 1.
export const DELETION_ROWS_RUN_BUDGET_MS = 2 * 60_000;
const DELETION_ROWS_BATCH = 2000;
// NOTE: an export's unfinished upload is aborted inside a batch's transaction, so a bucket that hangs
// gives up well before the batch's own timeout.
const EXPORT_ABORT_TIMEOUT_MS = 5_000;
const ROW_BATCH_TIMEOUT_MS = 30_000;
// NOTE: the tables whose rows reference rows of the same table with `ON DELETE RESTRICT` (a reply's
// root comment, a subproject's parent): a batch takes only rows nothing else of the table points at.
const SELF_REFERENCING: Partial<
  Record<(typeof PURGED_TABLES)[number], string>
> = {
  comments: "parent_id",
  projects: "parent_id",
};

// NOTE: every table with an `org_id`, in an order the foreign keys accept (a row before the rows it
// references). `integration-tests/organization-deletion.test.ts` reads the catalog and fails naming
// a table with `org_id` that is neither here nor in `KEPT_TABLES`, so a new table cannot be left
// behind by a deletion.
export const PURGED_TABLES = [
  "jobs",
  "exports",
  "personal_export_requests",
  "import_items",
  "imports",
  "notifications",
  "activities",
  "idempotency_keys",
  "entity_links",
  "entity_subscriptions",
  "saved_views",
  "request_usage_daily",
  "request_windows",
  "mcp_oauth_access_tokens",
  "mcp_oauth_refresh_tokens",
  "mcp_oauth_authorization_codes",
  "mcp_oauth_client_approvals",
  "mcp_oauth_pending_authorizations",
  "api_keys",
  "attachment_attempts",
  "attachments",
  // NOTE: fazer-ai/projects#654. The problems its members reported while in it: a capture shows the
  // organization's own work, so it goes with it. The operator's deliveries go with each report.
  "bug_report_attachments",
  "bug_report_messages",
  "bug_reports",
  "bug_report_submissions",
  "bug_report_reply_submissions",
  "comment_reactions",
  "comments",
  "task_waits",
  "task_completions",
  "task_recurrences",
  "reminders",
  // NOTE: fazer-ai/projects#1033.
  "agent_sessions",
  // NOTE: fazer-ai/projects#1317.
  "task_merges",
  "task_assignees",
  "task_labels",
  "tasks",
  "labels",
  "project_access_paths",
  "project_members",
  "profile_photos",
  "projects",
  "task_statuses",
  "task_workflows",
  "organization_invites",
  "organization_slugs",
  "org_community_grants",
  "org_billing",
  "organization_members",
] as const;

// NOTE: what a deletion keeps on purpose: the Marco Civil's access records, kept 6 months whatever
// happens to the account or the organization (docs/legal-records.md), the request itself, the
// record of the deletion, and the instance operator's record of its suspensions (fazer-ai/projects#887),
// which outlives the organization.
export const KEPT_TABLES = [
  "access_records",
  "deletion_requests",
  "operator_audit",
] as const;

type PurgeOutcome =
  | { kind: "executed"; members: bigint[]; keys: number }
  | { kind: "retry"; runAt: Date }
  | { kind: "skipped"; reason: "settled" | "not_due" | "missing" };

// NOTE: the listing of the keys after the hide, a page at a time and table by table in this order, each
// page its own transaction; `objects_inventory` keeps where it stands (`{ table, after }`, the last id
// listed), null once done. A listing that outlives its budget goes on in the next run, so a large
// organization never holds a transaction longer than a page, and the hide is never undone by it.
const INVENTORY_TABLES = [
  "attachments",
  "attachment_attempts",
  "profile_photos",
  "exports",
] as const;
type InventoryTable = (typeof INVENTORY_TABLES)[number];
type InventoryCursor = { table: InventoryTable; after: string | null };
const INVENTORY_START: InventoryCursor = {
  table: INVENTORY_TABLES[0],
  after: null,
};
export const DELETION_INVENTORY_BUDGET_MS = 60_000;
const DELETION_INVENTORY_PAGE = 2000;
const INVENTORY_PAGE_TIMEOUT_MS = 30_000;

function cursorOf(raw: unknown): InventoryCursor | null {
  const value = raw as { table?: unknown; after?: unknown } | null;
  if (!value || typeof value !== "object") return null;
  const table = INVENTORY_TABLES.find((t) => t === value.table);
  if (!table) return null;
  return {
    table,
    after: typeof value.after === "string" ? value.after : null,
  };
}

function photoKeys(
  photos: Array<{ id: string; project_id: bigint | null }>,
): string[] {
  return photos.flatMap((photo) =>
    (Object.keys(PHOTO_SIZES) as PhotoSize[]).map((size) =>
      objectKey({ id: photo.id, projectId: photo.project_id }, size),
    ),
  );
}

// NOTE: one page of `table` past `after`, by id, and the keys its rows name, in their order. The sort
// names the table's column: a bare `id` would sort by the `id::text` the page selects, out of the
// order the cursor compares in (10 before 9).
async function inventoryPage(
  tx: TransactionClient,
  orgId: bigint,
  cursor: InventoryCursor,
  size: number,
): Promise<{ keys: string[]; last: string | null; full: boolean }> {
  if (cursor.table === "attachments") {
    const rows = await tx.$queryRaw<
      Array<{ id: string; storage_key: string; upload_key: string | null }>
    >`SELECT id::text AS id, storage_key, upload_key FROM attachments
      WHERE org_id = ${orgId} AND (${cursor.after}::bigint IS NULL OR id > ${cursor.after}::bigint)
      ORDER BY attachments.id LIMIT ${size}`;
    return {
      keys: rows.flatMap((r) =>
        r.upload_key ? [r.storage_key, r.upload_key] : [r.storage_key],
      ),
      last: rows.at(-1)?.id ?? null,
      full: rows.length === size,
    };
  }
  if (cursor.table === "exports") {
    const rows = await tx.$queryRaw<
      Array<{ id: string; uuid: string; staging: unknown; checkpoint: unknown }>
    >`SELECT id::text AS id, uuid::text AS uuid, staging, checkpoint FROM exports
      WHERE org_id = ${orgId} AND (${cursor.after}::bigint IS NULL OR id > ${cursor.after}::bigint)
      ORDER BY exports.id LIMIT ${size}`;
    return {
      keys: rows.flatMap((r) => exportObjectsOf(r).bucketKeys),
      last: rows.at(-1)?.id ?? null,
      full: rows.length === size,
    };
  }
  if (cursor.table === "attachment_attempts") {
    const rows = await tx.$queryRaw<Array<{ id: string; key: string }>>`
      SELECT id::text AS id, key FROM attachment_attempts
      WHERE org_id = ${orgId} AND (${cursor.after}::bigint IS NULL OR id > ${cursor.after}::bigint)
      ORDER BY attachment_attempts.id LIMIT ${size}`;
    return {
      keys: rows.map((r) => r.key),
      last: rows.at(-1)?.id ?? null,
      full: rows.length === size,
    };
  }
  const rows = await tx.$queryRaw<
    Array<{ id: string; project_id: bigint | null }>
  >`SELECT id::text AS id, project_id FROM profile_photos
    WHERE org_id = ${orgId} AND storage = 'BUCKET'
      AND (${cursor.after}::uuid IS NULL OR id > ${cursor.after}::uuid)
    ORDER BY profile_photos.id LIMIT ${size}`;
  return {
    keys: photoKeys(rows),
    last: rows.at(-1)?.id ?? null,
    full: rows.length === size,
  };
}

// NOTE: step 1c, the listing of the keys, from where `objects_inventory` stands, for at most
// `budgetMs` (one page at least). Each page runs under the organization's lock with the request still
// open, appends to the list only the keys not on it yet, in their order (a position in the list never
// moves), and moves the cursor in the same transaction, so a run that stops anywhere loses nothing and
// lists nothing twice. Answers `complete` once every table was listed, `paused` past the budget.
// Exported for the tests.
export async function inventoryKeys(
  requestId: bigint,
  orgId: bigint,
  now: Date,
  options: { page?: number; budgetMs?: number } = {},
): Promise<"complete" | "paused" | Skipped> {
  const size = options.page ?? DELETION_INVENTORY_PAGE;
  const budgetMs = options.budgetMs ?? DELETION_INVENTORY_BUDGET_MS;
  const started = Date.now();
  let worked = false;
  for (;;) {
    if (worked && Date.now() - started >= budgetMs) return "paused";
    const step = await prisma.$transaction(
      async (tx): Promise<"complete" | "more" | Skipped> => {
        const open = await lockOpen(tx, requestId, orgId, now);
        if (open.kind !== "open") return open;
        const cursor = cursorOf(open.request.objects_inventory);
        if (!cursor) return "complete";
        const page = await inventoryPage(tx, orgId, cursor, size);
        await appendKeys(tx, requestId, page.keys);
        const at = INVENTORY_TABLES.indexOf(cursor.table);
        const next: InventoryCursor | null = page.full
          ? { table: cursor.table, after: page.last }
          : at + 1 < INVENTORY_TABLES.length
            ? { table: INVENTORY_TABLES[at + 1] as InventoryTable, after: null }
            : null;
        await tx.$executeRaw`
          UPDATE deletion_requests
          SET objects_inventory = ${next ? JSON.stringify(next) : null}::jsonb
          WHERE id = ${requestId}`;
        return next ? "more" : "complete";
      },
      { timeout: INVENTORY_PAGE_TIMEOUT_MS, maxWait: 10_000 },
    );
    if (step !== "more") return step;
    worked = true;
  }
}

async function bucketKeysOf(
  tx: TransactionClient,
  orgId: bigint,
): Promise<string[]> {
  const [attachments, attempts, photos, exports] = await Promise.all([
    tx.$queryRaw<Array<{ storage_key: string; upload_key: string | null }>>`
      SELECT storage_key, upload_key FROM attachments WHERE org_id = ${orgId}`,
    tx.$queryRaw<Array<{ key: string }>>`
      SELECT key FROM attachment_attempts WHERE org_id = ${orgId}`,
    tx.$queryRaw<Array<{ id: string; project_id: bigint | null }>>`
      SELECT id::text AS id, project_id FROM profile_photos
      WHERE org_id = ${orgId} AND storage = 'BUCKET'`,
    tx.$queryRaw<
      Array<{ uuid: string; staging: unknown; checkpoint: unknown }>
    >`SELECT uuid::text AS uuid, staging, checkpoint FROM exports WHERE org_id = ${orgId}`,
  ]);
  const keys = new Set<string>();
  for (const row of attachments) {
    keys.add(row.storage_key);
    if (row.upload_key) keys.add(row.upload_key);
  }
  for (const row of attempts) keys.add(row.key);
  for (const key of photoKeys(photos)) keys.add(key);
  for (const row of exports)
    for (const key of exportObjectsOf(row).bucketKeys) keys.add(key);
  return [...keys];
}

// NOTE: the keys not on the request yet, added at its end in their order, in the database: a pass over
// the bucket counts its progress (`objects_done`) as a position in this list, which appending keeps.
async function appendKeys(
  tx: TransactionClient,
  requestId: bigint,
  found: string[],
): Promise<void> {
  const keys = [...new Set(found)];
  if (keys.length === 0) return;
  await tx.$executeRaw`
    UPDATE deletion_requests SET object_keys = object_keys || ARRAY(
      SELECT u.k FROM unnest(${keys}::text[]) WITH ORDINALITY AS u(k, n)
      LEFT JOIN unnest(object_keys) AS e(k) ON e.k = u.k
      WHERE e.k IS NULL ORDER BY u.n
    )
    WHERE id = ${requestId}`;
}

type DeletionRequestRow = {
  id: bigint;
  canceled_at: Date | null;
  executed_at: Date | null;
  due_at: Date;
  objects_total: number;
  objects_done: number;
  objects_second_pass_at: Date | null;
  objects_inventory: unknown;
};

type Skipped = Extract<PurgeOutcome, { kind: "skipped" }>;
type Open = { kind: "open"; request: DeletionRequestRow } | Skipped;

// NOTE: the request still open and due, read under the organization's lock. `FOR UPDATE`, not the
// membership changes' `FOR NO KEY UPDATE`: it also holds off the `KEY SHARE` every insert naming the
// organization takes through its foreign key, so no row lands in it meanwhile, and no cancel runs
// beside it.
// NOTE: only how many keys the list has, never the list: whoever needs keys reads a page of them.
async function lockOpen(
  tx: TransactionClient,
  requestId: bigint,
  orgId: bigint,
  now: Date,
): Promise<Open> {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
  const [request] = await tx.$queryRaw<DeletionRequestRow[]>`
    SELECT id, canceled_at, executed_at, due_at,
      cardinality(object_keys) AS objects_total, objects_done, objects_second_pass_at, objects_inventory
    FROM deletion_requests
    WHERE id = ${requestId} AND org_id = ${orgId} FOR UPDATE`;
  if (!request) return { kind: "skipped", reason: "missing" };
  if (request.canceled_at || request.executed_at)
    return { kind: "skipped", reason: "settled" };
  if (request.due_at.getTime() > now.getTime())
    return { kind: "skipped", reason: "not_due" };
  return { kind: "open", request };
}

type Hidden = {
  kind: "hidden";
  total: number;
  done: number;
  members: bigint[];
  // NOTE: this run hid it (the organization was still live).
  fresh: boolean;
  // NOTE: the keys are still being listed (`inventoryKeys`).
  listing: boolean;
};

// NOTE: step 1. Idempotent: a run after a bucket failure, or after a pass that ran out of time, finds
// the organization hidden already. It lists no key: the listing goes after the commit, a page at a
// time (`inventoryKeys`), so the hide never waits on how many files the organization has.
async function hideOrganization(
  requestId: bigint,
  orgId: bigint,
  now: Date,
): Promise<Skipped | Hidden> {
  return prisma.$transaction(
    async (tx): Promise<Skipped | Hidden> => {
      const open = await lockOpen(tx, requestId, orgId, now);
      if (open.kind !== "open") return open;
      const hidden = await tx.$executeRaw`
      UPDATE organizations SET deleted_at = ${now}
      WHERE id = ${orgId} AND deleted_at IS NULL`;
      // NOTE: only what could still run; the finished history goes with the row batches.
      await tx.$executeRaw`
      DELETE FROM jobs WHERE org_id = ${orgId} AND status IN ('PENDING', 'CLAIMED')`;
      // NOTE: a push or an email not handed out yet is closed here, under the same row lock its sender takes
      // (`claimForSending` reads `sent_at` under it), so a delivery job claimed before this commit finds
      // it taken and sends nothing. One already being sent stays as it is.
      await tx.$executeRaw`
      UPDATE notifications SET sent_at = ${now}, error = 'organization_deleted'
      WHERE org_id = ${orgId} AND channel IN ('PUSH', 'EMAIL') AND sent_at IS NULL
        AND (error IS NULL
          OR (error <> ${PUSH_SENDING} AND NOT starts_with(error, ${EMAIL_SENDING})))`;
      // NOTE: the undelivered activities are left as they are: the dispatcher skips a hidden
      // organization's (and locking them here, after the organization, would meet a dispatch pass
      // holding them while it waits on the organization), and they go with the row batches.
      // NOTE: the keys are listed from the rows whatever the configuration says now (a bucket
      // turned off after the files were written still holds them, and the job waits for it in
      // `deleteKeysFrom` instead of taking it for an empty one), after this commit, starting here.
      // Listed once, from the hide on: a key written after its page is kept by the batch that deletes
      // its row (`keysOfBatch`) and by the last transaction. The bucket configured now is the one the
      // files are in; with attachments off, the first pass binds it (`deleteKeysFrom`).
      const fresh = hidden > 0;
      const bucket = bucketOf(config.attachments);
      if (fresh)
        await tx.deletionRequest.update({
          where: { id: requestId },
          data: {
            objectsInventory: INVENTORY_START,
            ...(bucket ? { objectsBucket: bucket } : {}),
          },
          select: { id: true },
        });
      const members = (
        await tx.organizationMember.findMany({
          where: { orgId },
          select: { userId: true },
        })
      ).map((m) => m.userId);
      return {
        kind: "hidden" as const,
        total: open.request.objects_total,
        done: open.request.objects_done,
        members,
        fresh,
        listing: fresh || cursorOf(open.request.objects_inventory) !== null,
      };
    },
    { timeout: HIDE_TIMEOUT_MS, maxWait: 10_000 },
  );
}

// NOTE: step 1b, right after the hide commits and without the organization's lock: its credentials
// are revoked and its unused OAuth codes consumed. Not in the hide's transaction, whose `FOR UPDATE`
// on the organization would wait on a refresh holding its token row while that refresh waits on the
// organization to insert the new pair (the revocation deadlock of docs/organizations.md); from the
// hide on, every credential check already refuses a hidden organization (`liveAgent`,
// `verifyApiKeyToken`), so this is the record, not the gate. Idempotent.
async function revokeCredentials(orgId: bigint, now: Date): Promise<void> {
  // NOTE: best effort: a failure (a long credential history past its budget) is logged and the
  // purge goes on, since the checks already refuse and the row batches delete these rows anyway.
  try {
    await revokeIn(orgId, now);
  } catch (error) {
    logger.warn(
      { err: error, orgId: orgId.toString() },
      "organization deletion: credentials not revoked; the row batches remove them",
    );
  }
}

async function revokeIn(orgId: bigint, now: Date): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`
      UPDATE api_keys SET revoked_at = ${now} WHERE org_id = ${orgId} AND revoked_at IS NULL`;
      await tx.$executeRaw`
      UPDATE mcp_oauth_access_tokens SET revoked_at = ${now}
      WHERE org_id = ${orgId} AND revoked_at IS NULL`;
      await tx.$executeRaw`
      UPDATE mcp_oauth_refresh_tokens SET revoked_at = ${now}
      WHERE org_id = ${orgId} AND revoked_at IS NULL`;
      await tx.$executeRaw`
      UPDATE mcp_oauth_authorization_codes SET consumed_at = ${now}
      WHERE org_id = ${orgId} AND consumed_at IS NULL`;
    },
    { timeout: 30_000, maxWait: 10_000 },
  );
}

// NOTE: when the second delete of the keys may run, given the latest moment an upload URL of these
// rows could still write: a day past the later of now and that moment plus the clock margin.
export function secondPassAfter(now: Date, writableUntil: Date | null): Date {
  return new Date(
    Math.max(now.getTime(), (writableUntil?.getTime() ?? 0) + CLOCK_SKEW_MS) +
      DELETION_OBJECTS_SECOND_PASS_MS,
  );
}

function laterOf(a: Date | null, b: Date): Date {
  return a && a.getTime() > b.getTime() ? a : b;
}

// NOTE: the bucket keys and the write deadline of the rows a batch is about to delete, kept on the
// request in the same transaction, so a key never outlives the last row that names it.
async function keysOfBatch(
  tx: TransactionClient,
  table: string,
  ctids: string[],
): Promise<{ keys: string[]; writableUntil: Date | null }> {
  if (table === "attachments") {
    const rows = await tx.$queryRaw<
      Array<{
        storage_key: string;
        upload_key: string | null;
        writable_until: Date | null;
      }>
    >`SELECT storage_key, upload_key, writable_until FROM attachments
      WHERE ctid = ANY(${ctids}::tid[])`;
    return {
      keys: rows.flatMap((r) =>
        r.upload_key ? [r.storage_key, r.upload_key] : [r.storage_key],
      ),
      writableUntil: latest(rows.map((r) => r.writable_until)),
    };
  }
  if (table === "exports") {
    // NOTE: fazer-ai/projects#677. An export's zip and staging hold the organization's data: with a
    // bucket they join the list (the staging as its prefix), an unfinished upload is aborted now (its
    // parts are no object a key reaches), and with EXPORTS_DIR the files go from this disk at once.
    // Both are repeatable (a removed path and an aborted upload answer as done).
    const rows = await tx.$queryRaw<
      Array<{ uuid: string; staging: unknown; checkpoint: unknown }>
    >`SELECT uuid::text AS uuid, staging, checkpoint FROM exports
      WHERE ctid = ANY(${ctids}::tid[])`;
    const objects = rows.map(exportObjectsOf);
    const cleaned = await Promise.allSettled(
      objects.flatMap(({ localKeys, upload }) => [
        ...localKeys.map((key) => removeLocal(key)),
        ...(upload
          ? [
              abortedAfter(EXPORT_ABORT_TIMEOUT_MS, (signal) =>
                abortMultipart(upload.key, upload.uploadId, signal),
              ).catch((error: unknown) => {
                throw new BucketRefusedError(error);
              }),
            ]
          : []),
      ]),
    );
    // NOTE: Codex r28 on #893. Neither a local file nor an upload's parts is on the request's list,
    // so a refusal fails the batch (its rows stay, and the run is tried again later) instead of
    // deleting the only row that leads to them. A local file that stays is thrown before a bucket that
    // refused: the first may never pass, and the operator has to see it.
    const refused = cleaned
      .filter((c): c is PromiseRejectedResult => c.status === "rejected")
      .map((c) => c.reason as unknown);
    if (refused.length > 0)
      throw (
        refused.find((reason) => !(reason instanceof BucketRefusedError)) ??
        refused[0]
      );
    return { keys: objects.flatMap((o) => o.bucketKeys), writableUntil: null };
  }
  if (table === "imports") {
    // NOTE: fazer-ai/projects#969. A run started over the API keeps the server's own copy of its archive
    // (the organization's data) on this disk while it waits: it goes now, with the row that names it.
    // A file the operator handed the CLI is theirs and stays.
    const rows = await tx.$queryRaw<
      Array<{ archive_path: string | null; options: unknown }>
    >`SELECT archive_path, options FROM imports WHERE ctid = ANY(${ctids}::tid[])`;
    await Promise.all(
      rows.map((row) =>
        dropOwnedArchive(
          { archivePath: row.archive_path, options: row.options as never },
          { bucket: false },
        ),
      ),
    );
    // NOTE: fazer-ai/projects#949 (Codex r2 on #977). An uploaded run's bucket objects join the list as
    // their prefix, deleted by the purge's own passes outside this transaction, past the last address
    // its upload handed out.
    const uploads = rows.flatMap((row) => {
      const upload = (
        row.options as {
          upload?: {
            backend?: string;
            prefix?: string;
            writableUntil?: string;
          };
        } | null
      )?.upload;
      return upload?.backend === "bucket" &&
        typeof upload.prefix === "string" &&
        upload.prefix.startsWith("imports/")
        ? [upload]
        : [];
    });
    return {
      keys: uploads.map((u) => u.prefix as string),
      writableUntil: latest(
        uploads.map((u) =>
          u.writableUntil ? new Date(u.writableUntil) : null,
        ),
      ),
    };
  }
  if (table === "attachment_attempts") {
    const rows = await tx.$queryRaw<
      Array<{ key: string; writable_until: Date | null }>
    >`SELECT key, writable_until FROM attachment_attempts WHERE ctid = ANY(${ctids}::tid[])`;
    return {
      keys: rows.map((r) => r.key),
      writableUntil: latest(rows.map((r) => r.writable_until)),
    };
  }
  if (table === "profile_photos") {
    const rows = await tx.$queryRaw<
      Array<{ id: string; project_id: bigint | null }>
    >`SELECT id::text AS id, project_id FROM profile_photos
      WHERE ctid = ANY(${ctids}::tid[]) AND storage = 'BUCKET'`;
    return {
      keys: rows.flatMap((photo) =>
        (Object.keys(PHOTO_SIZES) as PhotoSize[]).map((size) =>
          objectKey({ id: photo.id, projectId: photo.project_id }, size),
        ),
      ),
      writableUntil: null,
    };
  }
  if (table === "projects") {
    // NOTE: a project's icons go with it (`ON DELETE CASCADE`): an icon staged after the icon
    // batches ran would leave with its project, so its renditions are kept here first.
    const rows = await tx.$queryRaw<
      Array<{ id: string; project_id: bigint | null }>
    >`SELECT ph.id::text AS id, ph.project_id FROM profile_photos ph
      JOIN projects p ON p.id = ph.project_id
      WHERE p.ctid = ANY(${ctids}::tid[]) AND ph.storage = 'BUCKET'`;
    return {
      keys: rows.flatMap((photo) =>
        (Object.keys(PHOTO_SIZES) as PhotoSize[]).map((size) =>
          objectKey({ id: photo.id, projectId: photo.project_id }, size),
        ),
      ),
      writableUntil: null,
    };
  }
  return { keys: [], writableUntil: null };
}

function latest(dates: Array<Date | null>): Date | null {
  let found: Date | null = null;
  for (const date of dates)
    if (date && (!found || date.getTime() > found.getTime())) found = date;
  return found;
}

// NOTE: step 3a, the rows a batch at a time, in the order of `PURGED_TABLES`, each batch its own
// transaction under the organization's lock and with the request still open, for at most `budgetMs`.
// Answers `complete` with every table empty, `paused` past the budget (the next run goes on from the
// rows left), or the reason it stopped. Exported for the tests.
export async function deleteRowBatches(
  requestId: bigint,
  orgId: bigint,
  now: Date,
  budgetMs: number = DELETION_ROWS_RUN_BUDGET_MS,
): Promise<"complete" | "paused" | Skipped> {
  const started = Date.now();
  let worked = false;
  for (const table of PURGED_TABLES) {
    // NOTE: the memberships go in the last transaction, all at once: a batch could take the last
    // active owner while members stay, which the deferred owner check refuses at commit.
    if (table === "organization_members") continue;
    if (table === "bug_reports") await releaseDuplicatesOfOrganization(orgId);
    for (;;) {
      if (worked && Date.now() - started >= budgetMs) return "paused";
      const step = await prisma.$transaction(
        async (tx): Promise<number | Skipped> => {
          const open = await lockOpen(tx, requestId, orgId, now);
          if (open.kind !== "open") return open;
          const parent = SELF_REFERENCING[table];
          const leaves = parent
            ? `AND NOT EXISTS (SELECT 1 FROM "${table}" c WHERE c.org_id = t.org_id AND c."${parent}" = t.id)`
            : "";
          const picked = await tx.$queryRawUnsafe<Array<{ ctid: string }>>(
            `SELECT t.ctid::text AS ctid FROM "${table}" t WHERE t.org_id = $1 ${leaves} LIMIT ${DELETION_ROWS_BATCH}`,
            orgId,
          );
          if (picked.length === 0) return 0;
          const ctids = picked.map((r) => r.ctid);
          const batch = await keysOfBatch(tx, table, ctids);
          if (batch.keys.length > 0 || batch.writableUntil) {
            // NOTE: appended in the database, only the keys not on the list yet (most were listed
            // by the hide), and written only when something changes, so a batch never copies the
            // whole list. One set difference per batch (EXCEPT hashes both sides), never a scan of
            // the list per key, so a batch costs the list's length once however many files it has.
            const secondPassAt = secondPassAfter(now, batch.writableUntil);
            await tx.$executeRaw`
              UPDATE deletion_requests SET
                object_keys = object_keys || ARRAY(
                  SELECT unnest(${batch.keys}::text[])
                  EXCEPT SELECT unnest(object_keys)
                ),
                objects_second_pass_at = GREATEST(objects_second_pass_at, ${secondPassAt})
              WHERE id = ${requestId}
                AND (
                  EXISTS (
                    SELECT unnest(${batch.keys}::text[])
                    EXCEPT SELECT unnest(object_keys)
                  )
                  OR objects_second_pass_at IS NULL
                  OR objects_second_pass_at < ${secondPassAt}
                )`;
          }
          await tx.$executeRawUnsafe(
            `DELETE FROM "${table}" WHERE ctid = ANY($1::tid[])`,
            ctids,
          );
          return picked.length;
        },
        { timeout: ROW_BATCH_TIMEOUT_MS, maxWait: 10_000 },
      );
      if (typeof step !== "number") return step;
      // NOTE: only an empty batch ends a table: a batch of a self-referencing table takes only its
      // leaves, and the rows they pointed at are leaves for the next one.
      if (step === 0) break;
      worked = true;
    }
  }
  return "complete";
}

// NOTE: step 3b, once every key listed on the request was deleted from the bucket and the batches
// emptied every table.
async function deleteRows(
  requestId: bigint,
  orgId: bigint,
  members: bigint[],
  now: Date,
): Promise<PurgeOutcome> {
  return prisma.$transaction(
    async (tx): Promise<PurgeOutcome> => {
      const open = await lockOpen(tx, requestId, orgId, now);
      if (open.kind !== "open") return open;
      // NOTE: a key written between the bucket pass and now (a server write that had already passed
      // its check) is listed here too, so its object is still reached: by the second pass below.
      await appendKeys(tx, requestId, await bucketKeysOf(tx, orgId));
      // NOTE: a key added since the bucket pass (an upload or an icon staged around the hide, kept
      // by a batch or found here) has not been deleted once yet: it is saved and the pass runs
      // again before anything is settled, so no object waits for the second delete to go.
      const listed = await lockOpen(tx, requestId, orgId, now);
      if (listed.kind !== "open") return listed;
      const total = listed.request.objects_total;
      if (total > listed.request.objects_done)
        return { kind: "retry", runAt: now };
      // NOTE: the last moment a signed upload URL of the organization could still write: the second
      // delete waits past it (and the clock margin), as the attachments sweep does, so a PUT that
      // lands late still meets a delete after it.
      const [writable] = await tx.$queryRaw<Array<{ until: Date | null }>>`
        SELECT GREATEST(
          (SELECT max(writable_until) FROM attachments WHERE org_id = ${orgId}),
          (SELECT max(writable_until) FROM attachment_attempts WHERE org_id = ${orgId})
        ) AS until`;
      const secondPassAt = laterOf(
        open.request.objects_second_pass_at,
        secondPassAfter(now, writable?.until ?? null),
      );
      for (const table of PURGED_TABLES)
        await tx.$executeRawUnsafe(
          `DELETE FROM "${table}" WHERE org_id = $1`,
          orgId,
        );
      await tx.$executeRaw`DELETE FROM organizations WHERE id = ${orgId}`;
      await tx.deletionRequest.update({
        where: { id: requestId },
        data: {
          executedAt: now,
          settledAt: now,
          objectsDone: 0,
          objectsFirstDeletedAt: now,
          objectsSecondPassAt: secondPassAt,
          ...(total === 0 ? { objectsDeletedAt: now } : {}),
        },
        select: { id: true },
      });
      if (total > 0)
        await upsertJob(tx, {
          kind: DELETION_OBJECTS_KIND,
          dedupeKey: deletionJobKey(requestId),
          payload: {
            requestId: requestId.toString(),
            orgId: orgId.toString(),
          },
          runAt: secondPassAt,
          orgId: null,
        });
      return { kind: "executed", members, keys: total };
    },
    { timeout: PURGE_TIMEOUT_MS, maxWait: 10_000 },
  );
}

// NOTE: what hiding the organization does outside the database, right after it commits, before any
// bucket work: the members' open sockets in it close (the realtime handler trusts the organization a
// socket was opened in) and its plan is read again. Their sockets in other organizations stay.
function afterHide(orgId: bigint, members: bigint[]): void {
  invalidateEntitlements(orgId);
  for (const member of members) closeUserSocketsIn(orgId, member);
}

// NOTE: the deletion itself. Exported for the tests, which drive it with a controlled clock through
// the queue (`runTickOnce({ now })`) or directly. A run that hid the organization or deleted objects
// from the bucket hands what is left to the next run (at once), so each run fits in one claim.
export async function purgeOrganization(
  requestId: bigint,
  orgId: bigint,
  now: Date,
  options: { inventoryPage?: number; inventoryBudgetMs?: number } = {},
): Promise<PurgeOutcome> {
  return runInOrganization(orgId, null, async () => {
    const hidden = await hideOrganization(requestId, orgId, now);
    if (hidden.kind !== "hidden") return hidden;
    afterHide(orgId, hidden.members);
    // NOTE: once, by the run that hides it: the checks already refuse a hidden organization and
    // the row batches delete the credentials, so a later run gains nothing by repeating it.
    if (hidden.fresh) await revokeCredentials(orgId, now);
    // NOTE: the listing of the keys is this run's heavy step, before any bucket pass or row batch;
    // the run that hides the organization starts it.
    if (hidden.listing) {
      const listed = await inventoryKeys(requestId, orgId, now, {
        page: options.inventoryPage,
        budgetMs: options.inventoryBudgetMs,
      });
      if (listed !== "complete" && listed !== "paused") return listed;
      return { kind: "retry", runAt: now };
    }
    if (hidden.done < hidden.total) {
      const pass = await deleteKeysFrom(requestId, "first");
      return {
        kind: "retry",
        runAt:
          pass === "failed"
            ? new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS)
            : now,
      };
    }
    const rows = await deleteRowBatches(requestId, orgId, now);
    if (rows === "paused") return { kind: "retry", runAt: now };
    if (rows !== "complete") return rows;
    return deleteRows(requestId, orgId, hidden.members, now);
  });
}

type Payload = { requestId: bigint; orgId: bigint };

function payloadOf(raw: unknown): Payload | null {
  const value = raw as { requestId?: unknown; orgId?: unknown } | null;
  try {
    if (typeof value?.requestId !== "string" || typeof value.orgId !== "string")
      return null;
    return { requestId: BigInt(value.requestId), orgId: BigInt(value.orgId) };
  } catch {
    return null;
  }
}

// NOTE: fazer-ai/projects#900. A bucket that refused work a row batch needed. It waits like any bucket
// that refuses, for as long as it takes, and never spends the job's attempts.
class BucketRefusedError extends Error {
  constructor(cause: unknown) {
    super("the bucket refused to abort an export's upload", { cause });
    this.name = "BucketRefusedError";
  }
}

// NOTE: fazer-ai/projects#900. What passes by itself: the database away or busy, a race lost to another
// transaction, a bucket that refuses. A transaction that outlived its own budget is not here, although
// a slow database can cause it: one that never fits its budget would come back forever with nobody
// told, and the queue's attempts already give a slow spell its retries.
function willPass(error: unknown): boolean {
  return (
    error instanceof BucketRefusedError ||
    isTransientDatabaseError(error) ||
    isCommitCutShort(error) ||
    isWriteConflictError(error)
  );
}

// NOTE: the end of a run that threw. Once the hide committed nobody can cancel or reach the
// organization, and past the rows the job is all that knows the keys, so a trouble that passes never
// spends the attempts: the run is tried again later from the saved progress. Anything else is thrown
// for the queue to count: retried with its backoff, then DEAD with the error, where the operator sees
// it and `retryJob` carries on from the same progress.
function retryIfItPasses(
  error: unknown,
  job: ClaimedJob,
  now: Date,
  what: string,
): JobResult {
  const about = { err: error, jobId: job.id.toString(), payload: job.payload };
  if (!willPass(error)) {
    logger.error(
      { ...about, attempt: job.attempts, maxAttempts: job.maxAttempts },
      `organization deletion: ${what} failed`,
    );
    throw error;
  }
  logger.warn(
    about,
    `organization deletion: ${what} failed, trying again later`,
  );
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
  };
}

const runPurge: JobHandler = async (job, { now }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  let outcome: Awaited<ReturnType<typeof purgeOrganization>>;
  try {
    outcome = await purgeOrganization(payload.requestId, payload.orgId, now);
    if (outcome.kind === "skipped" && outcome.reason === "not_due") {
      const due = await runInOrganization(payload.orgId, null, () =>
        prisma.deletionRequest.findUnique({
          where: { id: payload.requestId },
          select: { dueAt: true },
        }),
      );
      if (due) return { result: "reschedule", runAt: due.dueAt };
    }
  } catch (error) {
    return retryIfItPasses(error, job, now, "a purge run");
  }
  if (outcome.kind === "retry")
    return { result: "reschedule", runAt: outcome.runAt };
  if (outcome.kind === "skipped") return { result: "done" };
  afterHide(payload.orgId, outcome.members);
  logger.info(
    {
      requestId: payload.requestId.toString(),
      orgId: payload.orgId.toString(),
      keys: outcome.keys,
    },
    "organization deletion: executed",
  );
  return { result: "done" };
};

// NOTE: one pass over the bucket's work stops after this long and goes on in the next run, well
// inside the queue's claim lifetime, with its progress kept on the request.
export const DELETION_OBJECTS_PASS_BUDGET_MS = 60_000;
export const DELETION_OBJECTS_BATCH = 25;
// NOTE: one delete that hangs counts as refused after this long, so a stalled bucket sends the job
// back for another try well inside its claim instead of holding it until the reaper takes it.
export const DELETION_OBJECT_TIMEOUT_MS = 30_000;

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`bucket delete took longer than ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

// NOTE: fazer-ai/projects#900. `withDeadline`, and past the deadline the request itself is cancelled
// through its signal: a delete nobody waits for any more must not go on beside the next try.
export function abortedAfter<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return withDeadline(work(AbortSignal.timeout(ms)), ms);
}

type Pass = "complete" | "failed" | "paused";

// NOTE: how many keys a pass reads at a time, and how many batches refused whole, one after the other,
// end it: that is a bucket down, not a bad key, and it must not be asked for every key of a long list.
const DELETION_KEYS_PAGE = 1000;
export const DELETION_REFUSED_BATCHES = 4;
const REFUSED_KEYS_LOGGED = 5;

// NOTE: where a pass stands and the next keys of it, or null when the request is not in that pass
// (settled, or its rows already gone for the first, not yet for the second).
async function keysAhead(
  requestId: bigint,
  pass: "first" | "second",
): Promise<{ done: number; total: number; keys: string[] } | null> {
  const [row] = await prisma.$queryRaw<
    Array<{ done: number; total: number; keys: string[] }>
  >`SELECT objects_done AS done, cardinality(object_keys) AS total,
      object_keys[objects_done + 1 : objects_done + ${DELETION_KEYS_PAGE}::int] AS keys
    FROM deletion_requests
    WHERE id = ${requestId} AND objects_deleted_at IS NULL
      AND (executed_at IS NULL) = ${pass === "first"}`;
  return row ?? null;
}

// NOTE: saves a batch: the keys gone count as done and the refused ones move to the end of the list, so
// everything before `objects_done` was deleted and nothing after it was. A compare-and-set on the
// pass, on the position and on the batch itself still being there: a refused batch leaves the position
// where it was with other keys at it, and a run that stalled over the first ones would otherwise count
// those as deleted. The rest of the list is taken from the row, which another run may have appended to.
async function saveBatch(
  requestId: bigint,
  pass: "first" | "second",
  position: number,
  batch: string[],
  gone: string[],
  refused: string[],
): Promise<boolean> {
  const count = await prisma.$executeRaw`
    UPDATE deletion_requests SET
      object_keys = CASE WHEN ${refused.length === 0} THEN object_keys ELSE
        object_keys[1 : ${position}::int] || ${gone}::text[]
          || object_keys[${position + batch.length + 1}::int : cardinality(object_keys)]
          || ${refused}::text[] END,
      objects_done = ${position + gone.length}
    WHERE id = ${requestId} AND objects_deleted_at IS NULL
      AND (executed_at IS NULL) = ${pass === "first"}
      AND objects_done = ${position}
      AND object_keys[${position + 1}::int : ${position + batch.length}::int] = ${batch}::text[]`;
  return count === 1;
}

// NOTE: deletes the request's keys from where the pass stands on, a batch at a time, saving after each
// batch how far it got. A key the bucket refuses does not stop the others (fazer-ai/projects#900): it
// goes to the end of the list and is tried again by a later pass. Answers `complete` only with every
// key gone, `failed` when some were refused (or the bucket is turned off, which is a failure to retry,
// never an empty bucket), and `paused` past its budget. The save is a compare-and-set (`saveBatch`): a
// run whose claim expired while it stalled, and whose work another run took over, writes nothing and
// stops. Runs in the request's organization, with no transaction open.
export async function deleteKeysFrom(
  requestId: bigint,
  pass: "first" | "second",
  {
    budgetMs = DELETION_OBJECTS_PASS_BUDGET_MS,
    timeoutMs = DELETION_OBJECT_TIMEOUT_MS,
  }: { budgetMs?: number; timeoutMs?: number } = {},
): Promise<Pass> {
  let ahead = await keysAhead(requestId, pass);
  if (!ahead) return "paused";
  // NOTE: the keys this pass has yet to try, once each. The untried are always at the front.
  let left = ahead.total - ahead.done;
  // NOTE: a pass whose every key was already confirmed is complete, bucket or not.
  if (left <= 0) return "complete";
  if (!config.attachments) {
    logger.warn(
      { requestId: requestId.toString(), keys: left },
      "organization deletion: attachments are off; the objects wait in the bucket until they are back on",
    );
    return "failed";
  }
  // NOTE: the keys are in the bucket the request is bound to. A pass against another (the
  // configuration moved meanwhile) would count as deleted files it never reached, so it stops, like a
  // bucket that refuses, until the configuration names that bucket again; the operator's list says
  // why (`objectsBucketChanged`). A request with no bucket yet (hidden with attachments off) is bound
  // to this one.
  const current = bucketOf(config.attachments);
  let bound = await boundBucket(requestId);
  if (bound === undefined) return "paused";
  if (bound === null) {
    await prisma.deletionRequest.updateMany({
      where: { id: requestId, objectsBucket: null },
      data: { objectsBucket: current },
    });
    bound = await boundBucket(requestId);
  }
  if (bound !== current) {
    logger.warn(
      { requestId: requestId.toString(), bound, current },
      "organization deletion: the bucket configured is not the one the files are in; the purge waits",
    );
    return "failed";
  }
  const started = Date.now();
  let position = ahead.done;
  let keys = ahead.keys;
  let deleted = 0;
  let refusedInARow = 0;
  const refusals: string[] = [];
  let reason: unknown;
  let outOfTime = false;
  while (left > 0) {
    if (keys.length === 0) {
      ahead = await keysAhead(requestId, pass);
      if (!ahead || ahead.done !== position || ahead.keys.length === 0)
        return "paused";
      keys = ahead.keys;
    }
    const batch = keys.slice(0, Math.min(DELETION_OBJECTS_BATCH, left));
    keys = keys.slice(batch.length);
    const results = await Promise.allSettled(
      // NOTE: a key ending in `/` is an export's prefix (`exportObjectsOf`): every object under it.
      batch.map((k) =>
        abortedAfter(timeoutMs, (signal) =>
          k.endsWith("/")
            ? removePrefix("bucket", k, signal)
            : deleteObject(k, signal),
        ),
      ),
    );
    const gone = batch.filter((_, i) => results[i]?.status === "fulfilled");
    const refused = batch.filter((_, i) => results[i]?.status !== "fulfilled");
    if (!(await saveBatch(requestId, pass, position, batch, gone, refused)))
      return "paused";
    position += gone.length;
    left -= batch.length;
    deleted += gone.length;
    refusals.push(...refused);
    reason ??= results.find((r) => r.status === "rejected")?.reason;
    refusedInARow = gone.length === 0 ? refusedInARow + 1 : 0;
    if (refusedInARow >= DELETION_REFUSED_BATCHES) break;
    if (Date.now() - started >= budgetMs && left > 0) {
      outOfTime = true;
      break;
    }
  }
  if (refusals.length > 0)
    logger.warn(
      {
        err: reason,
        requestId: requestId.toString(),
        refused: refusals.length,
        keys: refusals.slice(0, REFUSED_KEYS_LOGGED),
        deleted,
      },
      "organization deletion: the bucket refused some objects; a later pass tries them again",
    );
  // NOTE: out of time goes on at once only when the pass got somewhere, or a list of refused keys
  // longer than a pass would ask the bucket for them without a pause.
  if (outOfTime && (deleted > 0 || refusals.length === 0)) return "paused";
  return refusals.length > 0 ? "failed" : "complete";
}

async function boundBucket(
  requestId: bigint,
): Promise<string | null | undefined> {
  const row = await prisma.deletionRequest.findUnique({
    where: { id: requestId },
    select: { objectsBucket: true },
  });
  return row ? row.objectsBucket : undefined;
}

// NOTE: the second delete of the purged organization's keys, a day after the first. Read and written
// in the organization the request names (its row is visible there by `org_id` even with the
// organization gone).
export async function deleteDeletedObjects(
  requestId: bigint,
  orgId: bigint,
  now: Date,
): Promise<{ done: boolean; runAt?: Date }> {
  return runInOrganization(orgId, null, async () => {
    const request = await prisma.deletionRequest.findUnique({
      where: { id: requestId },
      omit: { objectKeys: true },
    });
    if (!request || request.objectsDeletedAt || !request.executedAt)
      return { done: true };
    const secondAt =
      request.objectsSecondPassAt ??
      new Date(
        (request.objectsFirstDeletedAt ?? request.executedAt).getTime() +
          DELETION_OBJECTS_SECOND_PASS_MS,
      );
    if (now.getTime() < secondAt.getTime())
      return { done: false, runAt: secondAt };
    const pass = await deleteKeysFrom(requestId, "second");
    if (pass === "failed")
      return {
        done: false,
        runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
      };
    if (pass === "paused") return { done: false, runAt: now };
    const cleared = await prisma.$executeRaw`
      UPDATE deletion_requests
      SET object_keys = ARRAY[]::text[], objects_done = 0, objects_deleted_at = ${now}
      WHERE id = ${requestId} AND executed_at IS NOT NULL AND objects_deleted_at IS NULL
        AND objects_done = cardinality(object_keys)`;
    // NOTE: another run moved the list meanwhile: the next read says whether there is work left.
    return cleared === 1 ? { done: true } : { done: false, runAt: now };
  });
}

const runObjects: JobHandler = async (job, { now }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  try {
    const step = await deleteDeletedObjects(
      payload.requestId,
      payload.orgId,
      now,
    );
    return step.done || !step.runAt
      ? { result: "done" }
      : { result: "reschedule", runAt: step.runAt };
  } catch (error) {
    return retryIfItPasses(error, job, now, "the second pass over the bucket");
  }
};

export const DELETION_WARNING_RETRY_MS = 15 * 60_000;

// NOTE: `warned_at` says some owner was told a week before. The purge does not wait for it: an
// organization nobody could be warned about still goes at its date. The owners go one at a time, each from what is true at that moment, so a cancel in between tells nobody else. Nobody
// reached and every refusal one to retry: the whole warning comes back later, unstamped. Somebody
// reached: it is stamped, and each owner left gets a job of their own (fazer-ai/projects#1579).
const runWarning: JobHandler = async (job, { now }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  const { requestId, orgId } = payload;
  // NOTE: not a failure of the job: a relay that is down for an hour would spend every attempt and
  // leave the owners unwarned with days left. Tried again every 15 minutes, until it goes out or
  // the request is cancelled or due (the read below then ends the job).
  const retry = {
    result: "reschedule" as const,
    runAt: new Date(now.getTime() + DELETION_WARNING_RETRY_MS),
  };
  const open = {
    id: requestId,
    warnedAt: null,
    canceledAt: null,
    executedAt: null,
    dueAt: { gt: now },
  };
  // NOTE: a read that fails (the app's pool down while the queue's is up) sent nothing, so it counts as
  // a send to try again.
  const unread = (error: unknown) => {
    logger.warn(
      { err: error, requestId: requestId.toString() },
      "organization deletion: the warning could not be prepared",
    );
    return "retry" as const;
  };
  const owners = await runInOrganization(orgId, null, async () =>
    (await prisma.deletionRequest.findFirst({
      where: open,
      select: { id: true },
    }))
      ? activeOwnerIds(prisma, orgId)
      : null,
  ).catch(unread);
  if (owners === "retry") return retry;
  if (!owners) return { result: "done" };
  const left: bigint[] = [];
  let settled = 0;
  for (const ownerId of owners) {
    const outcome = await sendOwnerNotice(
      { requestId, orgId, notice: "warning", ownerId },
      now,
    ).catch(unread);
    if (outcome === "retry") left.push(ownerId);
    else if (outcome !== "dropped") settled++;
  }
  if (left.length > 0 && settled === 0) return retry;
  await runInOrganization(orgId, null, () =>
    prisma.$transaction(async (tx) => {
      // NOTE: fazer-ai/projects#1591. Under the lock an account's erasure takes first: an owner erased
      // while the others were e-mailed gets no job, which would keep their id for good. Only with a job
      // to plan, since a wait that ran out here would e-mail everyone again.
      if (left.length > 0) await lockOrganization(tx, orgId);
      await tx.deletionRequest.updateMany({
        where: open,
        data: { warnedAt: now },
      });
      if (left.length === 0) return;
      const still = new Set(await activeOwnerIds(tx, orgId));
      await planOwnerNotices(
        tx,
        { id: requestId, orgId },
        "warning",
        retry.runAt,
        left.filter((ownerId) => still.has(ownerId)),
      );
    }),
  );
  return { result: "done" };
};

export function registerOrganizationDeletionJobs(): void {
  registerJobHandler(ORGANIZATION_DELETION_KIND, runPurge);
  registerJobHandler(ORGANIZATION_DELETION_WARNING_KIND, runWarning);
  registerJobHandler(ORGANIZATION_DELETION_NOTICE_KIND, runOwnerNotice);
  registerJobHandler(DELETION_OBJECTS_KIND, runObjects);
}
