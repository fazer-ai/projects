import type {
  ActorVia,
  RecordActivityInput,
} from "@/api/features/core/activity/activity.service";
import { nextUnusedOccurrence } from "@/api/features/tasks/recurrence/engine";
import {
  dateColumn,
  instantOf,
  placeOccurrence,
  plainDateOf,
  type RecurrenceRow,
  ruleOf,
} from "@/api/features/tasks/recurrence/recurrence.rules";
import type { TransactionClient } from "@/api/lib/tx";
import { formatInstant } from "@/shared/dates";

// NOTE: What happens to a recurring task when it enters DONE, and when a reopen takes that back. The
// tasks service calls these from every path that completes or reopens (`complete`, `PATCH
// statusId`, `reorder` with `statusId`, `reopen`), inside its own transaction and under the task's
// row lock, so there is exactly one roll per completed occurrence. Nothing here imports the tasks
// service: the dependency goes one way.

export interface RollingTask {
  id: bigint;
  dueAt: Date | null;
  startAt: Date | null;
  allDay: boolean;
  timezone: string;
  recurrence: RecurrenceRow;
}

export interface RollActor {
  userId: bigint;
  via: ActorVia;
  orgId: bigint;
}

export interface Rolled {
  previousDueAt: string;
  nextDueAt: string;
}

// NOTE: `rolled`: the task stays open with its next date, and the caller records `activity` last.
// `duplicate`: this occurrence was already completed (a concurrent request rolled it while this one
// waited for the lock, or the date was set back to one already done), so nothing happens. `final`:
// there is no next date (the series ran out, or the task has no date left to roll from), and the
// caller completes the task for good.
//
// `completionId`: the id of the `TaskCompletion` row this occurrence is recorded under -- for
// `rolled`, the row this call just created; for `duplicate`, the row an earlier call already
// created (the caller's own retry, or a different caller racing it). Round 35 review, finding 2:
// the client's Undo toast is bound to whichever completion its OWN request produced or found, so
// `undoLastRoll` below can check it is still undoing THAT one, not just "whatever is last" -- the
// server decides, with no client-side state. Absent on `final` when nothing was recorded at all
// (the task had no date left to complete in the first place).
// Round 39 review, team decision (see decisions[]): `duplicate`'s `completionId` is now OPTIONAL --
// `rollIfRecurring` (tasks.service.ts) also answers `duplicate` for a request whose OWN
// `occurrenceDueAt` no longer matches the task's current one (the row already moved past the
// occurrence a sequential retry still believes it is completing), and that mismatch can happen with
// NO completion ever recorded at all (the date was edited directly, never rolled) -- unlike the
// existing `taskCompletion` row match above, which always has one.
export type OccurrenceOutcome =
  | {
      kind: "rolled";
      rolled: Rolled;
      activity: RecordActivityInput;
      completionId: bigint;
    }
  | { kind: "duplicate"; completionId?: bigint }
  | { kind: "final"; completionId?: bigint };

// NOTE: Round 40 review, team decision (see decisions[]): the ONE definition of "which occurrence
// is this" -- a task's dueAt, or its startAt when the recurrence has no due date (a due-less
// recurring task rolls its start instead). Every route that can complete a task (`complete`, a
// `statusId` PATCH into DONE -- including one that ALSO edits dates in the same request --, a
// `statusId` reorder into DONE) and every reader of a completion's own identity (`finalCompletionId`,
// `completionForOccurrence`) goes through this SAME function, so "which occurrence" can never mean
// two different things in two different places.
export function occurrenceIdentity(task: {
  dueAt: Date | null;
  startAt: Date | null;
}): Date | null {
  return task.dueAt ?? task.startAt;
}

// NOTE: Round 36 review, finding 3. The final completion for an already-CLOSED occurrence, read
// without mutating anything -- used by `completeTask`'s idempotent early return (a second `complete`
// of a task some other caller already closed for good) so THAT response also carries the
// `completionId` its own Undo toast needs, same as the first responder's. `undefined` for a
// non-recurring task (`occurrenceIdentity` has nothing to match) or a recurring one with no matching row
// (should not happen for a genuinely closed task, but this is a read, so there is nothing to refuse).
export async function finalCompletionId(
  tx: TransactionClient,
  task: { id: bigint; dueAt: Date | null; startAt: Date | null },
): Promise<bigint | undefined> {
  const occurrence = occurrenceIdentity(task);
  if (occurrence === null) return undefined;
  const match = await tx.taskCompletion.findFirst({
    where: { taskId: task.id, occurrenceDueAt: occurrence, nextDueAt: null },
    orderBy: { id: "desc" },
  });
  return match?.id;
}

// NOTE: Round 40 review, team decision (see decisions[]): replaces round 39's `lastCompletionId`
// (the most recent completion for a task, WHATEVER occurrence it was for), which r40 review found
// could bind a stale request for occurrence A to a completion actually recorded for a LATER,
// different occurrence B -- `useTaskActions.complete` threads this straight into its own Undo
// toast, so that toast could then successfully undo B's roll instead of being refused. This looks
// up the completion for the EXACT occurrence the caller asked about, or answers `undefined` (never
// someone else's): `undefined` also covers a `null` occurrence (a due-less, start-less task can
// never have a recorded completion, `occurrenceIdentity` returns `null` for one, and the table has
// no row to match) and a real date with nothing recorded yet (the mismatch came from the date being
// edited directly, never rolled).
export async function completionForOccurrence(
  tx: TransactionClient,
  taskId: bigint,
  occurrence: Date | null,
): Promise<bigint | undefined> {
  if (occurrence === null) return undefined;
  const match = await tx.taskCompletion.findFirst({
    where: { taskId, occurrenceDueAt: occurrence },
    orderBy: { id: "desc" },
    select: { id: true },
  });
  return match?.id;
}

export async function completeOccurrence(
  tx: TransactionClient,
  task: RollingTask,
  params: {
    // NOTE: The task's dates (and the rule's `rollSeq`) as the request saw them BEFORE waiting for
    // the row lock. Two completions of the same occurrence that arrive together both saw the same
    // date; the first rolls it, and the second, finding a completion for the date it saw, changes
    // nothing.
    seen: {
      dueAt: Date | null;
      startAt: Date | null;
      rollSeq: number | null;
      recurrenceId: bigint | null;
    } | null;
    actor: RollActor;
    now: Date;
    note?: string;
    // NOTE: The row's OWN dueAt/startAt/allDay before this same request's PATCH moved them, only
    // when a PATCH edited dates (or flipped allDay) in the same request that also completes. `task`
    // above already carries the PATCH-applied shape (the occurrence actually being completed, which
    // `rolled`/`occurrenceDueAt` correctly key on), so without this the row's true prior state is
    // nowhere in the audit trail: `task.rolled`'s own before/after is "occurrence completed -> next
    // occurrence", never "what was on the row before this request touched it at all" (measured: a
    // timed October 2 PATCHed to an all-day October 3 while completing recorded October 3 -> 4 and
    // nothing else, losing both the original date and the allDay flip). Left out entirely for a plain
    // completion, which never touches dates first, so `before`/`after` there stay exactly
    // `{ dueAt, startAt }` as documented and tested.
    editedFrom?: { dueAt: Date | null; startAt: Date | null; allDay: boolean };
  },
): Promise<OccurrenceOutcome> {
  // NOTE: `occurrence === null` is NOT an early exit on its own: a PATCH that clears the task's own
  // dates while also completing (`{ statusId: DONE, dueAt: null }`) hands `completeOccurrence` a
  // `task` with nothing left to key a candidate on, but the duplicate check below still has to run
  // first. Racing a plain completion that rolled the SAME occurrence first is caught by the `seq`
  // check below, not by `seen`'s raw date: `seen` used to sit in `candidates` too (matched against
  // `occurrenceDueAt` alongside `occurrence`), which is exact for "was THIS occurrence already
  // completed" but wrong for "did a race already consume what I saw", since `seen`'s date can
  // coincidentally equal a completely unrelated, much OLDER completion that has nothing to do with
  // any race (measured: complete a daily task's Oct 2, PATCH its date back to Oct 2 with no
  // completion involved, then PATCH `{dueAt: "Oct 4", statusId: DONE}`; the pre-lock `seen` reads
  // Oct 2, which matches the FIRST completion's `occurrenceDueAt` even though nothing raced this
  // request and Oct 4 was never completed, silently discarding the explicit date change as a
  // "duplicate"). `seq` never repeats and is stamped with the EXACT pre-lock value a race's winner
  // consumed, so it does not share this false positive: the historical Oct 2 completion's own `seq`
  // is whatever it was at the time, not this request's `seenSeq`, unless a race genuinely happened.
  const occurrence = occurrenceIdentity(task);
  const seen = params.seen ? occurrenceIdentity(params.seen) : null;
  const candidates = occurrence !== null ? [occurrence] : [];
  const { recurrence } = task;
  // NOTE: `seq` is the rule's `rollSeq` as of the request's pre-lock read, stamped on the completion
  // this request goes on to create; a completion already recorded under that exact value means
  // someone else completed the occurrence this request queued for, before it got the lock, no matter
  // what the raw dates now say. That "no matter what" is load-bearing: a request that also PATCHes
  // the due date backward before completing (`precedingDueAt`, below) can roll the task right back
  // onto the date it started from, which a losing racer's own `occurrence` would then equal too,
  // indistinguishable from a genuinely new, later, legitimate completion of that same date by raw
  // value alone (measured). `rollSeq` never repeats, so it is exact where the dates can only guess.
  // A pre-lock `rollSeq` is only trustworthy against the SAME rule it was read from: `PUT
  // /recurrence` deletes the old rule and creates a new one (a new id, its own `rollSeq` starting at
  // 0), so a rule replaced between this request's pre-lock read and its lock leaves `params.seen`
  // holding a count that belongs to a rule that no longer exists. Stamping that stale count on the
  // new rule's id, then incrementing the new rule from 0, makes the real first completion under the
  // new rule collide with the phantom one and read as a duplicate forever after. When the ids don't
  // match, the fresh, locked `recurrence.rollSeq` is the only value that means anything.
  //
  // `seenSeq` is ONLY for the check below (did someone else already complete the state I saw before
  // I queued), never for what gets assigned: an undo racing this same request can move the SAME
  // rule's `rollSeq` backward between the pre-lock read and the lock (it deletes a completion and
  // decrements), so a matching `recurrenceId` does not mean the pre-lock VALUE is still current. A
  // completion stamped with that stale value while the fresh counter had already moved skips or
  // repeats a slot and reads every later completion as a duplicate of one that was undone (measured).
  // Every new completion is stamped from the fresh, locked `recurrence.rollSeq` instead, whatever
  // this request's own `seenSeq` says.
  const seenSeq =
    params.seen?.recurrenceId === recurrence.id
      ? (params.seen?.rollSeq ?? recurrence.rollSeq)
      : recurrence.rollSeq;
  const completed = await tx.taskCompletion.findFirst({
    where: {
      taskId: task.id,
      OR: [
        { occurrenceDueAt: { in: candidates } },
        { recurrenceId: recurrence.id, seq: seenSeq },
      ],
    },
    select: { id: true },
  });
  if (completed) return { kind: "duplicate", completionId: completed.id };
  if (occurrence === null) return { kind: "final" };

  // NOTE: `@@unique([taskId, occurrenceDueAt])` (schema.prisma) refuses two completions of the same
  // taskId+date, and the query below matches that same scope (taskId, no recurrenceId filter): the
  // constraint does not care which rule produced a date, only that this task never completed it
  // twice, so a rule that computes a date already used under an OLDER rule must also be skipped.
  // Without this, a backward date edit between two completions can put the task's own `dueAt` back
  // onto a date this same series already rolled through: `daily`, complete a task due Oct 2 a day
  // early (occurrence Oct 2, next Oct 3, recorded), PATCH the due date from Oct 3 back to Oct 1, then
  // complete again (occurrence Oct 1, next Oct 2 — but Oct 2 is already `occurrenceDueAt` from the
  // first completion). The task's `dueAt` is silently set back to an already-completed date, and
  // every later attempt to complete it reads that date as a duplicate of the FIRST roll and returns
  // `{ kind: "duplicate" }` forever, since nothing ever advances the task past it again (measured).
  const usedDates = await tx.taskCompletion.findMany({
    where: { taskId: task.id },
    select: { occurrenceDueAt: true },
  });
  const used = new Set(usedDates.map((row) => row.occurrenceDueAt.getTime()));

  // NOTE: `nextUnusedOccurrence` (engine.ts) is the one core shared with every preview path
  // (`upcomingOccurrences`), so the roll and what a preview promises about it can no longer drift
  // apart the way they did across rounds 13-15. `isUsed` compares the PLACED occurrence (the task's
  // own zone), matching what `used` was built from (`occurrenceDueAt`, itself always a placed date).
  const next = nextUnusedOccurrence(
    ruleOf(recurrence),
    {
      dueAt: task.dueAt && instantOf(task.dueAt),
      startAt: task.startAt && instantOf(task.startAt),
      allDay: task.allDay,
      timezone: task.timezone,
      now: instantOf(params.now),
    },
    (date) => used.has(placeOccurrence(date, task).getTime()),
  );
  const dueAt = next?.dueAt ? placeOccurrence(next.dueAt, task) : null;
  const startAt = next?.startAt ? placeOccurrence(next.startAt, task) : null;
  const nextAt = dueAt ?? startAt;
  const created = await tx.taskCompletion.create({
    select: { id: true },
    data: {
      orgId: params.actor.orgId,
      taskId: task.id,
      recurrenceId: recurrence.id,
      occurrenceDueAt: occurrence,
      // NOTE: History/display only now; duplicate detection above is `seq`-based (see the NOTE
      // there for why a date, even this one, cannot carry that weight on its own).
      precedingDueAt:
        seen && seen.getTime() !== occurrence.getTime() ? seen : null,
      seq: recurrence.rollSeq,
      hadDueAt: task.dueAt !== null,
      timezone: task.timezone,
      allDay: task.allDay,
      completedAt: params.now,
      completedById: params.actor.userId,
      via: params.actor.via,
      nextDueAt: nextAt,
      // NOTE: Only when startAt is a genuine second field (the task also has a dueAt, which is the
      // occurrence marker above). A task with no dueAt already has its start's before/after in
      // occurrenceDueAt/nextDueAt; recording it twice under a different name would just be two
      // sources of truth for the same value.
      previousStartAt: task.dueAt ? task.startAt : null,
      nextStartAt: task.dueAt ? startAt : null,
      note: params.note ?? null,
      previousDtstart: recurrence.dtstart,
    },
  });
  // NOTE: Bumped unconditionally, `final` included: `seq` values must never repeat under a live
  // rule regardless of whether this completion had a next date to roll to.
  await tx.taskRecurrence.update({
    where: { id: recurrence.id },
    data: { rollSeq: { increment: 1 } },
  });
  if (!next || nextAt === null) {
    return { kind: "final", completionId: created.id };
  }

  // NOTE: `task.allDay` is the shape this roll placed the occurrence WITH (a PATCH that both
  // switches all-day/timed and completes in the same request passes the requested shape in here,
  // not the row's old one; see `rollIfRecurring`'s caller). Leaving it out of this write let the roll
  // persist a `dueAt`/`startAt` placed for the new shape under the row's old `allDay` flag, silently
  // reverting the very switch the same request asked for.
  await tx.task.update({
    where: { id: task.id },
    data: { dueAt, startAt, allDay: task.allDay },
  });
  const reanchored = !next.dtstart.equals(plainDateOf(recurrence.dtstart));
  await tx.taskRecurrence.update({
    where: { id: recurrence.id },
    data: {
      lastRolledAt: params.now,
      ...(reanchored ? { dtstart: dateColumn(next.dtstart) } : {}),
    },
  });

  const show = (at: Date | null) =>
    at ? formatInstant(at, task.timezone) : null;
  const rolled = {
    previousDueAt: show(occurrence) as string,
    nextDueAt: show(nextAt) as string,
  };
  return {
    kind: "rolled",
    rolled,
    completionId: created.id,
    activity: {
      orgId: params.actor.orgId,
      entityType: "TASK",
      entityId: task.id,
      actorId: params.actor.userId,
      actorVia: params.actor.via,
      action: "task.rolled",
      before: {
        dueAt: show(task.dueAt),
        startAt: show(task.startAt),
        ...(reanchored
          ? { dtstart: plainDateOf(recurrence.dtstart).toString() }
          : {}),
        // NOTE: See `editedFrom` above: the row's own prior shape, only when this same request's
        // PATCH moved it before completing and it actually differs from what's already shown above.
        ...(params.editedFrom &&
        (!sameInstant(params.editedFrom.dueAt, task.dueAt) ||
          !sameInstant(params.editedFrom.startAt, task.startAt) ||
          params.editedFrom.allDay !== task.allDay)
          ? {
              precedingDueAt: show(params.editedFrom.dueAt),
              precedingStartAt: show(params.editedFrom.startAt),
              precedingAllDay: params.editedFrom.allDay,
            }
          : {}),
      },
      after: {
        dueAt: show(dueAt),
        startAt: show(startAt),
        ...(reanchored ? { dtstart: next.dtstart.toString() } : {}),
      },
      meta: { ...rolled, ...(params.note ? { note: params.note } : {}) },
    },
  };
}

// NOTE: Two dates agree when both are absent or both name the same instant. Used to check that
// neither half of an occurrence moved behind the roll's back before undoing it.
function sameInstant(a: Date | null, b: Date | null): boolean {
  return a === null ? b === null : b !== null && a.getTime() === b.getTime();
}

// NOTE: Reopening an OPEN recurring task undoes its last roll: the dates go back to the occurrence
// that was completed, that completion is deleted, and the anchor and `lastRolledAt` return to what
// they were. Only while it is still undoable: the last completion must be a roll and the task must
// still have the dates that roll gave it, due AND start (a PATCH of either since then means the
// person already moved on, and guessing would overwrite their date). `null` when it is not undoable,
// which the route answers as a 422. The anchor is restored only when the roll was made under the
// rule the task has now, identified by `recurrenceId` rather than by comparing timestamps: a `PUT`
// racing this same completion for the task's lock can create the replacement row with a
// `createdAt` (a DB default, the transaction's start) that lands before this roll's own
// application-generated `completedAt`, even though the roll ran first, which a time comparison
// would misread as "made under the new rule". A rule set after the roll keeps its own anchor.
export async function undoLastRoll(
  tx: TransactionClient,
  task: RollingTask,
  actor: RollActor,
  // NOTE: Round 35 review, finding 2. When given, the last completion must be EXACTLY this one, or
  // this call answers ineligible (null, the same as "nothing to undo") without touching anything --
  // additive, so a caller with no completion identity of its own (nothing passed) keeps today's
  // "undo whatever is last" behavior. This is what lets a toast bound to the completion IT produced
  // ask "is my own completion still the one to undo", instead of the client guessing at eligibility
  // with its own state: two tabs each completing the same occurrence, then one of them undoing,
  // leaves the OTHER tab's stale toast correctly refused (its own completion is no longer last) even
  // though the task itself is still open with an undoable roll -- just not this toast's roll.
  expectedCompletionId?: bigint,
): Promise<{ activity: RecordActivityInput } | null> {
  const last = await tx.taskCompletion.findFirst({
    where: { taskId: task.id },
    orderBy: { id: "desc" },
  });
  if (expectedCompletionId !== undefined && last?.id !== expectedCompletionId) {
    return null;
  }
  // NOTE: Compared against the DUE and START fields directly, by what `last.hadDueAt` says they mean,
  // never through `occurrenceIdentity`'s due-or-start fallback on the task's CURRENT shape: a task that had
  // both at roll time can lose its `dueAt` to a later PATCH while `startAt` happens to still equal
  // what the roll left there, which `occurrenceIdentity` alone cannot tell apart from an untouched task
  // (measured: clearing `dueAt` after a roll where it equalled `startAt` still undid the roll).
  const dueOk = last?.hadDueAt
    ? sameInstant(last.nextDueAt, task.dueAt)
    : task.dueAt === null;
  const startOk = last?.hadDueAt
    ? sameInstant(last.nextStartAt, task.startAt)
    : sameInstant(last?.nextDueAt ?? null, task.startAt);
  // NOTE: An all-day date is an absolute instant standing in for "noon in the task's zone"; a
  // timezone PATCHed after the roll leaves the stored instant untouched but changes what it reads as
  // (measured: restoring it produced 11:00 with `allDay: true`). Same treatment as a date PATCHed
  // since: refuse rather than restore something that no longer means what it did when it was
  // recorded, instead of re-placing it into a shape the roll never actually produced.
  const timezoneOk = last?.timezone === task.timezone;
  // NOTE: The same failure mode as `timezoneOk`, from the other side: a PATCH that switches
  // all-day/timed since the roll leaves the stored instant untouched but changes what it means (noon
  // of a whole day vs. an exact hour that happens to land on noon), and restoring it under the
  // NEW shape reads as a different moment even though every date check above still agrees (measured:
  // an 11:00 instant put back with `allDay: true` read as noon everywhere but the clock).
  const allDayOk = last?.allDay === task.allDay;
  if (
    !last ||
    last.nextDueAt === null ||
    !dueOk ||
    !startOk ||
    !timezoneOk ||
    !allDayOk
  ) {
    return null;
  }
  const { recurrence } = task;
  // NOTE: Both halves are restored from what the completion recorded, never reconstructed from a
  // span: a due date and a start date can each cross a daylight-saving change differently, so the
  // due date's wall-clock span is not always the start date's too (measured: undoing a roll made
  // across a spring-forward gap landed the start an hour off).
  const dueAt = last.hadDueAt ? last.occurrenceDueAt : null;
  const startAt = last.hadDueAt ? last.previousStartAt : last.occurrenceDueAt;
  await tx.task.update({ where: { id: task.id }, data: { dueAt, startAt } });
  await tx.taskCompletion.delete({ where: { id: last.id } });
  if (last.recurrenceId !== null && last.recurrenceId === recurrence.id) {
    const previous = await tx.taskCompletion.findFirst({
      where: {
        taskId: task.id,
        nextDueAt: { not: null },
        recurrenceId: recurrence.id,
      },
      orderBy: { id: "desc" },
      select: { completedAt: true },
    });
    await tx.taskRecurrence.update({
      where: { id: recurrence.id },
      data: {
        dtstart: last.previousDtstart,
        lastRolledAt: previous?.completedAt ?? null,
        // NOTE: The `seq` slot this completion held is freed for reuse: whoever completes this
        // occurrence next queues under the same `rollSeq` value again, which is exactly right, since
        // it is the same occurrence being completed again after having been undone.
        rollSeq: { decrement: 1 },
      },
    });
  }
  const show = (at: Date | null) =>
    at ? formatInstant(at, task.timezone) : null;
  return {
    activity: {
      orgId: actor.orgId,
      entityType: "TASK",
      entityId: task.id,
      actorId: actor.userId,
      actorVia: actor.via,
      action: "task.reopened",
      before: { dueAt: show(task.dueAt), startAt: show(task.startAt) },
      after: { dueAt: show(dueAt), startAt: show(startAt) },
      meta: {
        undoneRoll: {
          previousDueAt: show(last.occurrenceDueAt),
          nextDueAt: show(last.nextDueAt),
        },
      },
    },
  };
}

// NOTE: Reopening a recurring task that was completed for good (its series had no next date) opens
// that occurrence again, so its completion goes: otherwise completing it once more would find it
// already done and change nothing, and the task could never be closed again.
//
// `expectedCompletionId` (round 36 review, finding 2) is the closed-task sibling of
// `undoLastRoll`'s own parameter: when given, this only forgets the completion when it is EXACTLY
// the one identified, answering ineligible (`false`, nothing mutated) otherwise -- a stale toast
// bound to an EARLIER final completion (superseded by a later completer racing it, or its own
// retry) must not delete whatever completion happens to be there now. Omitted, today's "forget
// whatever is there" behavior is unchanged (the PATCH/reorder "manual reopen out of DONE" callers
// below never carry a toast's completion identity). Returns `true` when the caller may proceed to
// mutate the task's status; the caller checks this BEFORE any status change, so an ineligible undo
// leaves the task exactly as it was (docs/recurrence.md).
export async function forgetFinalCompletion(
  tx: TransactionClient,
  task: { id: bigint; dueAt: Date | null; startAt: Date | null },
  expectedCompletionId?: bigint,
): Promise<boolean> {
  const occurrence = occurrenceIdentity(task);
  if (occurrence === null) return expectedCompletionId === undefined;
  if (expectedCompletionId !== undefined) {
    const match = await tx.taskCompletion.findFirst({
      where: { taskId: task.id, occurrenceDueAt: occurrence, nextDueAt: null },
      orderBy: { id: "desc" },
    });
    if (match?.id !== expectedCompletionId) return false;
  }
  await tx.taskCompletion.deleteMany({
    where: { taskId: task.id, occurrenceDueAt: occurrence, nextDueAt: null },
  });
  return true;
}
