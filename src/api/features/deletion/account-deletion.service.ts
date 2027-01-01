// NOTE: fazer-ai/projects#942 (docs/deletion.md, slice 1 of #886). The scheduled deletion of a person's
// own account: they ask for it, it is due 30 days later, they cancel it until then. One service for REST
// and MCP. An account reaches every organization the person is in, so everything here runs in one
// instance transaction (`instanceTransaction`), the way an identity operation does, and takes the row
// lock of each organization the person owns before it judges anything, the same lock every change of
// who owns an organization takes first (`lockOrganizations`).
//
// What the job does at the due date (erase, anonymize, delete the organizations that go with the
// account) is fazer-ai/projects#943; the operator's half (below), fazer-ai/projects#944.

import type {
  DeletionRequest,
  DeletionVia,
  Prisma,
} from "@/../generated/prisma/client";
import { cancelJob, upsertJob } from "@/api/features/core/jobs/jobs.service";
import {
  accountDeletionCanceledEmail,
  accountDeletionScheduledEmail,
  accountDeletionWarningEmail,
} from "@/api/features/deletion/deletion.emails";
import {
  deletionDueAt,
  deletionViaOf,
  deletionWarningAt,
  formatDeletionDate,
} from "@/api/features/deletion/deletion.rules";
import type { Principal } from "@/api/lib/auth";
import { inBackground } from "@/api/lib/background";
import { instanceTransaction } from "@/api/lib/cross-org";
import { reportError } from "@/api/lib/error-reporting";
import { inLocale, type Locale, requestLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, MailDeliveryError, sendMail } from "@/api/lib/mail";
import config from "@/config";
import {
  DEFAULT_ORGANIZATION_ID,
  lockOrganizations,
} from "@/shared/organizations";
import { DELETION_REASON_MAX_LENGTH } from "@/shared/text-limits";
import { normalizeEmail } from "@/shared/user-lookup";

type Tx = Prisma.TransactionClient;

export type AccountDeletionOrganization = {
  id: string;
  slug: string;
  name: string;
  // NOTE: suspended by the instance operator (fazer-ai/projects#887): its members reach none of it,
  // so only the operator settles it.
  suspended: boolean;
};

type SuspendedBlockers = "none" | "some" | "all";

function suspendedAmong(
  blockers: AccountDeletionOrganization[],
): SuspendedBlockers {
  if (!blockers.some((o) => o.suspended)) return "none";
  return blockers.every((o) => o.suspended) ? "all" : "some";
}

export class AccountDeletionError extends Error {
  constructor(
    readonly code:
      | "sole_owner"
      | "goes_with_changed"
      | "last_operator"
      | "already_scheduled"
      | "not_scheduled"
      | "confirmation_mismatch"
      | "account_not_found"
      | "reason_required",
    readonly organizations: AccountDeletionOrganization[] = [],
    // NOTE: how many more there are that this credential may not name (`visibleTo`).
    readonly hiddenOrganizations = 0,
    // NOTE: fazer-ai/projects#944. Refused to the operator, about someone else's account: the
    // message names the person, not "you".
    readonly forOperator = false,
    // NOTE: fazer-ai/projects#1610. How many of a `sole_owner`'s blockers are suspended, counted over
    // all of them, the hidden ones too: the message says what to do about each kind and names none.
    readonly suspended: SuspendedBlockers = "none",
  ) {
    super(code);
    this.name = "AccountDeletionError";
  }
}

export type AccountDeletionView = {
  id: string;
  requestedAt: string;
  dueAt: string;
  via: DeletionVia;
};

// NOTE: the person, never the agent: an agent's key or grant asks for its owner's account.
function personOf(principal: Principal): bigint {
  return principal.user.ownerId ?? principal.user.id;
}

const OPEN = { canceledAt: null, executedAt: null } as const;
const OMIT = { objectKeys: true } as const;

type Caller = Pick<Principal, "via"> & { orgId: bigint | null };

// NOTE: the person's other organizations are theirs to see in the browser, but a key or an OAuth grant
// acts in one organization and never learns of the others: it is told the ones of its own
// organization by name and only how many others there are.
function visibleTo(
  caller: Caller,
  organizations: AccountDeletionOrganization[],
): { shown: AccountDeletionOrganization[]; hidden: number } {
  if (caller.via === "WEB") return { shown: organizations, hidden: 0 };
  const own = caller.orgId?.toString();
  const shown = organizations.filter((o) => o.id === own);
  return { shown, hidden: organizations.length - shown.length };
}

// NOTE: a client of the caller's (the idempotency ledger's instance-wide transaction, so the change
// commits with its recorded answer), or a transaction of its own.
function inInstance<T>(client: Tx | undefined, fn: (tx: Tx) => Promise<T>) {
  return client ? fn(client) : instanceTransaction(fn);
}

function viewOf(
  row: Pick<DeletionRequest, "id" | "requestedAt" | "dueAt" | "requestedVia">,
): AccountDeletionView {
  return {
    id: row.id.toString(),
    requestedAt: row.requestedAt.toISOString(),
    dueAt: row.dueAt.toISOString(),
    via: row.requestedVia,
  };
}

// NOTE: where the account stands in each organization of the person.
// - `blockers`: an organization where they are the only active owner while other people are in it.
//   Deleting the account would leave those people with no owner, so it waits until someone else is an
//   owner, or until the organization's own deletion is scheduled (which then decides its fate).
// - `goesWith`: an organization where they are the only person; it is deleted with the account.
//   Organization 1 never is: it is the instance's (`deletionAvailableFor`), and simply stays.
// "A person" is an active human: the person's own agents are not other people, and a deactivated
// account neither works in the organization nor could own it.
// A suspended organization (fazer-ai/projects#887) the person is the only owner of is a blocker even
// with nobody else in it: a suspension closes every door into the organization to its members, its
// own deletion and a change of owner included, so the account's deletion must not do either of them
// sideways (take it along, or leave it with no owner). The instance operator settles it, by
// reactivating it or scheduling its deletion from the Admin page.
export async function standingOf(
  tx: Tx,
  personId: bigint,
): Promise<{
  blockers: AccountDeletionOrganization[];
  goesWith: AccountDeletionOrganization[];
  orgIds: bigint[];
}> {
  const memberships = await tx.organizationMember.findMany({
    where: { userId: personId, organization: { deletedAt: null } },
    select: {
      role: true,
      organization: {
        select: { id: true, slug: true, name: true, suspendedAt: true },
      },
    },
    orderBy: [{ organization: { name: "asc" } }, { orgId: "asc" }],
  });
  if (memberships.length === 0)
    return { blockers: [], goesWith: [], orgIds: [] };
  // NOTE: one read per question over every membership at once, never one per organization: a person
  // in many organizations still fits the transaction.
  const orgIds = memberships.map((m) => m.organization.id);
  const person = { kind: "HUMAN" as const, deactivatedAt: null };
  const others = await tx.organizationMember.findMany({
    where: { orgId: { in: orgIds }, userId: { not: personId }, user: person },
    select: { orgId: true, userId: true, role: true },
  });
  const ownerIds = [
    ...new Set(others.filter((o) => o.role === "owner").map((o) => o.userId)),
  ];
  // NOTE: an owner whose own account deletion is open is leaving too: counting them would let two
  // owners each schedule theirs, the second leaning on the first, and leave nobody.
  const leaving = new Set(
    (
      await tx.deletionRequest.findMany({
        where: { subject: "account", userId: { in: ownerIds }, ...OPEN },
        select: { userId: true },
      })
    ).map((r) => r.userId),
  );
  const scheduled = new Set(
    (
      await tx.deletionRequest.findMany({
        where: { subject: "organization", orgId: { in: orgIds }, ...OPEN },
        select: { orgId: true },
      })
    ).map((r) => r.orgId),
  );
  const blockers: AccountDeletionOrganization[] = [];
  const goesWith: AccountDeletionOrganization[] = [];
  for (const { role, organization } of memberships) {
    const ref = {
      id: organization.id.toString(),
      slug: organization.slug,
      name: organization.name,
      suspended: organization.suspendedAt !== null,
    };
    const here = others.filter((o) => o.orgId === organization.id);
    if (here.length === 0) {
      if (organization.id === DEFAULT_ORGANIZATION_ID) continue;
      if (ref.suspended && !scheduled.has(organization.id)) blockers.push(ref);
      else goesWith.push(ref);
      continue;
    }
    if (role !== "owner") continue;
    const staying = here.filter(
      (o) => o.role === "owner" && !leaving.has(o.userId),
    );
    if (staying.length > 0) continue;
    if (!scheduled.has(organization.id)) blockers.push(ref);
  }
  return { blockers, goesWith, orgIds };
}

// NOTE: the instance's operator (`users.role = ADMIN`) is who runs the Admin page. Every write that ends
// one, a deletion of their account or the role taken away (fazer-ai/projects#1588), asks here whether
// another one stays, after its row locks and in the transaction that writes. The advisory lock is held
// to the commit, so two such writes at once cannot both count on the other's operator.
export async function anotherOperatorStays(
  tx: Tx,
  personId: bigint,
): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('account_deletion_operators'))`;
  const counted = await tx.$queryRaw<{ others: bigint }[]>`
    SELECT count(*) AS others FROM users u
    WHERE u.role = 'ADMIN' AND u.kind = 'HUMAN' AND u.deactivated_at IS NULL AND u.id <> ${personId}
      AND NOT EXISTS (
        SELECT 1 FROM deletion_requests d
        WHERE d.subject = 'account' AND d.user_id = u.id
          AND d.canceled_at IS NULL AND d.executed_at IS NULL
      )`;
  return Number(counted[0]?.others ?? 0) > 0;
}

export async function requireAnotherOperator(tx: Tx, personId: bigint) {
  if (!(await anotherOperatorStays(tx, personId)))
    throw new AccountDeletionError("last_operator");
}

// NOTE: fazer-ai/projects#943. The jobs of an account's request: the warning a week before and the
// execution at the due date, with no organization (the account is the person's, not one organization's).
export const ACCOUNT_DELETION_KIND = "account_deletion";
export const ACCOUNT_DELETION_WARNING_KIND = "account_deletion_warning";

export function accountDeletionJobKey(requestId: bigint): string {
  return `request:${requestId}`;
}

async function scheduleJobsOf(
  tx: Tx,
  row: Pick<DeletionRequest, "id" | "userId" | "dueAt">,
  now: Date,
) {
  const payload = {
    requestId: row.id.toString(),
    userId: (row.userId as bigint).toString(),
  };
  await upsertJob(tx, {
    kind: ACCOUNT_DELETION_KIND,
    dedupeKey: accountDeletionJobKey(row.id),
    payload,
    runAt: row.dueAt,
    orgId: null,
  });
  const warnAt = deletionWarningAt(row.dueAt);
  if (warnAt.getTime() > now.getTime())
    await upsertJob(tx, {
      kind: ACCOUNT_DELETION_WARNING_KIND,
      dedupeKey: accountDeletionJobKey(row.id),
      payload,
      runAt: warnAt,
      orgId: null,
    });
}

async function cancelJobsOf(tx: Tx, requestId: bigint) {
  await cancelJob(tx, ACCOUNT_DELETION_KIND, accountDeletionJobKey(requestId));
  await cancelJob(
    tx,
    ACCOUNT_DELETION_WARNING_KIND,
    accountDeletionJobKey(requestId),
  );
}

// NOTE: the person's standing judged under the lock of every organization they are in (the judgment
// reads the memberships again, so one committed after the last read of the lock loop is locked too
// and judged again, Codex r3 on #946). The schedule and the execution both judge through here.
// `together` are organizations the caller needs besides those, taken in the same first statement so
// that one id order holds for all of them.
export async function lockAndJudge(
  tx: Tx,
  personId: bigint,
  together: bigint[] = [],
) {
  const locked = new Set<bigint>();
  for (;;) {
    await lockEveryOrganizationOf(tx, personId, locked, together);
    const standing = await standingOf(tx, personId);
    if (standing.orgIds.every((id) => locked.has(id))) return standing;
  }
}

// NOTE: the row lock of every organization the person is in, the lock every change of who owns an
// organization takes first, so no role the judgment reads can change under it. The list is read
// again after locking: a membership added meanwhile (an invite accepted) is locked too before the
// judgment, until a read finds nothing new.
async function lockEveryOrganizationOf(
  tx: Tx,
  personId: bigint,
  locked: Set<bigint>,
  together: bigint[],
) {
  for (;;) {
    const memberships = await tx.organizationMember.findMany({
      where: { userId: personId },
      select: { orgId: true },
      orderBy: { orgId: "asc" },
    });
    const fresh = [
      ...new Set([...memberships.map((m) => m.orgId), ...together]),
    ].filter((id) => !locked.has(id));
    if (fresh.length === 0) return;
    // NOTE: fazer-ai/projects#1610. One the purge took away meanwhile locks nothing, and its membership
    // is gone from the next read.
    await lockOrganizations(tx, fresh);
    for (const id of fresh) locked.add(id);
  }
}

function sameHandle(confirm: string, handle: string): boolean {
  return (
    confirm.trim().replace(/^@/, "").toLowerCase() === handle.toLowerCase()
  );
}

async function openRequestOf(tx: Tx, personId: bigint, requestId?: bigint) {
  return tx.deletionRequest.findFirst({
    where: {
      subject: "account",
      userId: personId,
      ...OPEN,
      ...(requestId === undefined ? {} : { id: requestId }),
    },
    omit: OMIT,
  });
}

// NOTE: the person's profile, where the deletion is scheduled and cancelled; the app opens the
// organization they were in last.
export function accountDeletionPage(): string {
  return `${config.publicUrl.replace(/\/$/, "")}/settings/profile`;
}

// NOTE: what the person reads: the open request, if any, and the organizations that hold the
// account back or go with it, so the screen shows what the route would answer.
export async function getAccountDeletion(principal: Principal) {
  const personId = personOf(principal);
  return instanceTransaction(async (tx) => {
    const [open, standing] = await Promise.all([
      openRequestOf(tx, personId),
      standingOf(tx, personId),
    ]);
    const blockers = visibleTo(principal, standing.blockers);
    const goesWith = visibleTo(principal, standing.goesWith);
    return {
      deletion: open ? viewOf(open) : null,
      blockers: blockers.shown,
      hiddenBlockers: blockers.hidden,
      goesWith: goesWith.shown,
      hiddenGoesWith: goesWith.hidden,
      scheduleUrl: accountDeletionPage(),
    };
  });
}

// NOTE: fazer-ai/projects#1603. The other person of a two-person organization can leave while the
// confirmation is open, and then it goes with the account without having been shown. `confirmed` is
// what the caller was shown: one more refuses, one less does not (less is deleted than confirmed), and
// a caller that sends no list is judged as before. Only what this caller may be told is compared, since
// it could not have listed the rest.
function requireConfirmed(
  confirmed: string[] | undefined,
  goesWith: { shown: AccountDeletionOrganization[]; hidden: number },
  forOperator = false,
) {
  if (!confirmed) return;
  if (
    goesWith.shown.every((organization) => confirmed.includes(organization.id))
  )
    return;
  throw new AccountDeletionError(
    "goes_with_changed",
    goesWith.shown,
    goesWith.hidden,
    forOperator,
  );
}

// NOTE: the person asks, typing their handle to confirm. Refused while an organization would be left
// without an owner (`sole_owner`, with the list), and for the instance's last operator. The request
// keeps the person's id only.
export async function scheduleAccountDeletion(
  principal: Principal,
  input: { confirm: string; goesWith?: string[] },
  client?: Tx,
  now: Date = new Date(),
) {
  return scheduleFor(personOf(principal), principal, input, client, now);
}

// NOTE: fazer-ai/projects#1627. The person of a browser session, who may be in no organization.
export async function scheduleAccountDeletionOf(
  personId: bigint,
  input: { confirm: string; goesWith?: string[] },
  client?: Tx,
) {
  return scheduleFor(
    personId,
    { via: "WEB", orgId: null },
    input,
    client,
    new Date(),
  );
}

async function scheduleFor(
  personId: bigint,
  caller: Caller,
  input: { confirm: string; goesWith?: string[] },
  client: Tx | undefined,
  now: Date,
): Promise<{
  deletion: AccountDeletionView;
  goesWith: AccountDeletionOrganization[];
  hiddenGoesWith: number;
  notify: () => Promise<void>;
}> {
  const locale = requestLocale();
  const { row, goesWith } = await inInstance(client, async (tx) => {
    const person = await tx.user.findUniqueOrThrow({
      where: { id: personId },
      select: { handle: true, role: true },
    });
    if (!sameHandle(input.confirm, person.handle))
      throw new AccountDeletionError("confirmation_mismatch");
    const standing = await lockAndJudge(tx, personId);
    if (standing.blockers.length > 0) {
      const blockers = visibleTo(caller, standing.blockers);
      throw new AccountDeletionError(
        "sole_owner",
        blockers.shown,
        blockers.hidden,
        false,
        suspendedAmong(standing.blockers),
      );
    }
    if (person.role === "ADMIN") await requireAnotherOperator(tx, personId);
    requireConfirmed(input.goesWith, visibleTo(caller, standing.goesWith));
    try {
      const created = await tx.deletionRequest.create({
        data: {
          subject: "account",
          userId: personId,
          subjectName: null,
          subjectSlug: null,
          requestedById: personId,
          requestedVia: deletionViaOf(caller.via),
          locale,
          requestedAt: now,
          dueAt: deletionDueAt(now),
        },
        omit: OMIT,
      });
      await scheduleJobsOf(tx, created, now);
      return { row: created, goesWith: standing.goesWith };
    } catch (error) {
      if ((error as { code?: string }).code === "P2002")
        throw new AccountDeletionError("already_scheduled");
      throw error;
    }
  });
  const shown = visibleTo(caller, goesWith);
  return {
    deletion: viewOf(row),
    goesWith: shown.shown,
    hiddenGoesWith: shown.hidden,
    notify: async () => {
      await notifyPerson(
        row,
        "scheduled",
        goesWith.map((o) => o.name),
      );
    },
  };
}

// NOTE: `requestId`, when the caller names the request it saw, is the only one cancelled: one settled
// and replaced meanwhile is a 404, never the newer.
export async function cancelAccountDeletion(
  principal: Principal,
  client?: Tx,
  now: Date = new Date(),
  requestId?: bigint,
): Promise<{ notify: () => Promise<void> }> {
  return cancelFor(
    personOf(principal),
    deletionViaOf(principal.via),
    client,
    now,
    requestId,
  );
}

// NOTE: the person of a browser session, with no organization: the notice on every page reads and
// cancels through here (`/api/v1/me/account-deletion`), which works also for someone who lost every
// membership during the 30 days and lands on the no-organization screen. Only the open request: what
// blocks a new one is the profile section's (`getAccountDeletion`).
export async function openAccountDeletionOf(
  personId: bigint,
): Promise<AccountDeletionView | null> {
  const open = await instanceTransaction((tx) => openRequestOf(tx, personId));
  return open ? viewOf(open) : null;
}

export async function cancelAccountDeletionOf(
  personId: bigint,
  requestId: bigint | undefined,
  now: Date = new Date(),
): Promise<{ notify: () => Promise<void> }> {
  return cancelFor(personId, "web", undefined, now, requestId);
}

async function cancelFor(
  personId: bigint,
  via: DeletionVia,
  client: Tx | undefined,
  now: Date,
  requestId: bigint | undefined,
): Promise<{ notify: () => Promise<void> }> {
  const row = await inInstance(client, async (tx) => {
    const open = await openRequestOf(tx, personId, requestId);
    if (!open) throw new AccountDeletionError("not_scheduled");
    const settled = await tx.deletionRequest.updateMany({
      where: { id: open.id, ...OPEN },
      data: {
        canceledAt: now,
        settledAt: now,
        canceledById: personId,
        canceledVia: via,
      },
    });
    if (settled.count === 0) throw new AccountDeletionError("not_scheduled");
    await cancelJobsOf(tx, open.id);
    return open;
  });
  return {
    notify: async () => {
      await notifyPerson(row, "canceled");
    },
  };
}

// NOTE: to the person's own address, in the locale of the request, with the link to their profile
// settings (no organization in the address: the app opens the one they were in last). A failure is
// logged without the address and never fails the write, which is already committed. `lost` is a failure
// the transport does not call retryable: the message may have been delivered, or was refused for good.
export async function notifyPerson(
  row: Pick<DeletionRequest, "id" | "userId" | "dueAt" | "locale">,
  notice: "scheduled" | "canceled" | "warning",
  goesWith: string[] = [],
): Promise<"sent" | "retry" | "lost"> {
  if (!isMailEnabled() || row.userId === null) return "retry";
  try {
    const person = await instanceTransaction((tx) =>
      tx.user.findUnique({
        where: { id: row.userId as bigint },
        select: { email: true, timezone: true },
      }),
    );
    if (!person?.email) return "retry";
    const locale = (row.locale === "en" ? "en" : "pt-BR") as Locale;
    const url = accountDeletionPage();
    const message = inLocale(locale, () => {
      const values = {
        dueDate: formatDeletionDate(row.dueAt, locale, person.timezone),
        url,
      };
      if (notice === "warning")
        return accountDeletionWarningEmail({ ...values, goesWith });
      return notice === "scheduled"
        ? accountDeletionScheduledEmail({ ...values, goesWith })
        : accountDeletionCanceledEmail(values);
    });
    // NOTE: fazer-ai/projects#1050. A late warning is tried again with a later date, which is another
    // text: under the same key the provider would refuse it.
    const key = `account-deletion:${row.id}:${notice}`;
    await sendMail({
      to: person.email,
      ...message,
      idempotencyKey:
        notice === "warning" ? `${key}:${row.dueAt.getTime()}` : key,
    });
    return "sent";
  } catch (error) {
    const value = error as { name?: unknown; status?: unknown } | null;
    logger.warn(
      {
        errorName: typeof value?.name === "string" ? value.name : typeof error,
        errorStatus:
          typeof value?.status === "number" ? value.status : undefined,
        requestId: row.id.toString(),
        notice,
      },
      "account deletion: the person's e-mail was not sent",
    );
    const lost = error instanceof MailDeliveryError && !error.retryable;
    // NOTE: only the warning is sent again, by its job, and after a `lost` one a day later.
    if (lost || notice !== "warning")
      reportError(error, { route: "account deletion email", lost: true });
    return lost ? "lost" : "retry";
  }
}

// NOTE: fazer-ai/projects#944 (docs/deletion.md, section 8). The operator's half, from the Admin page
// (`requireOperator`: a browser session of a `users.role = ADMIN`). A request received by e-mail is
// scheduled on the person's behalf with a reason, kept on the record with the operator's id; the
// operator also cancels. The same judgment as the person's own request (the only owner, the last
// administrator) and the same e-mails. The record names the person by id only, like theirs.

export type OperatorAccountLookup = {
  id: string;
  handle: string;
  name: string | null;
  email: string | null;
  role: "USER" | "ADMIN";
  deletion: AccountDeletionView | null;
  blockers: AccountDeletionOrganization[];
  goesWith: AccountDeletionOrganization[];
};

// NOTE: by handle (with or without the `@`, any case) or by e-mail address: a live human account. What
// the operator confirms before scheduling: who it is, whether a deletion is already open, and the
// organizations that block it or go with it, so the dialog says what the request would answer.
export async function lookupAccountForOperator(
  query: string,
): Promise<OperatorAccountLookup> {
  const raw = query.trim();
  if (raw === "") throw new AccountDeletionError("account_not_found");
  return instanceTransaction(async (tx) => {
    const where =
      raw.includes("@") && !raw.startsWith("@")
        ? { email: normalizeEmail(raw) }
        : // NOTE: handles are stored lowercase (`users_handle_format_check`): a byte comparison of
          // the lowered needle, never `mode: "insensitive"` (docs/principals.md).
          { handle: raw.replace(/^@/, "").toLowerCase() };
    const person = await tx.user.findFirst({
      where: { ...where, kind: "HUMAN", deactivatedAt: null },
      select: { id: true, handle: true, name: true, email: true, role: true },
    });
    if (!person) throw new AccountDeletionError("account_not_found");
    const [open, standing] = await Promise.all([
      openRequestOf(tx, person.id),
      standingOf(tx, person.id),
    ]);
    return {
      id: person.id.toString(),
      handle: person.handle,
      name: person.name,
      email: person.email,
      role: person.role,
      deletion: open ? viewOf(open) : null,
      blockers: standing.blockers,
      goesWith: standing.goesWith,
    };
  });
}

function operatorReason(raw: string): string {
  const reason = raw.trim();
  if (reason === "") throw new AccountDeletionError("reason_required");
  return reason.slice(0, DELETION_REASON_MAX_LENGTH);
}

// NOTE: the account by id with the handle the operator confirmed, read under the person's row lock: a
// handle changed meanwhile (or an account gone) schedules nothing, a 404, so the request never lands on
// someone the dialog did not show.
export async function scheduleAccountDeletionAsOperator(
  operatorId: bigint,
  target: { userId: bigint; handle: string },
  input: { reason: string; goesWith?: string[] },
  now: Date = new Date(),
): Promise<{ id: string; dueAt: string }> {
  const reason = operatorReason(input.reason);
  const locale = requestLocale();
  const { row, goesWith } = await instanceTransaction(async (tx) => {
    // NOTE: Codex r1 on #965. `NO KEY UPDATE` still waits for a rename, a deactivation or a delete of
    // the row, and lets a foreign-key check on it (an invite the person is sending, which holds the
    // organization's lock) through, so the two never deadlock over `lockAndJudge`.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${target.userId} FOR NO KEY UPDATE`;
    const person = await tx.user.findFirst({
      where: { id: target.userId, kind: "HUMAN", deactivatedAt: null },
      select: { handle: true, role: true },
    });
    if (!person || !sameHandle(target.handle, person.handle))
      throw new AccountDeletionError("account_not_found");
    // NOTE: Codex r2 on #965. An open request is refused before any organization's lock, so it does not
    // hold them while the execution of that request runs.
    if (await openRequestOf(tx, target.userId))
      throw new AccountDeletionError("already_scheduled", [], 0, true);
    const standing = await lockAndJudge(tx, target.userId);
    if (standing.blockers.length > 0)
      throw new AccountDeletionError(
        "sole_owner",
        standing.blockers,
        0,
        true,
        suspendedAmong(standing.blockers),
      );
    if (person.role === "ADMIN") {
      try {
        await requireAnotherOperator(tx, target.userId);
      } catch (error) {
        if (error instanceof AccountDeletionError)
          throw new AccountDeletionError("last_operator", [], 0, true);
        throw error;
      }
    }
    requireConfirmed(
      input.goesWith,
      { shown: standing.goesWith, hidden: 0 },
      true,
    );
    try {
      const created = await tx.deletionRequest.create({
        data: {
          subject: "account",
          userId: target.userId,
          subjectName: null,
          subjectSlug: null,
          requestedById: null,
          requestedVia: "operator",
          operatorId,
          reason,
          locale,
          requestedAt: now,
          dueAt: deletionDueAt(now),
        },
        omit: OMIT,
      });
      await scheduleJobsOf(tx, created, now);
      return { row: created, goesWith: standing.goesWith };
    } catch (error) {
      if ((error as { code?: string }).code === "P2002")
        throw new AccountDeletionError("already_scheduled", [], 0, true);
      throw error;
    }
  });
  inBackground(async () => {
    await notifyPerson(
      row,
      "scheduled",
      goesWith.map((o) => o.name),
    );
  });
  return { id: row.id.toString(), dueAt: row.dueAt.toISOString() };
}

// NOTE: an open account request, by its id, cancelled by the operator and recorded so; one settled
// meanwhile is a 404. `null` when the id is no account's request (the caller tries an
// organization's).
export async function cancelAccountDeletionAsOperator(
  operatorId: bigint,
  requestId: bigint,
  now: Date = new Date(),
): Promise<boolean> {
  const row = await instanceTransaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM deletion_requests WHERE id = ${requestId} FOR UPDATE`;
    const request = await tx.deletionRequest.findUnique({
      where: { id: requestId },
      omit: OMIT,
    });
    if (request?.subject !== "account") return null;
    if (request.canceledAt || request.executedAt || request.userId === null)
      throw new AccountDeletionError("not_scheduled", [], 0, true);
    const settled = await tx.deletionRequest.updateMany({
      where: { id: request.id, ...OPEN },
      data: {
        canceledAt: now,
        settledAt: now,
        canceledById: operatorId,
        canceledVia: "operator",
      },
    });
    if (settled.count === 0)
      throw new AccountDeletionError("not_scheduled", [], 0, true);
    await cancelJobsOf(tx, request.id);
    return request;
  });
  if (!row) return false;
  inBackground(async () => {
    await notifyPerson(row, "canceled");
  });
  return true;
}
