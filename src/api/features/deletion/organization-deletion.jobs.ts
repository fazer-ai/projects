// NOTE: fazer-ai/projects#885 (docs/deletion.md). The jobs of a scheduled organization deletion:
// - `organization_deletion` at the due date, in three steps, each safe to run again:
//   1. one transaction, under the organization's row lock, checks the request is still open and due,
//      hides the organization (`deleted_at`, which every way into it reads, so nobody reaches it any
//      more), drops its pending jobs and closes its pushes not handed out yet, and commits; right after
//      it, the members' sockets in it close, its keys and OAuth tokens are revoked, and every bucket
//      key the organization holds is listed onto the request a page at a time, each page its own
//      transaction, going on in the next run when the listing outlives its budget;
//   2. with no transaction open, those keys are deleted from the bucket in bounded batches, the
//      progress kept on the request; a bucket that refuses (or is turned off) sends the job back for
//      another try in five minutes, with the organization hidden and its rows intact, and a run that
//      deleted objects hands step 3 to the next run, so each run fits in one claim;
//   3. one transaction, under the lock again, adds any key that appeared since step 1, deletes every
//      row of the organization from every table that names it (the list below, held to the catalog
//      by a test) and then the organization, and marks the request executed;
// - `deletion_objects` deletes the keys once more a day later (a PUT that started before its URL
//   expired may still be streaming at the first delete, as the attachments sweep knows), and clears
//   them from the request; it keeps trying while the bucket refuses;
// - `organization_deletion_warning` a week before the due date: the owners' e-mail.
// The jobs name no organization (`org_id` null): the purge deletes every job of the organization, and
// these must outlive it. Each runs its work in the organization, under its row-level policies, so a
// bug in a statement cannot reach another organization's rows. No bucket I/O happens inside a
// transaction, and the keys are on the request before any row goes, so an object never outlives the
// last row a later pass acts on.

import type { DeletionRequest } from "@/../generated/prisma/client";
import { CLOCK_SKEW_MS } from "@/api/features/attachments/attachments.jobs";
import { deleteObject } from "@/api/features/attachments/attachments.storage";
import {
  type JobHandler,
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
  deletionJobKey,
  notifyOwners,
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
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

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
        const open = await lockOpen(tx, requestId, orgId, now, false);
        if (open.kind !== "open") return open;
        const cursor = cursorOf(open.request.objects_inventory);
        if (!cursor) return "complete";
        const page = await inventoryPage(tx, orgId, cursor, size);
        const keys = [...new Set(page.keys)];
        if (keys.length > 0)
          await tx.$executeRaw`
            UPDATE deletion_requests SET object_keys = object_keys || ARRAY(
              SELECT u.k FROM unnest(${keys}::text[]) WITH ORDINALITY AS u(k, n)
              LEFT JOIN unnest(object_keys) AS e(k) ON e.k = u.k
              WHERE e.k IS NULL ORDER BY u.n
            )
            WHERE id = ${requestId}`;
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

// NOTE: the keys already on the request, in their order, then any new one at the end: a pass over the
// bucket counts its progress (`objects_done`) as a position in this list, which appending keeps.
function withNewKeys(kept: string[], found: string[]): string[] {
  const seen = new Set(kept);
  return [...kept, ...found.filter((key) => !seen.has(key))];
}

type DeletionRequestRow = {
  id: bigint;
  canceled_at: Date | null;
  executed_at: Date | null;
  due_at: Date;
  object_keys: string[];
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
// NOTE: `withKeys: false` leaves the key list out (an empty array): a row batch only appends to it,
// in the database, and need not read it back.
async function lockOpen(
  tx: TransactionClient,
  requestId: bigint,
  orgId: bigint,
  now: Date,
  withKeys = true,
): Promise<Open> {
  await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR UPDATE`;
  const [request] = await tx.$queryRaw<DeletionRequestRow[]>`
    SELECT id, canceled_at, executed_at, due_at,
      CASE WHEN ${withKeys} THEN object_keys ELSE ARRAY[]::text[] END AS object_keys,
      objects_done, objects_second_pass_at, objects_inventory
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
  keys: string[];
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
        });
      const members = (
        await tx.organizationMember.findMany({
          where: { orgId },
          select: { userId: true },
        })
      ).map((m) => m.userId);
      return {
        kind: "hidden" as const,
        keys: open.request.object_keys,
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
      objects.flatMap((o) => [
        ...o.localKeys.map((key) => removeLocal(key)),
        ...(o.upload
          ? [
              withDeadline(
                abortMultipart(o.upload.key, o.upload.uploadId),
                EXPORT_ABORT_TIMEOUT_MS,
              ),
            ]
          : []),
      ]),
    );
    // NOTE: Codex r28 on #893. Neither a local file nor an upload's parts is on the request's list,
    // so a refusal fails the batch (its rows stay, and the run is tried again later) instead of
    // deleting the only row that leads to them.
    const refused = cleaned.find(
      (c): c is PromiseRejectedResult => c.status === "rejected",
    );
    if (refused) throw refused.reason;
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
    for (;;) {
      if (worked && Date.now() - started >= budgetMs) return "paused";
      const step = await prisma.$transaction(
        async (tx): Promise<number | Skipped> => {
          const open = await lockOpen(tx, requestId, orgId, now, false);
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
      const keys = withNewKeys(
        open.request.object_keys,
        await bucketKeysOf(tx, orgId),
      );
      // NOTE: a key added since the bucket pass (an upload or an icon staged around the hide, kept
      // by a batch or found here) has not been deleted once yet: it is saved and the pass runs
      // again before anything is settled, so no object waits for the second delete to go.
      if (keys.length > open.request.objects_done) {
        await tx.deletionRequest.update({
          where: { id: requestId },
          data: { objectKeys: keys },
        });
        return { kind: "retry", runAt: now };
      }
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
          objectKeys: keys,
          objectsDone: 0,
          objectsFirstDeletedAt: now,
          objectsSecondPassAt: secondPassAt,
          ...(keys.length === 0 ? { objectsDeletedAt: now } : {}),
        },
      });
      if (keys.length > 0)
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
      return { kind: "executed", members, keys: keys.length };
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
    if (hidden.done < hidden.keys.length) {
      const pass = await deleteKeysFrom(
        requestId,
        "first",
        hidden.keys,
        hidden.done,
      );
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

const runPurge: JobHandler = async (job, { now }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  // NOTE: once the hide committed nobody can cancel or reach the organization, so an error of the
  // app's database (its pool down while the queue's is up) never spends the job's attempts: the run
  // is tried again later and goes on from the saved progress and the batches already committed.
  let outcome: Awaited<ReturnType<typeof purgeOrganization>>;
  try {
    outcome = await purgeOrganization(payload.requestId, payload.orgId, now);
  } catch (error) {
    logger.warn(
      { err: error, requestId: payload.requestId.toString() },
      "organization deletion: a purge run failed, trying again later",
    );
    return {
      result: "reschedule",
      runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
    };
  }
  if (outcome.kind === "retry")
    return { result: "reschedule", runAt: outcome.runAt };
  if (outcome.kind === "skipped") {
    if (outcome.reason === "not_due") {
      const due = await runInOrganization(payload.orgId, null, () =>
        prisma.deletionRequest.findUnique({
          where: { id: payload.requestId },
          select: { dueAt: true },
        }),
      );
      if (due) return { result: "reschedule", runAt: due.dueAt };
    }
    return { result: "done" };
  }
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

type Pass = "complete" | "failed" | "paused";

// NOTE: deletes `keys` from position `done` on, a batch at a time, saving after each batch how far it
// got. A batch with a refused key saves nothing past the keys before it and answers `failed`; a pass
// past its budget answers `paused`. With the bucket turned off nothing can be deleted, which is a
// failure to retry, never an empty bucket. The save is a compare-and-set on the position it started
// from and on the pass (`first` before the rows go, `second` after): a run whose claim expired while
// it stalled, and whose work another run took over, writes nothing and stops. Runs in the request's
// organization, with no transaction open.
export async function deleteKeysFrom(
  requestId: bigint,
  pass: "first" | "second",
  keys: string[],
  done: number,
  budgetMs: number = DELETION_OBJECTS_PASS_BUDGET_MS,
): Promise<Pass> {
  // NOTE: a pass whose every key was already confirmed is complete, bucket or not.
  if (done >= keys.length) return "complete";
  if (!config.attachments) {
    logger.warn(
      { requestId: requestId.toString(), keys: keys.length - done },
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
  let position = done;
  while (position < keys.length) {
    const batch = keys.slice(position, position + DELETION_OBJECTS_BATCH);
    const results = await Promise.allSettled(
      // NOTE: a key ending in `/` is an export's prefix (`exportObjectsOf`): every object under it.
      batch.map((k) =>
        withDeadline(
          k.endsWith("/") ? removePrefix("bucket", k) : deleteObject(k),
          DELETION_OBJECT_TIMEOUT_MS,
        ),
      ),
    );
    const refused = results.findIndex((r) => r.status === "rejected");
    const advanced = refused === -1 ? batch.length : refused;
    if (advanced > 0) {
      const { count } = await prisma.deletionRequest.updateMany({
        where: {
          id: requestId,
          objectsDone: position,
          objectsDeletedAt: null,
          executedAt: pass === "first" ? null : { not: null },
        },
        data: { objectsDone: position + advanced },
      });
      if (count !== 1) return "paused";
      position += advanced;
    }
    if (refused !== -1) {
      logger.warn(
        { err: (results[refused] as PromiseRejectedResult).reason },
        "organization deletion: an object was not deleted; the next pass tries again",
      );
      return "failed";
    }
    if (Date.now() - started >= budgetMs && position < keys.length)
      return "paused";
  }
  return "complete";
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
    const request: DeletionRequest | null =
      await prisma.deletionRequest.findUnique({ where: { id: requestId } });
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
    const pass = await deleteKeysFrom(
      requestId,
      "second",
      request.objectKeys,
      request.objectsDone,
    );
    if (pass === "failed")
      return {
        done: false,
        runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
      };
    if (pass === "paused") return { done: false, runAt: now };
    await prisma.deletionRequest.updateMany({
      where: {
        id: requestId,
        objectsDeletedAt: null,
        objectsDone: request.objectKeys.length,
      },
      data: { objectKeys: [], objectsDone: 0, objectsDeletedAt: now },
    });
    return { done: true };
  });
}

// NOTE: once the rows are gone this job is the only thing that still knows the keys, so an error of
// the app's database (its pool down while the queue's is up) never spends its attempts: it is tried
// again later from the saved progress, like a bucket that refuses.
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
    logger.warn(
      { err: error, requestId: payload.requestId.toString() },
      "organization deletion: the second pass over the bucket failed, trying again later",
    );
    return {
      result: "reschedule",
      runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
    };
  }
};

export const DELETION_WARNING_RETRY_MS = 15 * 60_000;

const runWarning: JobHandler = async (job, { now }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  // NOTE: the e-mail goes before `warned_at` is stamped, so a worker that dies in between leaves the
  // request unwarned and the reaper's retry sends it; a message sent twice that way carries the same
  // idempotency key per address, which the provider deduplicates.
  const retry = {
    result: "reschedule" as const,
    runAt: new Date(now.getTime() + DELETION_WARNING_RETRY_MS),
  };
  return runInOrganization(payload.orgId, null, async () => {
    // NOTE: a read that fails (the app's pool down while the queue's is up) sent nothing, so it is
    // tried again like an unreached warning instead of spending the job's attempts.
    const row = await prisma.deletionRequest
      .findFirst({
        where: {
          id: payload.requestId,
          warnedAt: null,
          canceledAt: null,
          executedAt: null,
          dueAt: { gt: now },
        },
        omit: { objectKeys: true },
      })
      .catch((error: unknown) => {
        logger.warn(
          { err: error, requestId: payload.requestId.toString() },
          "organization deletion: the warning could not read its request",
        );
        return "retry" as const;
      });
    if (row === "retry") return retry;
    if (!row) return { result: "done" as const };
    // NOTE: not a failure of the job: a relay that is down for an hour would spend every attempt and
    // leave the owners unwarned with days left. Tried again every 15 minutes, until it goes out or
    // the request is cancelled or due (the read above then ends the job).
    if (!(await notifyOwners(row, "warning", null))) return retry;
    await prisma.deletionRequest.updateMany({
      where: { id: row.id, warnedAt: null },
      data: { warnedAt: now },
    });
    return { result: "done" as const };
  });
};

export function registerOrganizationDeletionJobs(): void {
  registerJobHandler(ORGANIZATION_DELETION_KIND, runPurge);
  registerJobHandler(ORGANIZATION_DELETION_WARNING_KIND, runWarning);
  registerJobHandler(DELETION_OBJECTS_KIND, runObjects);
}
