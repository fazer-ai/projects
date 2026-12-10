import type { Prisma, RecurrenceMode } from "@/../generated/prisma/client";
import type { RecurrenceRule } from "@/api/features/tasks/recurrence/engine";
import { allDayInstant } from "@/shared/dates";

// NOTE: The pieces of recurrence the tasks service needs while it builds and filters tasks: what to
// select, how to show it and how to filter by it. No queries here, so `tasks.service.ts` can import
// it at module-evaluation time (its `TASK_SELECT` embeds `RECURRENCE_SELECT`) without a cycle.

export type RecurrenceRuleName =
  | "spec_or_rrule"
  | "no_date"
  | "never_occurs"
  | "mode_conflict"
  | "invalid_dtstart"
  | "timezone_conflict"
  | "no_recurrence";

// NOTE: Why a recurrence request is refused (a 422, except `no_recurrence`, a 404). What is wrong with
// the spec itself is a `RecurrenceSpecError` from the shared parser.
export class RecurrenceRuleError extends Error {
  constructor(readonly rule: RecurrenceRuleName) {
    super(`recurrence rule violated: ${rule}`);
    this.name = "RecurrenceRuleError";
  }
}

export const RECURRENCE_SELECT = {
  id: true,
  rrule: true,
  dtstart: true,
  timezone: true,
  offsetDays: true,
  mode: true,
  shorthand: true,
  lastRolledAt: true,
  rollSeq: true,
  createdAt: true,
} as const satisfies Prisma.TaskRecurrenceSelect;

export type RecurrenceRow = Prisma.TaskRecurrenceGetPayload<{
  select: typeof RECURRENCE_SELECT;
}>;

export interface RecurrenceView {
  rrule: string;
  shorthand: string | null;
  dtstart: string;
  timezone: string;
  offsetDays: number;
  mode: RecurrenceMode;
  lastRolledAt: string | null;
}

export function serializeRecurrence(row: RecurrenceRow): RecurrenceView {
  return {
    rrule: row.rrule,
    shorthand: row.shorthand,
    dtstart: plainDateOf(row.dtstart).toString(),
    timezone: row.timezone,
    offsetDays: row.offsetDays,
    mode: row.mode,
    lastRolledAt: row.lastRolledAt?.toISOString() ?? null,
  };
}

export function ruleOf(row: RecurrenceRow): RecurrenceRule {
  return {
    rrule: row.rrule,
    dtstart: plainDateOf(row.dtstart),
    timeZone: row.timezone,
    offsetDays: row.offsetDays,
    mode: row.mode,
  };
}

// NOTE: A `date` column comes back from Prisma as midnight UTC of that date, and goes in the same
// way; reading it in any other zone would shift it by a day.
export function plainDateOf(value: Date): Temporal.PlainDate {
  return Temporal.PlainDate.from(value.toISOString().slice(0, 10));
}

export function dateColumn(date: Temporal.PlainDate): Date {
  return new Date(`${date.toString()}T00:00:00Z`);
}

export function instantOf(value: Date): Temporal.Instant {
  return Temporal.Instant.fromEpochMilliseconds(value.getTime());
}

export function dateOf(value: Temporal.ZonedDateTime): Date {
  return new Date(value.epochMilliseconds);
}

// NOTE: Where an occurrence the engine computed lands on the task. A timed task keeps the instant
// (the engine already kept its local time in the rule's zone); an all-day one keeps the DATE and is
// stored at noon in the TASK's zone, the convention every whole day follows (docs/data-model.md),
// even when the rule was set in another zone.
export function placeOccurrence(
  occurrence: Temporal.ZonedDateTime,
  task: { allDay: boolean; timezone: string },
): Date {
  return task.allDay
    ? allDayInstant(occurrence.toPlainDate(), task.timezone)
    : dateOf(occurrence);
}

// NOTE: THE predicate for "has a recurrence", for the `recurring` filter of the task search (issue
// #8): `recurringWhere(true)` keeps the tasks with a rule, `recurringWhere(false)` the ones without.
// A removed rule no longer counts, even though its history of completions stays.
export function recurringWhere(recurring: boolean): Prisma.TaskWhereInput {
  return recurring
    ? { recurrence: { isNot: null } }
    : { recurrence: { is: null } };
}
