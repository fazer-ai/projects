// Dates in `Temporal` (native in Bun 1.4): how a task's dates are read on input and written on
// output, and the relative dates of filters and views (`today`, `amanhã+2d`, `endOfMonth`...).
// Pure and isomorphic: no Prisma, no config, so the MCP server and the client can share it, and
// nothing here reads the process clock or zone unless the caller leaves `now` out. `Temporal` is
// only touched inside functions, so importing this module is safe where it is missing.
//
// The convention the whole app rests on: a task's dates are instants (`timestamptz`) plus one
// `allDay` flag, and a WHOLE DAY is stored as 12:00 in the task's own timezone. Noon is the anchor
// because it is the one hour that stays on the same calendar date for every offset a person can
// plausibly be in, so reading a whole-day date back in a neighbouring zone never shows the wrong
// day, and no daylight-saving gap ever lands on it.
//
// There is ONE reading of the words: `hoje`/`amanhã` in a task's `dueAt` and `amanhã` in a filter
// both go through `parseRelativeDate` and name the same calendar day of the caller.

const WHOLE_DAY_ANCHOR = "12:00";

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;
// NOTE: An exact instant must say where it is: `Z` or an explicit offset. A timestamp without one
// is ambiguous (the caller's zone? the task's? the server's?), and guessing is what makes a filter
// round in UTC.
const EXACT_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;

export type RelativeDateBase =
  | "now"
  | "today"
  | "tomorrow"
  | "yesterday"
  | "startOfWeek"
  | "endOfWeek"
  | "startOfMonth"
  | "endOfMonth";

export type RelativeDateUnit = "d" | "w" | "m";

export interface RelativeDate {
  base: RelativeDateBase;
  offset: { amount: number; unit: RelativeDateUnit } | null;
}

// NOTE: The zone and the instant a relative date is read at. The API passes the request's `tz`
// (or the user's) and its own clock, which is what lets a test pin "22:00 in São Paulo" and keeps
// the answer from depending on where the server runs.
export interface RelativeDateContext {
  timeZone: string;
  now: Temporal.Instant;
}

export type DateValueKind = "relative" | "date" | "instant";

export interface ResolvedDateValue {
  kind: DateValueKind;
  date: Date;
  iso: string;
}

export interface ResolvedDate {
  at: Date;
  allDay: boolean;
}

export interface DateContext {
  // NOTE: Whose calendar "today" and "tomorrow" are read on: the caller's. What is "tomorrow" is a
  // question about the person asking.
  callerTimezone: string;
  // NOTE: Where a whole day is anchored at noon: the task's zone, so the convention above holds.
  taskTimezone: string;
  now?: Date;
}

// NOTE: Keys are the lowercased spellings the grammar accepts; the value is the canonical base, so
// the Portuguese aliases resolve through exactly the same code as their English twins. `amanha`
// without the tilde is there because that is how it gets typed on a keyboard without dead keys.
const BASES: Record<string, RelativeDateBase> = {
  now: "now",
  today: "today",
  hoje: "today",
  tomorrow: "tomorrow",
  amanhã: "tomorrow",
  amanha: "tomorrow",
  yesterday: "yesterday",
  ontem: "yesterday",
  startofweek: "startOfWeek",
  endofweek: "endOfWeek",
  startofmonth: "startOfMonth",
  endofmonth: "endOfMonth",
};

// NOTE: Four digits bound the offset (9999 months is about 833 years), which keeps every result
// inside the years PostgreSQL and `Date` can both hold instead of failing deep in a query.
const RELATIVE_RE = /^(\p{L}+)(?:([+-])(\d{1,4})([dwm]))?$/u;

const UNIT_FIELD = { d: "days", w: "weeks", m: "months" } as const;

export function parseRelativeDate(input: string): RelativeDate | null {
  const match = RELATIVE_RE.exec(input.trim().normalize("NFC").toLowerCase());
  if (!match) return null;
  // NOTE: `Object.hasOwn`, not a truthiness check on `BASES[key]`: `\p{L}+` also matches
  // `constructor`, `toString` and every other inherited `Object.prototype` member, and a bracket
  // lookup finds those too. `BASES["constructor"]` came back truthy (the `Object` constructor),
  // which passed as a "valid" base and only failed later, inside `resolveRelativeDate`'s `switch`
  // (no case matches it, so `day` is used before it is ever assigned) as an unhandled 500 instead
  // of the 422 an unknown base should be.
  const key = match[1] ?? "";
  if (!Object.hasOwn(BASES, key)) return null;
  const base = BASES[key];
  if (!base) return null;
  if (match[2] === undefined) return { base, offset: null };
  const amount = Number(match[3]) * (match[2] === "-" ? -1 : 1);
  return { base, offset: { amount, unit: match[4] as RelativeDateUnit } };
}

export function resolveRelativeDate(
  input: string | RelativeDate,
  ctx: RelativeDateContext,
): Temporal.ZonedDateTime | null {
  const expr = typeof input === "string" ? parseRelativeDate(input) : input;
  if (!expr) return null;
  const now = truncateToMillisecond(ctx.now).toZonedDateTimeISO(ctx.timeZone);
  const offset = expr.offset
    ? { [UNIT_FIELD[expr.offset.unit]]: expr.offset.amount }
    : null;
  if (expr.base === "now") return offset ? now.add(offset) : now;

  // NOTE: Every other base is a calendar day, and the offset moves that day in the local calendar
  // before it becomes an instant. The `end*` bases are computed from the day that starts the NEXT
  // period and step back one millisecond at the very end, so `endOfMonth+1m` is the last instant of
  // next month (adding a month to September 30 would stop at October 30).
  const today = now.toPlainDate();
  const monday = today.subtract({ days: today.dayOfWeek - 1 });
  const firstOfMonth = today.with({ day: 1 });
  let day: Temporal.PlainDate;
  let isEnd = false;
  switch (expr.base) {
    case "today":
      day = today;
      break;
    case "tomorrow":
      day = today.add({ days: 1 });
      break;
    case "yesterday":
      day = today.subtract({ days: 1 });
      break;
    case "startOfWeek":
      day = monday;
      break;
    case "endOfWeek":
      day = monday.add({ weeks: 1 });
      isEnd = true;
      break;
    case "startOfMonth":
      day = firstOfMonth;
      break;
    case "endOfMonth":
      day = firstOfMonth.add({ months: 1 });
      isEnd = true;
      break;
  }
  if (offset) day = day.add(offset);
  // NOTE: `toZonedDateTime` with no time is the START of that day, which is not always 00:00: a
  // zone that springs forward at midnight starts that day at 01:00.
  const start = day.toZonedDateTime({ timeZone: ctx.timeZone });
  return isEnd ? start.subtract({ milliseconds: 1 }) : start;
}

// NOTE: Only the four digit years: year 0 and the six-digit extended years parse in `Temporal`
// but not in PostgreSQL, where they would be a 500 instead of a 422.
function parseCalendarDate(input: string): Temporal.PlainDate | null {
  if (!BARE_DATE.test(input)) return null;
  try {
    const day = Temporal.PlainDate.from(input);
    return day.year >= 1 ? day : null;
  } catch {
    return null;
  }
}

export function parseExactInstant(input: string): Temporal.Instant | null {
  if (!EXACT_INSTANT.test(input)) return null;
  try {
    const instant = Temporal.Instant.from(input);
    const year = instant.toZonedDateTimeISO("UTC").year;
    return year >= 1 && year <= 9999 ? instant : null;
  } catch {
    return null;
  }
}

// NOTE: A filter's date operand, validated without a context: a relative date, a calendar date or
// an exact instant. Resolving needs the context and cannot fail on anything this accepted.
export function parseDateValue(
  input: string,
):
  | { kind: "relative"; relative: RelativeDate }
  | { kind: "date"; day: Temporal.PlainDate }
  | { kind: "instant"; instant: Temporal.Instant }
  | null {
  const relative = parseRelativeDate(input);
  if (relative) return { kind: "relative", relative };
  const day = parseCalendarDate(input.trim());
  if (day) return { kind: "date", day };
  const instant = parseExactInstant(input.trim());
  if (instant) return { kind: "instant", instant };
  return null;
}

// NOTE: In a filter a calendar date is where that day STARTS in the caller's zone (`dueAt lt
// 2026-10-01` is "before October"), unlike a task's input, where it is the whole day at noon.
export function resolveDateValue(
  input: string,
  ctx: RelativeDateContext,
): ResolvedDateValue | null {
  const parsed = parseDateValue(input);
  if (!parsed) return null;
  let zdt: Temporal.ZonedDateTime;
  if (parsed.kind === "relative") {
    zdt = resolveRelativeDate(parsed.relative, ctx) as Temporal.ZonedDateTime;
  } else if (parsed.kind === "date") {
    zdt = parsed.day.toZonedDateTime({ timeZone: ctx.timeZone });
  } else {
    zdt = truncateToMillisecond(parsed.instant).toZonedDateTimeISO(
      ctx.timeZone,
    );
  }
  return {
    kind: parsed.kind,
    date: new Date(zdt.epochMilliseconds),
    iso: toIsoWithOffset(zdt),
  };
}

// NOTE: `null` is "this is not a date", which the API answers with a 422. Accepted: an ISO instant
// with an offset (that exact instant, `allDay = false`), a bare `YYYY-MM-DD` (that day, whole) and
// the words `hoje | today | amanhã | tomorrow` (the caller's today or tomorrow, whole). The words
// are read by the filters' parser; the other relative dates are not a task's input (issue #6).
export function resolveDateInput(
  raw: string,
  context: DateContext,
): ResolvedDate | null {
  const value = raw.trim();
  const instant = parseExactInstant(value);
  if (instant) {
    return { at: new Date(instant.epochMilliseconds), allDay: false };
  }
  const day = parseCalendarDate(value);
  if (day)
    return { at: allDayInstant(day, context.taskTimezone), allDay: true };
  const relative = parseRelativeDate(value);
  if (
    !relative ||
    relative.offset ||
    (relative.base !== "today" && relative.base !== "tomorrow")
  ) {
    return null;
  }
  const start = resolveRelativeDate(relative, {
    timeZone: context.callerTimezone,
    now: Temporal.Instant.fromEpochMilliseconds(
      (context.now ?? new Date()).getTime(),
    ),
  }) as Temporal.ZonedDateTime;
  return {
    at: allDayInstant(start.toPlainDate(), context.taskTimezone),
    allDay: true,
  };
}

// NOTE: Noon of that calendar date in the zone, as an instant.
export function allDayInstant(
  date: Temporal.PlainDate | string,
  timezone: string,
): Date {
  const plain = typeof date === "string" ? Temporal.PlainDate.from(date) : date;
  return new Date(
    plain.toZonedDateTime({ timeZone: timezone, plainTime: WHOLE_DAY_ANCHOR })
      .epochMilliseconds,
  );
}

// NOTE: fazer-ai/projects#231. A filter's bound is an instant resolved in the caller's zone, and a
// whole day is the day its author picked, the same day for every caller (`taskDay` in
// `task-day.ts`): as if it were noon of that day in the caller's zone. The bound a whole day stored
// in `taskTimezone` is compared with instead, so that for every day D, noon of D in the caller's
// zone compares with `at` (`lt`, `lte`, `gt`, `gte`, `eq`) exactly as noon of D in the task's zone
// compares with the answer: a bound on a noon moves to that day's noon, any other to the start of
// the first day whose noon is after it. Midnight of a day, which every relative date is, moves to
// midnight of the same day in the task's zone.
export function allDayBound(
  at: Date,
  callerTimezone: string,
  taskTimezone: string,
): Date {
  const day = Temporal.Instant.fromEpochMilliseconds(at.getTime())
    .toZonedDateTimeISO(callerTimezone)
    .toPlainDate();
  const noon = allDayInstant(day, callerTimezone).getTime();
  if (noon === at.getTime()) {
    const same = allDayInstant(day, taskTimezone);
    if (calendarDateIn(same, taskTimezone) === day.toString()) return same;
    // NOTE: a day the task's zone skipped (Pacific/Apia, 30 December 2011) has no noon there, and
    // Temporal moves it to the next day's noon, which is a real task's date. No task is on the
    // skipped day, so the bound goes between its neighbours: the start of the skipped day, which
    // Temporal moves forward to the start of the next day that exists.
    return new Date(
      day.toZonedDateTime({ timeZone: taskTimezone }).epochMilliseconds,
    );
  }
  const next = noon < at.getTime() ? day.add({ days: 1 }) : day;
  return new Date(
    next.toZonedDateTime({ timeZone: taskTimezone }).epochMilliseconds,
  );
}

// NOTE: The calendar date an instant falls on in a zone, as `YYYY-MM-DD`.
export function calendarDateIn(at: Date, timezone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(at.getTime())
    .toZonedDateTimeISO(timezone)
    .toPlainDate()
    .toString();
}

// NOTE: ISO 8601 order (Monday is 1), the lowercase English name so a client can map it to its own
// language. Read from the date as written: `new Date("2026-10-02").getDay()` would read it as UTC
// midnight and answer Thursday west of Greenwich.
export const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export type Weekday = (typeof WEEKDAYS)[number];

export function weekdayOf(date: string): Weekday {
  return WEEKDAYS[Temporal.PlainDate.from(date).dayOfWeek - 1] as Weekday;
}

// NOTE: ISO 8601 with the zone's offset (`2026-10-01T12:00:00-03:00`), never with `Z`: a person
// reading the payload sees the hour the task was written in, and the instant is the same.
export function formatInstant(at: Date, timezone: string): string {
  return toIsoWithOffset(
    Temporal.Instant.fromEpochMilliseconds(at.getTime()).toZonedDateTimeISO(
      timezone,
    ),
  );
}

export function toIsoWithOffset(zdt: Temporal.ZonedDateTime): string {
  return zdt.toString({ timeZoneName: "never" });
}

function truncateToMillisecond(instant: Temporal.Instant): Temporal.Instant {
  return Temporal.Instant.fromEpochMilliseconds(instant.epochMilliseconds);
}
