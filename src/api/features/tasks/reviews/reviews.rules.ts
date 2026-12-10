import type { Prisma, UserKind } from "@/../generated/prisma/client";
import {
  AVATAR_SELECT,
  avatarUrlOf,
  type OwnerView,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import type { ReviewOnApprove } from "@/shared/reviews";

// NOTE: fazer-ai/projects#259. What the tasks service, the filter compiler and the reviews service
// share about a review request, with no import of any of them: the predicate for "open", the shape
// a task carries, and the refusals.

// NOTE: THE definition of an open review request, for every read and write: not resolved, and of
// the one kind there is. A task has at most one (`task_waits_open_task_key`).
export function openReviewWhere(): Prisma.TaskWaitWhereInput {
  return { resolvedAt: null, kind: "REVIEW" };
}

export const REVIEW_SELECT = {
  id: true,
  note: true,
  onApprove: true,
  createdAt: true,
  approverToldAt: true,
  approver: {
    select: {
      id: true,
      handle: true,
      name: true,
      ownerId: true,
      timezone: true,
      ...AVATAR_SELECT,
      // NOTE: the owner's timezone, for `zoneOf`, beside what `AVATAR_SELECT` reads of them.
      owner: { select: { ...AVATAR_SELECT.owner.select, timezone: true } },
    },
  },
  requestedBy: {
    select: {
      id: true,
      handle: true,
      name: true,
      ownerId: true,
      ...AVATAR_SELECT,
    },
  },
} as const satisfies Prisma.TaskWaitSelect;

// NOTE: What `TASK_SELECT` asks for: the open request, if there is one.
export const OPEN_REVIEW_OF_TASK = {
  where: openReviewWhere(),
  select: REVIEW_SELECT,
  take: 1,
} as const;

type ReviewRow = Prisma.TaskWaitGetPayload<{ select: typeof REVIEW_SELECT }>;

// NOTE: "em aprovação com <approver> desde <requestedAt>", on every read of the task. `ownerId` is
// the person behind an agent: the request is that person's to answer, or to cancel.
export interface ReviewView {
  id: string;
  approver: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    ownerId: string | null;
    avatarUrl: string | null;
    // NOTE: fazer-ai/projects#337. Whose agent it is, with their picture; null for a human.
    owner?: OwnerView | null;
  };
  requestedBy: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    ownerId: string | null;
    // NOTE: the person behind an agent that asked, whom a `return` gives the task back to and the
    // approve button names ("Aprovar e devolver para Gabriel", fazer-ai/projects#336); null for a
    // person. Always sent; optional in the type for the callers that build one by hand.
    owner?: OwnerView | null;
  };
  requestedAt: string;
  note: string | null;
  // NOTE: what approving does, as whoever asked declared it (fazer-ai/projects#336).
  onApprove: ReviewOnApprove;
  // NOTE: the approver already heard of this request today, on their own calendar (it was made,
  // a reminder went out or a nudge did): a nudge now would be refused, so a screen that offers
  // "Cobrar" says why it cannot go instead (the verifier on fazer-ai/projects#277).
  approverToldToday: boolean;
  // NOTE: and when that stops being true, the start of the approver's next day (null while a
  // nudge can go): a screen that shows "Cobrar" disabled lets it go again at that instant, on
  // the approver's calendar and not the reader's (Codex r4 on fazer-ai/projects#277).
  nudgeAvailableAt: string | null;
}

// NOTE: fazer-ai/projects#340. On a closed task whose last request ended approved, who approved it
// and when: the review block a notification of the approval lands on is gone with the request, so
// the panel keeps this much of it (the holdout verifier on #356).
export interface ApprovalView {
  by: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    avatarUrl: string | null;
    owner: OwnerView | null;
  };
  approvedAt: string;
}

export const APPROVAL_SELECT = {
  taskId: true,
  outcome: true,
  resolvedAt: true,
  resolvedBy: {
    select: { id: true, handle: true, name: true, ...AVATAR_SELECT },
  },
  approver: {
    select: { id: true, handle: true, name: true, ...AVATAR_SELECT },
  },
} as const satisfies Prisma.TaskWaitSelect;

type ApprovalRow = Prisma.TaskWaitGetPayload<{
  select: typeof APPROVAL_SELECT;
}>;

export function serializeApproval(row: ApprovalRow): ApprovalView | null {
  // NOTE: who answered, or the approver when that person is gone (`resolvedBy` is SET NULL).
  const by = row.resolvedBy ?? row.approver;
  if (row.outcome !== "APPROVED" || !row.resolvedAt || !by) return null;
  return {
    by: {
      id: by.id.toString(),
      handle: by.handle,
      name: by.name,
      kind: by.kind,
      avatarUrl: avatarUrlOf(by),
      owner: ownerOf(by),
    },
    approvedAt: row.resolvedAt.toISOString(),
  };
}

// NOTE: whose calendar a person's days are counted on: an agent has no day of its own, so its
// owner's.
export function zoneOf(
  user: { timezone: string; owner: { timezone: string } | null } | null,
): string {
  return user?.owner?.timezone ?? user?.timezone ?? "UTC";
}

// NOTE: THE reading of "the approver was told today", for the nudge's limit and for every answer
// that says whether a nudge can go: the last time the app told them (when the request was made,
// until a reminder or a nudge says otherwise) falls on today's date on the approver's calendar.
export function approverToldToday(
  wait: {
    createdAt: Date;
    approverToldAt: Date | null;
    approver: { timezone: string; owner: { timezone: string } | null } | null;
  },
  now: Date,
): boolean {
  return sameLocalDay(
    wait.approverToldAt ?? wait.createdAt,
    now,
    zoneOf(wait.approver),
  );
}

// NOTE: the instant a nudge can go again: the start of the approver's next day, read with the
// same rule that refuses one (`approverToldToday`); null while one can go now.
export function nudgeAvailableAt(
  wait: Parameters<typeof approverToldToday>[0],
  now: Date,
): Date | null {
  if (!approverToldToday(wait, now)) return null;
  const today = localIn(now, zoneOf(wait.approver));
  const next = today
    .toPlainDate()
    .add({ days: 1 })
    .toZonedDateTime({ timeZone: today.timeZoneId });
  return new Date(next.epochMilliseconds);
}

export function serializeReview(
  row: ReviewRow | undefined,
  now: Date = new Date(),
): ReviewView | null {
  // NOTE: a review always names its approver (`task_waits_review_has_approver_check`).
  if (!row?.approver) return null;
  return {
    id: row.id.toString(),
    approver: {
      id: row.approver.id.toString(),
      handle: row.approver.handle,
      name: row.approver.name,
      kind: row.approver.kind,
      ownerId: row.approver.ownerId?.toString() ?? null,
      avatarUrl: avatarUrlOf(row.approver),
      owner: ownerOf(row.approver),
    },
    requestedBy: {
      id: row.requestedBy.id.toString(),
      handle: row.requestedBy.handle,
      name: row.requestedBy.name,
      kind: row.requestedBy.kind,
      ownerId: row.requestedBy.ownerId?.toString() ?? null,
      owner: ownerOf(row.requestedBy),
    },
    requestedAt: row.createdAt.toISOString(),
    note: row.note,
    onApprove: row.onApprove,
    approverToldToday: approverToldToday(row, now),
    nudgeAvailableAt: nudgeAvailableAt(row, now)?.toISOString() ?? null,
  };
}

// NOTE: The tasks with an open request whose approver (`side: "approver"`) or requester is one of
// `ids`. With `me`, the person's agents count as the person on both sides, as `creator eq me` reads
// a task an agent created: a request made to my agent waits on me, and one my agent made is mine.
export function reviewPartyWhere(
  side: "approver" | "requestedBy",
  ids: readonly bigint[],
  me: bigint | null,
): Prisma.TaskWhereInput {
  const column = side === "approver" ? "approverId" : "requestedById";
  return {
    waits: {
      some: {
        ...openReviewWhere(),
        OR: [
          { [column]: { in: [...ids] } },
          ...(me === null ? [] : [{ [side]: { ownerId: me } }]),
        ],
      },
    },
  };
}

export function inReviewWhere(inReview: boolean): Prisma.TaskWhereInput {
  return {
    waits: inReview ? { some: openReviewWhere() } : { none: openReviewWhere() },
  };
}

export type ReviewRule =
  | "review_self"
  | "review_unknown_approver"
  | "review_not_a_member"
  | "review_approver_cannot_see"
  | "review_task_closed"
  | "review_comment_blank"
  | "review_on_approve_invalid";

// NOTE: A 422: the request cannot be made, or answered, as it was sent.
export class ReviewRuleError extends Error {
  constructor(readonly rule: ReviewRule) {
    super(`review rule violated: ${rule}`);
    this.name = "ReviewRuleError";
  }
}

// NOTE: A 409: the task's state is not the one the call needs (a request already open, or none,
// or not the request the caller named: `changed`).
export class ReviewConflictError extends Error {
  constructor(
    readonly state:
      | "already_open"
      | "not_open"
      | "not_completed"
      | "changed"
      | "told_today",
    // NOTE: on `told_today`, until when: the start of the approver's next day, which a client
    // holds "Cobrar" until (Codex r10 on fazer-ai/projects#277).
    readonly nudgeAvailableAt: Date | null = null,
  ) {
    super(`review conflict: ${state}`);
    this.name = "ReviewConflictError";
  }
}

// NOTE: A 403: the caller sees the task but is not who this answer belongs to. Only the named
// approver approves or asks for changes, and only the requester cancels; an admin is neither.
export class ReviewForbiddenError extends Error {
  constructor(readonly who: "approver" | "requester") {
    super(`only the ${who} may do this`);
    this.name = "ReviewForbiddenError";
  }
}

// NOTE: Reminders (fazer-ai/projects#259). A request that sits is told again to the approver every
// `APPROVER_REMINDER_DAYS` business days and to whoever asked every `REQUESTER_REMINDER_DAYS`,
// from `REMINDER_HOUR` on the recipient's own clock, so nobody is reminded at midnight because a
// planner pass happened to cross the day there.
// A business day is Monday to Friday on the recipient's calendar. There are no holidays: the app
// has no calendar of them, and a reminder on one is a notification that waits, not an error.
export const APPROVER_REMINDER_DAYS = 2;
export const REQUESTER_REMINDER_DAYS = 5;
export const REMINDER_HOUR = 9;

function localIn(at: Date, timezone: string): Temporal.ZonedDateTime {
  const instant = Temporal.Instant.fromEpochMilliseconds(at.getTime());
  try {
    return instant.toZonedDateTimeISO(timezone);
  } catch {
    // NOTE: a zone the runtime does not know (a row from elsewhere) reads as UTC; the reminder is
    // a few hours off, never lost and never a planner pass that throws.
    return instant.toZonedDateTimeISO("UTC");
  }
}

const isBusinessDay = (date: Temporal.PlainDate) => date.dayOfWeek <= 5;

// NOTE: How many business days have begun after the day of `from`, the day of `now` included, on
// the calendar of `timezone`. Asked on a Friday: 0 through the weekend, 1 on Monday.
export function businessDaysSince(
  from: Date,
  now: Date,
  timezone: string,
): number {
  const start = localIn(from, timezone).toPlainDate();
  const end = localIn(now, timezone).toPlainDate();
  const span = start.until(end).days;
  if (span <= 0) return 0;
  const weeks = Math.floor(span / 7);
  let days = weeks * 5;
  for (let step = weeks * 7 + 1; step <= span; step++) {
    if (isBusinessDay(start.add({ days: step }))) days += 1;
  }
  return days;
}

// NOTE: Whether someone last told at `since` is due a reminder now: `days` business days later or
// more, on a business day, from `REMINDER_HOUR`.
export function reminderDue(
  since: Date,
  now: Date,
  timezone: string,
  days: number,
): boolean {
  const local = localIn(now, timezone);
  return (
    isBusinessDay(local.toPlainDate()) &&
    local.hour >= REMINDER_HOUR &&
    businessDaysSince(since, now, timezone) >= days
  );
}

export function sameLocalDay(a: Date, b: Date, timezone: string): boolean {
  return localIn(a, timezone)
    .toPlainDate()
    .equals(localIn(b, timezone).toPlainDate());
}
