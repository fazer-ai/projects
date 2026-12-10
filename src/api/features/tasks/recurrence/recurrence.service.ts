import type { RecurrenceMode } from "@/../generated/prisma/client";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import type { ProjectViewer } from "@/api/features/tasks/projects/projects.service";
import {
  anchorFor,
  DEFAULT_PREVIEW_COUNT,
  previewOccurrences,
  type RecurrenceRule,
  upcomingOccurrences,
} from "@/api/features/tasks/recurrence/engine";
import {
  dateColumn,
  instantOf,
  placeOccurrence,
  plainDateOf,
  RECURRENCE_SELECT,
  type RecurrenceRow,
  RecurrenceRuleError,
  type RecurrenceView,
  ruleOf,
  serializeRecurrence,
} from "@/api/features/tasks/recurrence/recurrence.rules";
import {
  canonicalTimezone,
  inTransaction,
  lockVisibleTask,
  type TaskActor,
  type TaskChange,
  TaskNotFoundError,
  taskVisibleWhere,
} from "@/api/features/tasks/tasks/tasks.service";
import { clock } from "@/api/lib/clock";
import prisma from "@/api/lib/prisma";
import { RestoreRefusedError } from "@/api/lib/restore-error";
import type { TransactionClient } from "@/api/lib/tx";
import { formatInstant } from "@/shared/dates";
import {
  isPureInterval,
  normalizeRrule,
  parseShorthand,
  RecurrenceSpecError,
} from "@/shared/recurrence/shorthand";

// NOTE: The recurrence routes: set and remove a task's rule, preview it, list its history. The roll
// itself is not here: it runs inside `complete` (see `recurrence.roll.ts`).

export const OFFSET_DAYS_LIMIT = 366;
export const PREVIEW_MAX_COUNT = 366;
export const COMPLETIONS_DEFAULT_LIMIT = 50;
export const COMPLETIONS_MAX_LIMIT = 200;

export interface RecurrenceInput {
  spec?: string;
  rrule?: string;
  offsetDays?: number;
  mode?: RecurrenceMode;
  dtstart?: string;
  timezone?: string;
}

export interface RecurrencePreview
  extends Omit<RecurrenceView, "lastRolledAt"> {
  next: string[];
}

interface Resolved {
  rule: RecurrenceRule;
  shorthand: string | null;
}

// NOTE: One of `spec` (a shorthand or a raw RRULE, `!` included) or `rrule` (a raw RRULE only), and
// `mode` agreeing with it: `mode: FROM_COMPLETION` on a pure interval is the same as the `!`, and a
// `!` next to `mode: CALENDAR` has no single reading. The zone and the anchor default to what the
// caller says they default to.
function resolveRule(
  input: RecurrenceInput,
  fallback: {
    timezone: string;
    dtstart: (timezone: string) => Temporal.PlainDate;
  },
): Resolved {
  if ((input.spec === undefined) === (input.rrule === undefined)) {
    throw new RecurrenceRuleError("spec_or_rrule");
  }
  let rrule: string;
  let mode: RecurrenceMode;
  let shorthand: string | null;
  if (input.spec !== undefined) {
    ({ rrule, mode, shorthand } = parseShorthand(input.spec));
    if (mode === "FROM_COMPLETION" && input.mode === "CALENDAR") {
      throw new RecurrenceRuleError("mode_conflict");
    }
    if (mode === "CALENDAR" && input.mode === "FROM_COMPLETION") {
      mode = "FROM_COMPLETION";
      shorthand = shorthand === null ? null : `${shorthand}!`;
    }
  } else {
    rrule = normalizeRrule(input.rrule as string);
    mode = input.mode ?? "CALENDAR";
    shorthand = null;
  }
  if (mode === "FROM_COMPLETION" && !isPureInterval(rrule)) {
    throw new RecurrenceSpecError(
      "from_completion",
      "only a plain interval can count from the completion",
      input.spec ?? input.rrule,
    );
  }
  const timezone =
    input.timezone === undefined
      ? fallback.timezone
      : canonicalTimezone(input.timezone);
  return {
    rule: {
      rrule,
      mode,
      timeZone: timezone,
      offsetDays: input.offsetDays ?? 0,
      dtstart:
        input.dtstart === undefined
          ? fallback.dtstart(timezone)
          : parseDtstart(input.dtstart),
    },
    shorthand,
  };
}

function parseDtstart(raw: string): Temporal.PlainDate {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    throw new RecurrenceRuleError("invalid_dtstart");
  }
  try {
    return Temporal.PlainDate.from(raw.trim(), { overflow: "reject" });
  } catch {
    throw new RecurrenceRuleError("invalid_dtstart");
  }
}

interface DatedTask {
  dueAt: Date | null;
  startAt: Date | null;
  allDay: boolean;
  timezone: string;
}

type Db = TransactionClient | typeof prisma;

// NOTE: The dates this task already completed, in epoch milliseconds of the PLACED occurrence (the
// task's own zone, `placeOccurrence`'s convention), matching what `completeOccurrence`
// (recurrence.roll.ts) itself checks a roll against before landing on a date. Shared by every
// preview path so none of them can drift from what a real roll would actually skip.
async function usedDatesFor(
  client: Db,
  taskId: bigint,
  // NOTE: Only for a call OUTSIDE the task's own lock (the preview routes, which never hold one):
  // re-applies visibility directly on this query rather than trusting an earlier check on a
  // DIFFERENT statement to still hold (see `previewTaskRecurrence`'s own NOTE). `setRecurrence`
  // reads this under `lockVisibleTask`'s own lock, already the freshest word on visibility for that
  // transaction, so it passes nothing.
  viewer?: ProjectViewer,
): Promise<Set<number>> {
  const rows = await client.taskCompletion.findMany({
    where: viewer ? { taskId, task: taskVisibleWhere(viewer) } : { taskId },
    select: { occurrenceDueAt: true },
  });
  return new Set(rows.map((row) => row.occurrenceDueAt.getTime()));
}

// NOTE: What a task will do on its next rolls (`upcomingOccurrences`), shown in the task's own zone
// like its dates. A task left with no date has nothing to roll from, so it shows the bare series
// from now on. `used`, when given, is this task's own completion history: a real roll
// (`completeOccurrence`) never lands back on a date already there (docs/recurrence.md), and this
// mirrors that skip so the preview never promises a date the actual next completion would refuse.
function upcomingFor(
  rule: RecurrenceRule,
  task: DatedTask,
  now: Date,
  count: number,
  used?: ReadonlySet<number>,
): string[] {
  const isUsed = used
    ? (date: Temporal.ZonedDateTime) =>
        used.has(placeOccurrence(date, task).getTime())
    : undefined;
  const dates =
    task.dueAt === null && task.startAt === null
      ? previewOccurrences(rule, instantOf(now), count, isUsed)
      : upcomingOccurrences(
          rule,
          {
            dueAt: task.dueAt && instantOf(task.dueAt),
            startAt: task.startAt && instantOf(task.startAt),
            allDay: task.allDay,
            timezone: task.timezone,
            now: instantOf(now),
          },
          count,
          isUsed,
        );
  return dates.map((date) =>
    formatInstant(placeOccurrence(date, task), task.timezone),
  );
}

function sameRule(row: RecurrenceRow, resolved: Resolved): boolean {
  const { rule } = resolved;
  return (
    row.rrule === rule.rrule &&
    plainDateOf(row.dtstart).equals(rule.dtstart) &&
    row.timezone === rule.timeZone &&
    row.offsetDays === rule.offsetDays &&
    row.mode === rule.mode &&
    row.shorthand === resolved.shorthand
  );
}

// NOTE: `PUT /tasks/:id/recurrence`. The only thing that anchors (or re-anchors) a series: a PATCH of
// the task's dates never touches it. A task with no date has no occurrence to start from (422), and
// a rule with no date ahead of the task is refused rather than stored to do nothing (422). A new
// rule is a new row: its `id` is what a reopen compares against a completion's `recurrenceId` to
// tell whether the roll it would undo was made under this rule. The task's own dates are not moved:
// the rule takes over from the next completion.
export async function setRecurrence(
  id: bigint,
  input: RecurrenceInput,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<RecurrenceView & { next: string[] }> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    const current = row.dueAt ?? row.startAt;
    if (current === null) throw new RecurrenceRuleError("no_date");
    const resolved = resolveRule(input, {
      timezone: row.timezone,
      dtstart: (timezone) =>
        instantOf(current).toZonedDateTimeISO(timezone).toPlainDate(),
    });
    const next = upcomingFor(
      resolved.rule,
      row,
      new Date(clock.now().epochMilliseconds),
      DEFAULT_PREVIEW_COUNT,
      await usedDatesFor(tx, id),
    );
    // NOTE: The same-rule no-op is checked BEFORE rejecting an exhausted series: resubmitting the
    // exact rule already stored is a no-op regardless of whether it has any date left, and refusing
    // it here would make a task's FINAL occurrence (a FREQ=...;COUNT=2 task that already rolled
    // once, say) unable to save its own unchanged rule while that last occurrence is still open
    // (measured: `PUT` with the identical stored rule 422ed with `never_occurs` instead of returning
    // the existing rule with an empty `next`). A genuinely NEW or replacement rule still needs
    // somewhere ahead of the task to be worth storing, checked right after.
    const existing = row.recurrence;
    if (existing && sameRule(existing, resolved)) {
      return { ...serializeRecurrence(existing), next };
    }
    if (next.length === 0) throw new RecurrenceRuleError("never_occurs");
    if (existing) {
      await tx.taskRecurrence.delete({ where: { id: existing.id } });
    }
    const { rule } = resolved;
    const created = await tx.taskRecurrence.create({
      data: {
        orgId: viewer.orgId,
        taskId: id,
        rrule: rule.rrule,
        dtstart: dateColumn(rule.dtstart),
        timezone: rule.timeZone,
        offsetDays: rule.offsetDays,
        mode: rule.mode,
        shorthand: resolved.shorthand,
      },
      select: RECURRENCE_SELECT,
    });
    const view = serializeRecurrence(created);
    // NOTE: The rule lives in its own row (`task_recurrences`), so writing it never touches the
    // task's own columns and Prisma does not propagate a child row's change to its parent's
    // `updatedAt`. Past the no-op return above, a rule was genuinely created or replaced, so the
    // task itself changed too, the same way an assignment- or label-only PATCH forces the bump in
    // `tasks.service.ts` (measured: `GET /tasks/:id` kept reporting the task's last SCALAR change
    // while its `recurrence` was a brand new rule).
    await tx.task.update({ where: { id }, data: { updatedAt: new Date() } });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "recurrence.set",
      before: existing ? ruleFields(serializeRecurrence(existing)) : undefined,
      after: ruleFields(view),
    });
    emit({ taskId: id, projectId: row.projectId, action: "updated" });
    return { ...view, next };
  });
}

// NOTE: What the activity carries about a rule: the rule itself, not when it last rolled.
function ruleFields(view: RecurrenceView) {
  return {
    rrule: view.rrule,
    shorthand: view.shorthand,
    dtstart: view.dtstart,
    timezone: view.timezone,
    offsetDays: view.offsetDays,
    mode: view.mode,
  };
}

// NOTE: `DELETE /tasks/:id/recurrence`. The task stops rolling and becomes a plain task; the history
// of its completions stays. Removing a rule that is not there changes nothing.
export async function removeRecurrence(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<void> {
  const { viewer } = actor;
  await inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    if (!row.recurrence) return;
    await tx.taskRecurrence.delete({ where: { id: row.recurrence.id } });
    // NOTE: Same reasoning as `setRecurrence`'s: the rule lives in its own row, so removing it never
    // touches the task's own columns, and Prisma does not propagate that to `updatedAt` on its own.
    await tx.task.update({ where: { id }, data: { updatedAt: new Date() } });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "recurrence.removed",
      before: ruleFields(serializeRecurrence(row.recurrence)),
    });
    emit({ taskId: id, projectId: row.projectId, action: "updated" });
  });
}

// NOTE: `GET /tasks/:id/recurrence/preview`: the task's rule with the dates its next `count` rolls
// would give, completing each occurrence on its own date. The task itself, its recurrence and its
// completion history are three separate reads (Prisma's default relation strategy splits a to-one
// `select` into its own statement, same reasoning as `datesAndRollSeqFor`'s own NOTE, and
// `usedDatesFor` is a query of its own), so only re-checking visibility on the FIRST would leave a
// project turning private (or the viewer dropped from its members) between any two of them still
// handing back a rule or history read a moment after access was revoked. Same fix as
// `listCompletions`'s own history query: re-apply `taskVisibleWhere` directly on EACH read that can
// leak, rather than trusting an earlier check to still hold or reaching for a transaction (which
// would only guarantee the three reads AGREE with each other, not that they reflect the CURRENT
// state — a snapshot taken before the revocation would still, correctly under repeatable-read
// semantics, hand back the rule and history exactly as they were).
export async function previewTaskRecurrence(
  viewer: ProjectViewer,
  id: bigint,
  count: number,
): Promise<RecurrenceView & { next: string[] }> {
  const task = await prisma.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: { dueAt: true, startAt: true, allDay: true, timezone: true },
  });
  if (!task) throw new TaskNotFoundError("task");
  const recurrence = await prisma.taskRecurrence.findFirst({
    where: { taskId: id, task: taskVisibleWhere(viewer) },
    select: RECURRENCE_SELECT,
  });
  if (!recurrence) throw new RecurrenceRuleError("no_recurrence");
  return {
    ...serializeRecurrence(recurrence),
    next: upcomingFor(
      ruleOf(recurrence),
      task,
      new Date(clock.now().epochMilliseconds),
      count,
      await usedDatesFor(prisma, id, viewer),
    ),
  };
}

// NOTE: `POST /recurrence/preview`: a rule that belongs to no task yet (the UI while a spec is typed,
// an agent checking one before it sets it). The series from `dtstart` on, that day included, at noon
// in the rule's zone. `dtstart` defaults to today and the zone to the caller's.
export async function previewSpec(
  input: RecurrenceInput & { count: number },
  callerTimezone: string,
): Promise<RecurrencePreview> {
  const resolved = resolveRule(input, {
    timezone: callerTimezone,
    dtstart: (timezone) =>
      clock.now().toZonedDateTimeISO(timezone).toPlainDate(),
  });
  const { rule } = resolved;
  const next = previewOccurrences(
    rule,
    anchorFor(rule.dtstart, rule.timeZone),
    input.count,
  );
  if (next.length === 0) throw new RecurrenceRuleError("never_occurs");
  return {
    rrule: rule.rrule,
    shorthand: resolved.shorthand,
    dtstart: rule.dtstart.toString(),
    timezone: rule.timeZone,
    offsetDays: rule.offsetDays,
    mode: rule.mode,
    next: next.map((date) => date.toString({ timeZoneName: "never" })),
  };
}

export interface CompletionView {
  id: string;
  occurrenceDueAt: string;
  nextDueAt: string | null;
  completedAt: string;
  completedBy: { id: string; handle: string; kind: string } | null;
  via: string;
  note: string | null;
  // NOTE: fazer-ai/projects#259. Set when the completion was the approval of a review request: who
  // approved and who had asked. Null for a completion by hand.
  review: {
    approver: { id: string; handle: string; kind: string };
    requestedBy: { id: string; handle: string; kind: string };
  } | null;
}

// NOTE: `GET /tasks/:id/completions`: the history, newest first. The dates of an occurrence are shown
// in the task's zone, like the task's own; `completedAt` is an instant, like `doneAt`.
export async function listCompletions(
  viewer: ProjectViewer,
  id: bigint,
  page: { limit: number; offset: number },
): Promise<{
  data: CompletionView[];
  total: number;
  limit: number;
  offset: number;
}> {
  const task = await prisma.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: { timezone: true },
  });
  if (!task) throw new TaskNotFoundError("task");
  // NOTE: Re-applies visibility here rather than trusting the lookup above: project access can be
  // revoked between that read and these two (the project moving private, the viewer losing
  // membership), and filtering only by `taskId` would still hand back another project's history.
  const where = { taskId: id, task: taskVisibleWhere(viewer) };
  const [total, rows] = await Promise.all([
    prisma.taskCompletion.count({ where }),
    prisma.taskCompletion.findMany({
      where,
      orderBy: [{ completedAt: "desc" }, { id: "desc" }],
      skip: page.offset,
      take: page.limit,
      select: {
        id: true,
        occurrenceDueAt: true,
        nextDueAt: true,
        completedAt: true,
        via: true,
        note: true,
        completedBy: { select: { id: true, handle: true, kind: true } },
        review: {
          select: {
            approver: { select: { id: true, handle: true, kind: true } },
            requestedBy: { select: { id: true, handle: true, kind: true } },
          },
        },
      },
    }),
  ]);
  const party = (user: { id: bigint; handle: string; kind: string }) => ({
    id: user.id.toString(),
    handle: user.handle,
    kind: user.kind,
  });
  return {
    data: rows.map((row) => ({
      id: row.id.toString(),
      occurrenceDueAt: formatInstant(row.occurrenceDueAt, task.timezone),
      nextDueAt: row.nextDueAt
        ? formatInstant(row.nextDueAt, task.timezone)
        : null,
      completedAt: row.completedAt.toISOString(),
      completedBy: row.completedBy
        ? {
            id: row.completedBy.id.toString(),
            handle: row.completedBy.handle,
            kind: row.completedBy.kind,
          }
        : null,
      via: row.via,
      note: row.note,
      review: row.review?.approver
        ? {
            approver: party(row.review.approver),
            requestedBy: party(row.review.requestedBy),
          }
        : null,
    })),
    total,
    limit: page.limit,
    offset: page.offset,
  };
}

// NOTE: fazer-ai/projects#947 (docs/portability.md 5.4). The restore entry of a rule, for the import's
// writer alone. It keeps every rule of the data's shape (a well-formed RRULE, a valid zone and date,
// an offset within the limit, `FROM_COMPLETION` only on a plain interval) and none of the conditions
// of acting now: a task with no date, and a series with no occurrence ahead (a rule on its last
// occurrence), come back exactly as they were, with their roll history (`rollSeq`, `lastRolledAt`)
// and their stamps. A shape that fails throws `RecurrenceSpecError` or `RecurrenceRuleError`, which the
// writer reports as a loss, never a silent fix.
export interface RestoredRule {
  rrule: string;
  dtstart: string;
  timezone: string;
  mode: RecurrenceMode;
  offsetDays: number;
  shorthand: string | null;
  rollSeq: number;
  lastRolledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function restoreRecurrence(
  tx: TransactionClient,
  orgId: bigint,
  taskId: bigint,
  rule: RestoredRule,
): Promise<{ id: bigint }> {
  const rrule = normalizeRrule(rule.rrule);
  if (rule.mode === "FROM_COMPLETION" && !isPureInterval(rrule))
    throw new RecurrenceSpecError(
      "from_completion",
      "only a plain interval can count from the completion",
      rule.rrule,
    );
  if (
    !Number.isInteger(rule.offsetDays) ||
    Math.abs(rule.offsetDays) > OFFSET_DAYS_LIMIT
  )
    throw new RestoreRefusedError("recurrence_offset");
  const timezone = canonicalTimezone(rule.timezone);
  const dtstart = parseDtstart(rule.dtstart);
  if (!Number.isInteger(rule.rollSeq) || rule.rollSeq < 0)
    throw new RestoreRefusedError("recurrence_roll_seq");
  return tx.taskRecurrence.create({
    data: {
      orgId,
      taskId,
      rrule,
      dtstart: dateColumn(dtstart),
      timezone,
      offsetDays: rule.offsetDays,
      mode: rule.mode,
      shorthand: rule.shorthand,
      rollSeq: rule.rollSeq,
      lastRolledAt: rule.lastRolledAt,
      createdAt: rule.createdAt,
      updatedAt: rule.updatedAt,
    },
    select: { id: true },
  });
}

// NOTE: fazer-ai/projects#947. The restore entry of a completion: a history row, never a roll. It
// keeps the shape (an occurrence, a completion instant, a valid zone, a sequence that is a whole
// number) and writes the row as the archive holds it, under the rule restored with its task (or none,
// when the completion was made under a rule the task no longer has). The task's dates are not moved
// and nothing is scheduled: the roll that made this row happened at the source.
export interface RestoredCompletion {
  recurrenceId: bigint | null;
  occurrenceDueAt: Date;
  precedingDueAt: Date | null;
  seq: number;
  hadDueAt: boolean;
  timezone: string;
  allDay: boolean;
  completedAt: Date;
  completedById: bigint | null;
  via: "WEB" | "API_KEY" | "MCP" | "TELEGRAM" | "SYSTEM" | "IMPORT";
  nextDueAt: Date | null;
  previousStartAt: Date | null;
  nextStartAt: Date | null;
  note: string | null;
  previousDtstart: string;
  createdAt: Date;
}

export async function restoreCompletion(
  tx: TransactionClient,
  orgId: bigint,
  taskId: bigint,
  completion: RestoredCompletion,
): Promise<{ id: bigint }> {
  if (!Number.isInteger(completion.seq) || completion.seq < 0)
    throw new RestoreRefusedError("completion_seq");
  const timezone = canonicalTimezone(completion.timezone);
  const previousDtstart = parseDtstart(completion.previousDtstart);
  return tx.taskCompletion.create({
    data: {
      orgId,
      taskId,
      recurrenceId: completion.recurrenceId,
      occurrenceDueAt: completion.occurrenceDueAt,
      precedingDueAt: completion.precedingDueAt,
      seq: completion.seq,
      hadDueAt: completion.hadDueAt,
      timezone,
      allDay: completion.allDay,
      completedAt: completion.completedAt,
      completedById: completion.completedById,
      via: completion.via,
      nextDueAt: completion.nextDueAt,
      previousStartAt: completion.previousStartAt,
      nextStartAt: completion.nextStartAt,
      note: completion.note,
      previousDtstart: dateColumn(previousDtstart),
      createdAt: completion.createdAt,
    },
    select: { id: true },
  });
}
