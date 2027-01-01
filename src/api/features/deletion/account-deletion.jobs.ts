// NOTE: fazer-ai/projects#943 (docs/deletion.md, section 8, slice 2 of #886). The two jobs of an
// account's request: the person's warning a week before the due date, and the execution at the due
// date, which erases the account (`account-erasure.ts`) and hands the organizations where the person
// was alone to the organization's own purge (#885), due at once.

import { type DeletionRequest, Prisma } from "@/../generated/prisma/client";
import {
  type JobHandler,
  registerJobHandler,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { afterCommit } from "@/api/features/core/principals/photos.service";
import {
  ACCOUNT_DELETION_KIND,
  ACCOUNT_DELETION_WARNING_KIND,
  AccountDeletionError,
  accountDeletionJobKey,
  lockAndJudge,
  notifyPerson,
  requireAnotherOperator,
  standingOf,
} from "@/api/features/deletion/account-deletion.service";
import {
  eraseAccount,
  organizationsInviting,
} from "@/api/features/deletion/account-erasure";
import {
  bucketOf,
  deletionWarningAt,
  dueAtAfterWarning,
} from "@/api/features/deletion/deletion.rules";
import {
  DELETION_OBJECTS_RETRY_MS,
  deleteKeysOf,
  type KeysOwner,
  retryIfItPasses,
} from "@/api/features/deletion/deletion-objects";
import { secondPassAfter } from "@/api/features/deletion/organization-deletion.jobs";
import {
  deletionJobKey,
  ORGANIZATION_DELETION_KIND,
} from "@/api/features/deletion/organization-deletion.service";
import { invalidateEntitlements } from "@/api/features/plans/plans";
import { closeUserSockets } from "@/api/features/realtime/realtime.service";
import { sweepReviews } from "@/api/features/tasks/reviews/reviews.service";
import { instanceTransaction } from "@/api/lib/cross-org";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { isMailEnabled } from "@/api/lib/mail";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

// NOTE: a request that cannot run yet (below) is looked at again a day later, for as long as it stays
// open: the person can still cancel it, and nothing is erased meanwhile.
export const ACCOUNT_DELETION_HELD_RETRY_MS = 24 * 60 * 60_000;
// NOTE: Codex r1 on #962. The erasure is one transaction (all of it or none of it), and a Pessoal with
// many tasks purges them one by one: the default five seconds would roll it back on every try.
export const ACCOUNT_DELETION_TRANSACTION_MS = 5 * 60_000;
export const ACCOUNT_DELETION_WARNING_RETRY_MS = 15 * 60_000;
// NOTE: fazer-ai/projects#1654. After a send that may have reached the person (over SMTP an answer lost
// after the message has no key to drop the next one by), or that trying again soon does not change.
export const ACCOUNT_DELETION_WARNING_LOST_RETRY_MS = 24 * 60 * 60_000;
// NOTE: the verifier on #962. The files of the person's Pessoal, deleted from the bucket after the
// execution, twice, like an organization's purge (docs/deletion.md, section 8).
export const ACCOUNT_DELETION_OBJECTS_KIND = "account_deletion_objects";

type Payload = { requestId: bigint; userId: bigint };

function payloadOf(raw: unknown): Payload | null {
  const value = raw as { requestId?: unknown; userId?: unknown } | null;
  if (typeof value?.requestId !== "string" || typeof value.userId !== "string")
    return null;
  try {
    return { requestId: BigInt(value.requestId), userId: BigInt(value.userId) };
  } catch {
    return null;
  }
}

export type HeldReason = "sole_owner" | "last_operator" | "unwarned";

export type ExecutionOutcome =
  | { kind: "gone" }
  | { kind: "early"; runAt: Date }
  | { kind: "held"; reason: HeldReason }
  | { kind: "executed"; ids: bigint[] };

function isCredential(row: Pick<DeletionRequest, "requestedVia">): boolean {
  return row.requestedVia === "api" || row.requestedVia === "mcp";
}

// NOTE: fazer-ai/projects#944, Codex r2 on #965. The reason an operator wrote stays as the record of
// who asked, and must not keep naming the person once the account is gone: their address, handle and
// name are taken out of it at the execution, in the account's request and in the organizations' it
// creates. The page also asks for no personal data there (a channel and a ticket).
const ERASED_IN_REASON = "conta excluída";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// NOTE: Codex r3 on #965. Every handle and name the person had (a rename in the 30 days leaves the
// one the operator saw in the reason), and a one-character name counts too.
export type NamedPerson = {
  emails: (string | null)[];
  handles: string[];
  names: (string | null)[];
  // NOTE: fazer-ai/projects#1630. The handles of other people the reasons mention.
  others: ReadonlySet<string>;
};

const REASON_MENTION = /(?<![\p{L}\p{N}_.@-])@([A-Za-z0-9][A-Za-z0-9._-]*)/gu;

// NOTE: a dot and a hyphen are part of a handle, and at its end they may be punctuation: every reading,
// the longest first.
function handlesRead(written: string): string[] {
  const read = [written.toLowerCase()];
  for (let last = read[0] as string; /[._-]$/.test(last); ) {
    last = last.slice(0, -1);
    read.push(last);
  }
  return read;
}

// NOTE: fazer-ai/projects#1630. Erasing `@ana` keeps `@ana.maria`, who is someone else. Only a mention
// of an account that exists is kept: in doubt, whatever names the person goes. The longest reading
// counts first, so erasing `@ana_` does not take it for someone else's `@ana`
// (fazer-ai/projects#1679).
export function reasonWithout(
  reason: string | null,
  person: NamedPerson,
): string | null {
  if (reason === null) return null;
  const needles = [
    ...person.emails,
    ...person.handles.map((h) => `@${h}`),
    ...person.names,
    ...person.handles,
  ]
    .filter((n): n is string => !!n && n.trim().length > 0)
    .map((n) => n.trim())
    .sort((a, b) => b.length - a.length);
  const without = (text: string) =>
    needles.reduce(
      (out, needle) =>
        out.replace(
          new RegExp(
            `(?<![\\p{L}\\p{N}_])${escapeRegExp(needle)}(?![\\p{L}\\p{N}_])`,
            "giu",
          ),
          ERASED_IN_REASON,
        ),
      text,
    );
  const theirs = new Set(person.handles.map((h) => h.toLowerCase()));
  let out = "";
  let from = 0;
  for (const found of reason.matchAll(REASON_MENTION)) {
    const other = handlesRead(found[1] ?? "").find(
      (h) => theirs.has(h) || person.others.has(h),
    );
    if (other === undefined || theirs.has(other)) continue;
    const end = found.index + 1 + other.length;
    out +=
      without(reason.slice(from, found.index)) + reason.slice(found.index, end);
    from = end;
  }
  return out + without(reason.slice(from));
}

async function namedPerson(
  tx: TransactionClient,
  personId: bigint,
  reasons: (string | null)[],
): Promise<NamedPerson> {
  const person = await tx.user.findUniqueOrThrow({
    where: { id: personId },
    select: { email: true, handle: true, name: true },
  });
  const former = await tx.$queryRaw<
    { handle: string | null; name: string | null; email: string | null }[]
  >`
    SELECT before->>'handle' AS handle, before->>'name' AS name, before->>'email' AS email
    FROM activities
    WHERE entity_type = 'USER' AND entity_id = ${personId}
      AND (before ? 'handle' OR before ? 'name' OR before ? 'email')`;
  const handles = [
    person.handle,
    ...former.flatMap((f) => (f.handle ? [f.handle] : [])),
  ];
  const mentioned = reasons.flatMap((reason) =>
    [...(reason ?? "").matchAll(REASON_MENTION)].flatMap((found) =>
      handlesRead(found[1] ?? ""),
    ),
  );
  // NOTE: the person's agents go with the account, and a handle they once had counts as theirs.
  const others = await tx.user.findMany({
    where: {
      handle: { in: mentioned, notIn: handles },
      id: { not: personId },
      OR: [{ ownerId: null }, { ownerId: { not: personId } }],
    },
    select: { handle: true },
  });
  return {
    emails: [person.email, ...former.map((f) => f.email)],
    handles,
    names: [person.name, ...former.map((f) => f.name)],
    others: new Set(others.map((o) => o.handle)),
  };
}

// NOTE: an organization where the person was the only one goes with the account through its own
// purge, due now. One already scheduled is brought forward to now.
async function deleteOrganizationNow(
  tx: TransactionClient,
  orgId: bigint,
  request: Pick<
    DeletionRequest,
    | "userId"
    | "requestedById"
    | "requestedVia"
    | "locale"
    | "operatorId"
    | "reason"
  >,
  now: Date,
): Promise<void> {
  const open = await tx.deletionRequest.findFirst({
    where: {
      subject: "organization",
      orgId,
      canceledAt: null,
      executedAt: null,
    },
    select: { id: true, dueAt: true },
  });
  // NOTE: Codex r1 on #962. Admission closes now, before the purge job runs: an open invite accepted in
  // between would land someone in an organization about to be deleted, with no owner.
  await tx.organizationInvite.deleteMany({
    where: { orgId, acceptedAt: null },
  });
  let requestId: bigint;
  if (open) {
    requestId = open.id;
    if (open.dueAt > now)
      await tx.deletionRequest.update({
        where: { id: open.id },
        data: { dueAt: now },
      });
  } else {
    const organization = await tx.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { name: true, slug: true },
    });
    const created = await tx.deletionRequest.create({
      data: {
        subject: "organization",
        orgId,
        subjectName: organization.name,
        subjectSlug: organization.slug,
        // NOTE: Codex r2 on #965. Whoever asked for the account: the person, or nobody through the app
        // when an operator scheduled it on their behalf.
        requestedById: request.requestedById,
        requestedVia: request.requestedVia,
        // NOTE: fazer-ai/projects#944. An account's request an operator scheduled carries the
        // operator and the reason to the organization's (`deletion_requests_operator_check`).
        operatorId: request.operatorId,
        reason: request.reason,
        locale: request.locale,
        requestedAt: now,
        dueAt: now,
      },
      select: { id: true },
    });
    requestId = created.id;
  }
  await upsertJob(tx, {
    kind: ORGANIZATION_DELETION_KIND,
    dedupeKey: deletionJobKey(requestId),
    payload: { requestId: requestId.toString(), orgId: orgId.toString() },
    runAt: now,
    orgId: null,
  });
}

// NOTE: the execution, one instance transaction under the request's row lock and the lock of every
// organization the person is in. It runs only for a request still open and due, and waits (`held`)
// while the account cannot go yet:
// - `sole_owner`: the person became, after asking, the only owner of an organization with other people
//   (another owner left). Erasing would leave those people with no owner, so it waits for another owner
//   or the organization's own deletion, and the section in the profile lists the organization again.
// - `last_operator`: the instance would be left with no administrator.
// - `unwarned`: a key or an OAuth grant asked, the warning a week before never reached the person, and
//   mail is off. The browser session is the person; a credential is not. With mail on, the warning
//   goes and the date moves a week ahead (`early`).
export async function executeAccountDeletion(
  requestId: bigint,
  now: Date,
): Promise<ExecutionOutcome> {
  const result = await instanceTransaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM deletion_requests WHERE id = ${requestId} FOR UPDATE`;
      const row = await tx.deletionRequest.findFirst({
        where: {
          id: requestId,
          subject: "account",
          canceledAt: null,
          executedAt: null,
        },
        omit: { objectKeys: true },
      });
      if (!row || row.userId === null) return { kind: "gone" as const };
      if (row.dueAt > now) return { kind: "early" as const, runAt: row.dueAt };
      if (isCredential(row) && row.warnedAt === null) {
        if (!isMailEnabled())
          return { kind: "held" as const, reason: "unwarned" as const };
        // NOTE: fazer-ai/projects#1050. The warning's job ended at the date, so with mail back the
        // warning goes now, for a date a week ahead: the person still gets the week to cancel.
        const dueAt = dueAtAfterWarning(now);
        await tx.deletionRequest.update({
          where: { id: row.id },
          data: { dueAt },
        });
        await upsertJob(tx, {
          kind: ACCOUNT_DELETION_WARNING_KIND,
          dedupeKey: accountDeletionJobKey(row.id),
          payload: {
            requestId: row.id.toString(),
            userId: row.userId.toString(),
          },
          runAt: now,
          orgId: null,
        });
        return { kind: "early" as const, runAt: dueAt };
      }
      const personId = row.userId;
      // NOTE: fazer-ai/projects#1648. The person and their agents before any organization, in id order,
      // as removing a member and taking the administrator role do. `NO KEY UPDATE`, so a write that
      // holds an organization and only references them goes on; `eraseAccount` takes the rest.
      await tx.$queryRaw`
        SELECT id FROM users WHERE id = ${personId} OR owner_id = ${personId}
        ORDER BY id FOR NO KEY UPDATE`;
      const { email } = await tx.user.findUniqueOrThrow({
        where: { id: personId },
        select: { email: true },
      });
      const standing = await lockAndJudge(
        tx,
        personId,
        await organizationsInviting(tx, email),
      );
      if (standing.blockers.length > 0)
        return { kind: "held" as const, reason: "sole_owner" as const };
      const person = await tx.user.findUniqueOrThrow({
        where: { id: personId },
        select: { role: true },
      });
      if (person.role === "ADMIN") {
        try {
          await requireAnotherOperator(tx, personId);
        } catch (error) {
          if (error instanceof AccountDeletionError)
            return { kind: "held" as const, reason: "last_operator" as const };
          throw error;
        }
      }
      // NOTE: Codex r3 on #965. The person's earlier requests (cancelled ones stay listed) are part of
      // the same record and lose the name too.
      const earlier = await tx.deletionRequest.findMany({
        where: {
          subject: "account",
          userId: personId,
          id: { not: row.id },
          reason: { not: null },
        },
        select: { id: true, reason: true },
      });
      const named = await namedPerson(tx, personId, [
        row.reason,
        ...earlier.map((other) => other.reason),
      ]);
      const reason = reasonWithout(row.reason, named);
      for (const other of earlier)
        await tx.deletionRequest.update({
          where: { id: other.id },
          data: { reason: reasonWithout(other.reason, named) },
        });
      for (const organization of standing.goesWith)
        await deleteOrganizationNow(
          tx,
          BigInt(organization.id),
          { ...row, reason },
          now,
        );
      const erased = await eraseAccount(tx, personId, now);
      const keys = erased.objectKeys;
      await tx.deletionRequest.update({
        where: { id: row.id },
        data: {
          executedAt: now,
          settledAt: now,
          reason,
          objectKeys: keys,
          objectsDone: 0,
          objectsBucket: bucketOf(config.attachments),
          objectsSecondPassAt: secondPassAfter(now, erased.writableUntil),
          ...(keys.length === 0 ? { objectsDeletedAt: now } : {}),
        },
      });
      if (keys.length > 0)
        await upsertJob(tx, {
          kind: ACCOUNT_DELETION_OBJECTS_KIND,
          dedupeKey: accountDeletionJobKey(row.id),
          // NOTE: Codex r6 on #962. The request's id only: the account's id stays off a job that
          // outlives the erasure.
          payload: { requestId: row.id.toString() },
          runAt: now,
          orgId: null,
        });
      return { kind: "executed" as const, erased };
    },
    { timeout: ACCOUNT_DELETION_TRANSACTION_MS },
  );
  if (result.kind !== "executed") return result;
  for (const orgId of result.erased.planChangedIn)
    invalidateEntitlements(orgId);
  for (const photo of result.erased.photos) await afterCommit(photo);
  for (const id of result.erased.ids) closeUserSockets(id);
  for (const tell of result.erased.released) tell();
  // NOTE: fazer-ai/projects#1050. The reviews asked of the person, on the tombstone now: ended here
  // instead of at the planner's next pass, which ends whatever this one does not reach.
  await sweepReviews({ approverId: result.erased.tombstoneId }, now);
  return { kind: "executed", ids: result.erased.ids };
}

// NOTE: fazer-ai/projects#1675. The transaction may last as long as a claim. A run reaped at the end of it
// would lose its error, and the next one, cut by the locks the first still holds, would clear the
// attempts: an erasure that never fits would come back forever with nobody told. The renewals end at twice
// the transaction's budget, so a run that hangs for good still goes to the reaper.
const runExecution: JobHandler = async (job, { now, keepAlive }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  const renewUntil = performance.now() + 2 * ACCOUNT_DELETION_TRANSACTION_MS;
  const renewal = setInterval(
    () => {
      if (performance.now() > renewUntil) return clearInterval(renewal);
      keepAlive?.().catch((error) => {
        logger.warn(
          { err: error, jobId: job.id.toString() },
          "account deletion: could not renew the claim",
        );
      });
    },
    Math.min(60_000, Math.floor(config.jobs.claimTtlMs / 3)),
  );
  try {
    const outcome = await executeAccountDeletion(payload.requestId, now);
    if (outcome.kind === "early")
      return { result: "reschedule", runAt: outcome.runAt };
    if (outcome.kind === "held") {
      logger.warn(
        { requestId: payload.requestId.toString(), reason: outcome.reason },
        "account deletion: held, looking again tomorrow",
      );
      return {
        result: "reschedule",
        runAt: new Date(now.getTime() + ACCOUNT_DELETION_HELD_RETRY_MS),
      };
    }
    return { result: "done" };
  } catch (error) {
    // NOTE: fazer-ai/projects#1675. Nothing committed (one transaction), so any retry starts over.
    return retryIfItPasses(error, job, now, "account deletion: the execution");
  } finally {
    clearInterval(renewal);
  }
};

// NOTE: the e-mail goes before `warned_at` is stamped, so a worker that dies in between leaves the
// request unwarned and the retry sends it with the same idempotency key while the date is the same (a
// late one, whose date moves with the send, goes again with the new date). With mail off there is
// nobody to send it to: the job ends unstamped, which is what holds a credential's request.
// Verifier on #962: run before the window opens (a week before the date), it sends nothing and stamps
// nothing, and answers when the window opens, so the warning never goes out early and is never spent
// before its time.
export async function sendAccountDeletionWarning(
  requestId: bigint,
  now: Date,
): Promise<"done" | "retry" | { lost: Date } | { early: Date }> {
  const found = await instanceTransaction(async (tx) => {
    const row = await tx.deletionRequest.findFirst({
      where: {
        id: requestId,
        subject: "account",
        warnedAt: null,
        canceledAt: null,
        executedAt: null,
        dueAt: { gt: now },
      },
      omit: { objectKeys: true },
    });
    if (!row || row.userId === null) return null;
    const standing = await standingOf(tx, row.userId);
    return { row, goesWith: standing.goesWith.map((o) => o.name) };
  });
  if (!found) return "done";
  const opensAt = deletionWarningAt(found.row.dueAt);
  if (now < opensAt) return { early: opensAt };
  // NOTE: Codex r1 on #962. With mail off now it is tried again, so mail turned back on before the due
  // date still warns the person (and lets a credential's request run).
  if (!isMailEnabled()) return "retry";
  // NOTE: fazer-ai/projects#1050. A credential's request runs only on this warning, so one that goes
  // late takes the date with it: the person has the week counted from the e-mail, which carries the
  // new date. Within one retry of the opening it is on time, and the date stays. The execution's job
  // finds the date ahead and moves with it.
  const late =
    isCredential(found.row) &&
    now.getTime() - opensAt.getTime() > ACCOUNT_DELETION_WARNING_RETRY_MS;
  const dueAt = late ? dueAtAfterWarning(now) : found.row.dueAt;
  const sent = await notifyPerson(
    { ...found.row, dueAt },
    "warning",
    found.goesWith,
  );
  if (sent === "lost") {
    // NOTE: a day later, and never past the date: from two days before it, half of what is left, so a
    // server fixed on the last day still warns the person before the account goes.
    const wait = Math.min(
      ACCOUNT_DELETION_WARNING_LOST_RETRY_MS,
      Math.max(
        ACCOUNT_DELETION_WARNING_RETRY_MS,
        (found.row.dueAt.getTime() - now.getTime()) / 2,
      ),
    );
    return { lost: new Date(now.getTime() + wait) };
  }
  if (sent !== "sent") return sent;
  await instanceTransaction((tx) =>
    tx.deletionRequest.updateMany({
      where: { id: found.row.id, warnedAt: null },
      data: { warnedAt: now, ...(late && { dueAt }) },
    }),
  );
  return "done";
}

const runWarning: JobHandler = async (job, { now }) => {
  const payload = payloadOf(job.payload);
  if (!payload) return { result: "fail", error: "bad payload" };
  const retry = {
    result: "reschedule" as const,
    runAt: new Date(now.getTime() + ACCOUNT_DELETION_WARNING_RETRY_MS),
  };
  try {
    const outcome = await sendAccountDeletionWarning(payload.requestId, now);
    if (outcome === "done") return { result: "done" };
    if (outcome === "retry") return retry;
    return {
      result: "reschedule",
      runAt: "lost" in outcome ? outcome.lost : outcome.early,
    };
  } catch (error) {
    logger.warn(
      { err: error, requestId: payload.requestId.toString() },
      "account deletion: the warning failed, trying again later",
    );
    reportError(error, { route: ACCOUNT_DELETION_WARNING_KIND });
    return retry;
  }
};

// NOTE: the account's keys, read and written across organizations, since the request names none. Both
// passes come after the execution, and the first one's end is stamped on the request.
const ACCOUNT_KEYS: KeysOwner = {
  label: "account deletion",
  run: instanceTransaction,
  inPass: (pass) =>
    Prisma.sql`subject = 'account' AND executed_at IS NOT NULL
      AND (objects_first_deleted_at IS NULL) = ${pass === "first"}`,
};

// NOTE: the two passes over the files of the person's Pessoal: the first right after the execution, the
// second a day after the last moment an upload URL of them could still write (`objects_second_pass_at`),
// so a late PUT still meets a delete. The keys live only on the request once the rows are gone, so they
// are cleared only after the second pass. A bucket other than the one the keys were written in waits.
export async function deleteAccountObjects(
  requestId: bigint,
  now: Date,
): Promise<{ done: boolean; runAt?: Date }> {
  const row = await instanceTransaction((tx) =>
    tx.deletionRequest.findFirst({
      where: {
        id: requestId,
        subject: "account",
        executedAt: { not: null },
        objectsDeletedAt: null,
      },
      select: { objectsFirstDeletedAt: true, objectsSecondPassAt: true },
    }),
  );
  if (!row) return { done: true };
  const first = row.objectsFirstDeletedAt === null;
  const secondAt = row.objectsSecondPassAt ?? now;
  if (!first && now < secondAt) return { done: false, runAt: secondAt };
  const pass = await deleteKeysOf(
    ACCOUNT_KEYS,
    requestId,
    first ? "first" : "second",
  );
  if (pass === "failed")
    return {
      done: false,
      runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
    };
  if (pass === "paused") return { done: false, runAt: now };
  const settled = await instanceTransaction((tx) =>
    first
      ? tx.$executeRaw`
          UPDATE deletion_requests SET objects_first_deleted_at = ${now}, objects_done = 0
          WHERE id = ${requestId} AND objects_deleted_at IS NULL AND ${ACCOUNT_KEYS.inPass("first")}
            AND objects_done = cardinality(object_keys)`
      : tx.$executeRaw`
          UPDATE deletion_requests
          SET object_keys = ARRAY[]::text[], objects_done = 0, objects_deleted_at = ${now}
          WHERE id = ${requestId} AND objects_deleted_at IS NULL AND ${ACCOUNT_KEYS.inPass("second")}
            AND objects_done = cardinality(object_keys)`,
  );
  // NOTE: another run moved the list meanwhile: the next read says whether there is work left.
  if (settled !== 1) return { done: false, runAt: now };
  return first ? { done: false, runAt: secondAt } : { done: true };
}

function requestOf(raw: unknown): bigint | null {
  const value = raw as { requestId?: unknown } | null;
  if (typeof value?.requestId !== "string") return null;
  try {
    return BigInt(value.requestId);
  } catch {
    return null;
  }
}

const runObjects: JobHandler = async (job, { now }) => {
  const requestId = requestOf(job.payload);
  if (requestId === null) return { result: "fail", error: "bad payload" };
  try {
    const step = await deleteAccountObjects(requestId, now);
    return step.done || !step.runAt
      ? { result: "done" }
      : { result: "reschedule", runAt: step.runAt };
  } catch (error) {
    return retryIfItPasses(
      error,
      job,
      now,
      "account deletion: the pass over the bucket",
    );
  }
};

export function registerAccountDeletionJobs(): void {
  registerJobHandler(ACCOUNT_DELETION_KIND, runExecution);
  registerJobHandler(ACCOUNT_DELETION_OBJECTS_KIND, runObjects);
  registerJobHandler(ACCOUNT_DELETION_WARNING_KIND, runWarning);
}
