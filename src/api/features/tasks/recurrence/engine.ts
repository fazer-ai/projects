import { RRuleTemporal } from "rrule-temporal";
import {
  type RecurrenceMode,
  RecurrenceSpecError,
} from "@/shared/recurrence/shorthand";

// NOTE: The recurrence engine, pure: no Prisma, no Elysia, no config. `complete` calls it inside its
// transaction and the preview routes call it with no task at all. Its cases are pinned one by one in
// tests/api/features/tasks/recurrence/engine.test.ts. Invariants in docs/recurrence.md.

export interface RecurrenceRule {
  rrule: string;
  dtstart: Temporal.PlainDate;
  timeZone: string;
  offsetDays: number;
  mode: RecurrenceMode;
}

export type Moment = Temporal.Instant | Temporal.ZonedDateTime;

export interface CompletedOccurrence {
  dueAt: Moment | null;
  startAt: Moment | null;
  allDay: boolean;
  // NOTE: The task's own zone (`placeOccurrence`'s convention: an all-day date is noon here, not in
  // the rule's zone). Reading the current occurrence's calendar day through the rule's zone instead
  // can land on a different day when the two straddle a boundary, which placement then turns back
  // into the SAME instant it started from instead of the next one (docs/recurrence.md). Ignored for
  // a timed task, which keeps its own local time in the rule's zone regardless of this field.
  timezone: string;
  now: Moment;
}

export interface RolledOccurrence {
  dueAt: Temporal.ZonedDateTime | null;
  startAt: Temporal.ZonedDateTime | null;
  // NOTE: Unchanged in CALENDAR; the local date of the completion in FROM_COMPLETION, which the
  // caller persists so the next roll counts from it.
  dtstart: Temporal.PlainDate;
}

export const ANCHOR_TIME = new Temporal.PlainTime(12);
export const DEFAULT_PREVIEW_COUNT = 5;

const END_OF_DAY = new Temporal.PlainTime(23, 59, 59, 999, 999, 999);

// NOTE: The rule runs on the wall clock, naive local datetimes as in dateutil:
// occurrences sit at 12:00 local, the offset is whole calendar days and "after" is a local time.
// Placing those wall-clock values in UTC, which has no daylight-saving transitions, keeps every
// one of them existing and unshifted; the rule's real zone is applied only on the way out.
const WALL_CLOCK_ZONE = "UTC";

export function anchorFor(
  date: Temporal.PlainDate,
  timeZone: string,
): Temporal.ZonedDateTime {
  return date.toZonedDateTime({ timeZone, plainTime: ANCHOR_TIME });
}

// NOTE: The first occurrence strictly after `after`, offset included, at 12:00 in the rule's zone.
export function nextOccurrence(
  rule: RecurrenceRule,
  after: Moment,
): Temporal.ZonedDateTime | null {
  const date = nextDate(
    compile(rule),
    rule.offsetDays,
    wallClock(after, rule.timeZone),
    false,
  );
  return date && anchorFor(date, rule.timeZone);
}

// NOTE: Up to `count` occurrences at or after `from`, fewer when the series ends first.
export function previewOccurrences(
  rule: RecurrenceRule,
  from: Moment,
  count = DEFAULT_PREVIEW_COUNT,
  // NOTE: A date this task already completed, told apart by the caller (it holds the history, not
  // this pure engine): skipped without counting toward `count`, mirroring `upcomingOccurrences`
  // below and the roll's own skip in `completeOccurrence` (recurrence.roll.ts).
  isUsed?: (date: Temporal.ZonedDateTime) => boolean,
): Temporal.ZonedDateTime[] {
  const series = compile(rule);
  const dates: Temporal.ZonedDateTime[] = [];
  let cursor = wallClock(from, rule.timeZone);
  let inclusive = true;
  while (dates.length < count) {
    const date = nextDate(series, rule.offsetDays, cursor, inclusive);
    if (!date) break;
    cursor = date.toPlainDateTime(ANCHOR_TIME);
    inclusive = false;
    const anchored = anchorFor(date, rule.timeZone);
    if (isUsed?.(anchored)) continue;
    dates.push(anchored);
  }
  return dates;
}

// NOTE: The reference is the later of the end of the due day and the end of today, on the task's
// calendar (below), and the next date is strictly after it. That is what keeps "done at 05:00 a task due at
// 04:00" off today's noon and "overdue for two months" off a date already in the past. In CALENDAR
// the series comes from the stored dtstart and never from the current dueAt, so moving this
// occurrence's date never moves the next one. The time of day is the anchor noon for an all-day
// task and the task's own local time otherwise; startAt moves by the same wall-clock span as dueAt.
// `null` means the series has no next date (COUNT or UNTIL ran out).
export function rescheduleOnComplete(
  rule: RecurrenceRule,
  task: CompletedOccurrence,
): RolledOccurrence | null {
  const current = task.dueAt ?? task.startAt;
  if (!current) {
    throw new RangeError("a recurring task needs a dueAt or a startAt");
  }
  // NOTE: One calendar for every date of the roll (fazer-ai/projects#46): an all-day task's own zone,
  // where its dates are placed at noon (`placeOccurrence`), and the rule's zone for a timed task,
  // which keeps its own time of day. The due day, today, FROM_COMPLETION's anchor (the day it was
  // completed on) and the placement are all read on it, and the rule's dates are days of that same
  // calendar, so a weekday rule stays on that weekday and "3 days after the completion" is three days
  // after the day the person completed it. Reading the anchor on the rule's zone instead, and placing
  // its day number on the task's, landed a day early or late whenever the two zones disagreed on the
  // date (measured: a `daily!` rule in Pacific/Kiritimati on an all-day UTC task completed on time
  // skipped a day, in 91 of 121 hourly completion times); being one calendar, the next date is past
  // the later of the due day and today by construction.
  const dateZone = task.allDay ? task.timezone : rule.timeZone;
  const currentLocal = wallClock(current, dateZone);
  const currentDay = currentLocal.toPlainDate();
  const today = wallClock(task.now, dateZone).toPlainDate();
  const dtstart = rule.mode === "FROM_COMPLETION" ? today : rule.dtstart;
  const reference =
    Temporal.PlainDate.compare(currentDay, today) > 0 ? currentDay : today;

  const date = nextDate(
    compile({ ...rule, dtstart }),
    rule.offsetDays,
    reference.toPlainDateTime(END_OF_DAY),
    false,
  );
  if (!date) return null;

  const span = currentLocal.until(
    date.toPlainDateTime(
      task.allDay ? ANCHOR_TIME : currentLocal.toPlainTime(),
    ),
  );
  const move = (moment: Moment | null) =>
    moment && wallClock(moment, dateZone).add(span).toZonedDateTime(dateZone);
  return { dueAt: move(task.dueAt), startAt: move(task.startAt), dtstart };
}

// NOTE: The single core both the real roll (`completeOccurrence`, recurrence.roll.ts) and every
// preview path (`upcomingOccurrences` below) call to find "the next occurrence, skipping whatever
// this task already completed": one function, one skip rule, so the two can no longer drift apart
// the way they did across rounds 13-15 (the roll's own skip loop and the preview's own copy of it
// disagreed on whether `now` advances across a skipped date). `now` never moves within this
// function: a date `isUsed` rejects was never completed just now by this call, it is a real
// completion from the task's actual history at some real, unknown-to-this-function instant, and
// advancing `now` to it invents a completion event that did not happen, re-anchoring
// FROM_COMPLETION from it (measured: `every:3d!`, one interval already completed, answered two days
// early). The caller decides what happens to `now` between accepted occurrences, if it is finding
// more than one (`upcomingOccurrences`'s own outer loop, below).
export function nextUnusedOccurrence(
  rule: RecurrenceRule,
  task: CompletedOccurrence,
  isUsed?: (date: Temporal.ZonedDateTime) => boolean,
): RolledOccurrence | null {
  // NOTE: The first candidate is computed exactly like a plain (non-skipping) roll, past the later
  // of the due day and today: a forward search never revisits a day it already passed, so every
  // LATER candidate this function finds is past it too. Also the fast path for the overwhelmingly common case (nothing to skip): zero
  // extra work, byte-identical to `rescheduleOnComplete` itself.
  const first = rescheduleOnComplete(rule, task);
  const firstDate = first?.dueAt ?? first?.startAt;
  if (!first || !firstDate) return null;
  if (!isUsed?.(firstDate)) return first;

  const dateZone = task.allDay ? task.timezone : rule.timeZone;
  const anchor = task.dueAt ?? task.startAt;
  if (!anchor) return null; // unreachable: `first` above already required one to exist
  const anchorDay = wallClock(anchor, dateZone).toPlainDate();

  // NOTE: From here on, the search continues on a NOON probe rather than the task's own real
  // dueAt/startAt. Noon is the engine's own established dodge for DST gaps (see the module NOTE on
  // `ANCHOR_TIME`), and it is safe here for two reasons: (1) only the DAY a candidate lands on
  // matters for `nextDate`'s own search, never the exact time, and (2) every candidate found from
  // here on is already past the due day and today the FIRST call above cleared (a forward search
  // only moves later), whichever time of day drives it. What must NOT happen is feeding a
  // SKIPPED candidate's own placement back as the next search's `current`: a candidate landing in a
  // spring-forward gap gets its wall time disambiguated FORWARD by Temporal (the gap's length), and
  // reusing that shifted time compounds it onto every later candidate instead of self-correcting
  // (measured: a 02:30 New York daily task skipping one already-completed date across the
  // spring-forward transition landed on 03:30 forever after, not just for that one candidate). The
  // ACCEPTED candidate's real placement is reconstructed fresh from the task's own pristine
  // dueAt/startAt on every iteration below, never from the probe or from a prior iteration's own
  // result, so nothing here ever compounds; disambiguation can happen at most once, for the single
  // day this function actually returns, exactly like a plain roll landing on a gap already would.
  let probe = anchorFor(wallClock(firstDate, dateZone).toPlainDate(), dateZone);
  for (;;) {
    const probed = rescheduleOnComplete(rule, {
      dueAt: task.dueAt ? probe : null,
      startAt: task.dueAt ? null : probe,
      allDay: task.allDay,
      timezone: task.timezone,
      now: task.now,
    });
    const probedDate = probed?.dueAt ?? probed?.startAt;
    if (!probed || !probedDate) return null;
    const candidateDay = wallClock(probedDate, dateZone).toPlainDate();
    const daysAdvanced = anchorDay.until(candidateDay, {
      largestUnit: "days",
    }).days;
    const shift = (moment: Moment | null) => {
      if (!moment) return null;
      const local = wallClock(moment, dateZone);
      return local.toPlainDate().add({ days: daysAdvanced }).toZonedDateTime({
        timeZone: dateZone,
        plainTime: local.toPlainTime(),
      });
    };
    const dueAt = shift(task.dueAt);
    const startAt = shift(task.startAt);
    const date = dueAt ?? startAt;
    if (!date) return null;
    if (isUsed?.(date)) {
      probe = probedDate;
      continue;
    }
    return { dueAt, startAt, dtstart: probed.dtstart };
  }
}

// NOTE: The dates a task will take on its next `count` rolls if each occurrence is completed on its
// own date: the first roll happens `now` (so an overdue task starts from the future, like the real
// roll), every later one on the date the previous roll gave. In FROM_COMPLETION that is also what
// re-anchors each step. This is the preview a task shows, rather than the bare series, because
// it is what the task will actually do. Each step is `nextUnusedOccurrence` above, so a date this
// task already completed is skipped exactly as the real roll would skip it.
export function upcomingOccurrences(
  rule: RecurrenceRule,
  task: CompletedOccurrence,
  count = DEFAULT_PREVIEW_COUNT,
  // NOTE: Same history-skip as `previewOccurrences`'s own `isUsed`: the real roll
  // (`completeOccurrence`, recurrence.roll.ts) never lands back on a date this task already
  // completed, so a preview that reports one is wrong about what the next completion will actually
  // do. The caller checks the PLACED occurrence (its own task zone), not this raw rule-space date,
  // which is why this stays a predicate rather than a bare `Set`.
  isUsed?: (date: Temporal.ZonedDateTime) => boolean,
): Temporal.ZonedDateTime[] {
  const dates: Temporal.ZonedDateTime[] = [];
  let state = task;
  while (dates.length < count) {
    const rolled = nextUnusedOccurrence(rule, state, isUsed);
    const date = rolled?.dueAt ?? rolled?.startAt;
    if (!rolled || !date) break;
    // NOTE: `now` advances to `date` only HERE, between two ACCEPTED occurrences: simulating "this
    // one completed on its own date" is exactly what re-anchors the NEXT preview step, and is a
    // different thing from `nextUnusedOccurrence`'s own internal skip, which never touches `now`
    // (see its own NOTE).
    state = {
      ...state,
      dueAt: rolled.dueAt,
      startAt: rolled.startAt,
      now: date,
    };
    dates.push(date);
  }
  return dates;
}

// NOTE: A timestamp `UNTIL` (`...Z`) is an absolute RFC 5545 bound, real UTC. `dtstart` below sits in
// synthetic UTC standing in for the rule's own wall clock, so a literal `Z` value compared against it
// is answering a different question than the one it was written for: `UNTIL=20260102T140000Z`
// anchored in São Paulo would keep an occurrence at local noon on the 2nd (15:00 real UTC, already
// past the real cutoff) because 12:00 synthetic is before 14:00 synthetic. Translating the bound into
// the rule's wall clock first keeps the comparison in the same space as every occurrence it is
// measured against. A date-only `UNTIL` has no time or zone to translate and is left alone.
function translateUntil(rrule: string, timeZone: string): string {
  return rrule.replace(/UNTIL=(\d{8})T(\d{6})Z/, (_match, ymd, hms) => {
    const instant = Temporal.Instant.from(
      `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T${hms.slice(0, 2)}:${hms.slice(2, 4)}:${hms.slice(4, 6)}Z`,
    );
    const wall = instant.toZonedDateTimeISO(timeZone).toPlainDateTime();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `UNTIL=${wall.year}${pad(wall.month)}${pad(wall.day)}T${pad(wall.hour)}${pad(wall.minute)}${pad(wall.second)}Z`;
  });
}

// NOTE: rrule-temporal's own default (10,000) is an iteration cap on ITS internal search, not a
// verdict on the rule: a `COUNT` this grammar accepts can run up to 999,999 (shorthand.ts), and its
// fast path for a plain count-bounded rule counts every occurrence up to whichever one answers the
// query, one at a time, regardless of how cheap each step is (measured: FREQ=DAILY;COUNT=20000
// anchored in 1999 already needs about 10,100 steps to answer "after today"). Comfortably above the
// grammar's own ceiling, so within it this can only be hit by a rule this engine already accepts.
const MAX_ITERATIONS = 1_000_000;

function compile(rule: RecurrenceRule): RRuleTemporal<Temporal.ZonedDateTime> {
  try {
    return new RRuleTemporal({
      rruleString: translateUntil(rule.rrule, rule.timeZone),
      dtstart: rule.dtstart
        .toPlainDateTime(ANCHOR_TIME)
        .toZonedDateTime(WALL_CLOCK_ZONE),
      temporal: Temporal,
      maxIterations: MAX_ITERATIONS,
    });
  } catch (error) {
    throw new RecurrenceSpecError(
      "rrule",
      `invalid RRULE: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// NOTE: Transcription of `_next_actual`: the real date D = B + offset is monotonic in the rule's
// date B, so D > ref exactly when B > ref - offset. The offset is applied in the rule's space.
function nextDate(
  series: RRuleTemporal<Temporal.ZonedDateTime>,
  offsetDays: number,
  after: Temporal.PlainDateTime,
  inclusive: boolean,
): Temporal.PlainDate | null {
  let base: Temporal.ZonedDateTime | null;
  try {
    base = series.next(
      after.subtract({ days: offsetDays }).toZonedDateTime(WALL_CLOCK_ZONE),
      inclusive,
    );
  } catch (error) {
    // NOTE: A YEARLY rule that never occurs (BYMONTH=2;BYMONTHDAY=30) resolves to "no date" well
    // under MAX_ITERATIONS (measured: rrule-temporal gives up on its own, through a different,
    // non-throwing path, long before the cap). The SAME impossible constraint on a DAILY frequency
    // does not (measured: FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30 reaches the cap instead), because that
    // faster frequency's search checks far more candidates before giving up on its own. Silently
    // answering "no date" here previously meant a PUT rejecting a valid rule, or a completion closing
    // a task with occurrences still left; but treating every cap hit as a bug (an uncaught throw) is
    // just as wrong the other way, since this grammar accepts rules that can genuinely reach it. A
    // `RecurrenceSpecError` answers a PUT/preview with the 422 an unsatisfiable rule deserves, and a
    // completion's transaction rolls back instead of leaving a task stuck mid-roll.
    if (
      error instanceof Error &&
      error.message.includes("Maximum iterations")
    ) {
      throw new RecurrenceSpecError(
        "rrule",
        "this rule could not be evaluated within the computational limit; it may never occur",
      );
    }
    return null;
  }
  return base?.toPlainDate().add({ days: offsetDays }) ?? null;
}

function wallClock(moment: Moment, timeZone: string): Temporal.PlainDateTime {
  const zoned =
    moment instanceof Temporal.Instant
      ? moment.toZonedDateTimeISO(timeZone)
      : moment.withTimeZone(timeZone);
  return zoned.toPlainDateTime();
}
