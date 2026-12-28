// Reading and writing a task's dates on the client, with Intl alone (no Temporal: not every
// browser ships it yet). Which tasks fall in which view is the API's call; this only answers "what
// day is this instant for this person" and "which instant is this wall time in that zone".
//
// A whole-day date is stored as 12:00 in the TASK's zone (docs/data-model.md), so its calendar
// date is read in that zone; an exact time is shown in the VIEWER's zone, like any instant.

import { dayIn, taskDay } from "@/shared/task-day";

// NOTE: building an `Intl.DateTimeFormat` costs far more than formatting with one, and a list
// renders several dates per row (#102: a large share of a 600-task board's first render), so each
// locale and set of options gets one, kept for the page's life.
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatter(
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale}|${JSON.stringify(options)}`;
  let found = FORMATTERS.get(key);
  if (!found) {
    found = new Intl.DateTimeFormat(locale, options);
    FORMATTERS.set(key, found);
  }
  return found;
}

export function calendarDateIn(
  instant: string | Date,
  timeZone: string,
): string {
  return dayIn(instant, timeZone);
}

export function todayIn(timeZone: string, now: Date = new Date()): string {
  return calendarDateIn(now, timeZone);
}

function dateToUtcMs(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

export function addDays(date: string, days: number): string {
  return new Date(dateToUtcMs(date) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((dateToUtcMs(to) - dateToUtcMs(from)) / 86_400_000);
}

// "HH:mm" of an instant on the wall clock of `timeZone`.
export function wallTimeIn(instant: string | Date, timeZone: string): string {
  const parts = formatter("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const hour = parts.find((p) => p.type === "hour")?.value ?? "00";
  const minute = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${hour}:${minute}`;
}

// Offset of `timeZone` at the instant `utcMs`, in minutes east of UTC.
function offsetMinutes(timeZone: string, utcMs: number): number {
  const name =
    formatter("en-US", {
      timeZone,
      timeZoneName: "longOffset",
    })
      .formatToParts(new Date(utcMs))
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT";
  const match = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  if (!match) return 0;
  const sign = match[1] === "-" ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

// The ISO instant (with the zone's offset) of a wall-clock `date` + `time` in `timeZone`.
// NOTE: `offsetPrev`/`offsetNext` are read a full DAY before and after, never AT `wallMs` itself:
// a daylight-saving transition never repeats within 24h, so both are unambiguous regardless of
// which side of midnight, or which side of the equator's sign convention, the zone's offset sits on.
// Round 3 review fixed a version that read the offset AT the naive `wallMs` first and only checked
// its "other side" second, which happened to put the earlier offset first for a zone WEST of UTC
// (its transition instant, in UTC, falls late in the local day) but the LATER one first for a zone
// EAST of UTC (its transition falls early in the UTC day) — silently reversing which candidate was
// tried first and, for a wall time inside the gap, landing an hour BEFORE it instead of after.
// `offsetPrev`/`offsetNext` name actual chronology, not lookup order, so the fix below cannot repeat
// that mistake by construction. `candidateStd`/`candidateDst` are then checked for self-consistency
// (an instant is real exactly when re-reading the offset AT IT gives back the offset used to build
// it); a wall time inside a spring-forward gap is self-consistent under NEITHER, and falls through to
// `candidateStd`, which is exactly the instant the zone reaches once it completes the jump forward.
export function zonedIso(date: string, time: string, timeZone: string): string {
  const [hh, mm] = time.split(":").map(Number);
  const wallMs = dateToUtcMs(date) + ((hh ?? 0) * 60 + (mm ?? 0)) * 60_000;
  const DAY_MS = 86_400_000;
  const offsetPrev = offsetMinutes(timeZone, wallMs - DAY_MS);
  const offsetNext = offsetMinutes(timeZone, wallMs + DAY_MS);
  const candidateStd = wallMs - offsetPrev * 60_000;
  const candidateDst = wallMs - offsetNext * 60_000;
  // NOTE: only the "only the DST side checks out" case picks `candidateDst`; everything else
  // (no transition nearby, the STD side checks out, an ambiguous fall-back overlap where both do,
  // or a spring-forward gap where neither does) uses `candidateStd`, which is correct in each of
  // those cases for its own reason (see the block comment above for the gap).
  const utcMs =
    offsetPrev !== offsetNext &&
    offsetMinutes(timeZone, candidateDst) === offsetNext &&
    offsetMinutes(timeZone, candidateStd) !== offsetPrev
      ? candidateDst
      : candidateStd;
  return isoIn(new Date(utcMs), timeZone);
}

// An instant, to the minute, written on the wall clock of `timeZone` with its offset.
export function isoIn(instant: Date, timeZone: string): string {
  const offset = offsetMinutes(timeZone, instant.getTime());
  return `${calendarDateIn(instant, timeZone)}T${wallTimeIn(instant, timeZone)}:00${formatOffset(offset)}`;
}

export interface TaskDateInput {
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  timezone: string;
}

// The calendar date a task date means, for this viewer (`taskDay`, fazer-ai/projects#231).
export function taskDate(
  instant: string,
  task: Pick<TaskDateInput, "allDay" | "timezone">,
  viewerTimeZone: string,
): string {
  return taskDay(instant, task, viewerTimeZone);
}

// NOTE: overdue is by whole days, as the views' overdue group and bucket read it (`dueAt lt today`):
// a task due today at 09:00 is still today's at 10:00, so its chip is not red while the row sits
// under "Hoje"; it turns red from tomorrow on (fazer-ai/projects#221). The row's time shows the
// hour that passed.
export function isOverdue(
  task: TaskDateInput,
  viewerTimeZone: string,
  now: Date = new Date(),
): boolean {
  if (!task.dueAt) return false;
  return (
    taskDate(task.dueAt, task, viewerTimeZone) < todayIn(viewerTimeZone, now)
  );
}

// NOTE: "Adiar para amanhã" moves the date that put the task where it is: the due date, else the
// start. A whole day goes as the API's own word, resolved in the caller's zone by the server; an
// exact time keeps the hour the viewer sees on it (rows and the date field show exact times in the
// viewer's zone), on the viewer's tomorrow. A dateless task gets tomorrow as its due date.
//
// `reason` (the row's OWN reason for being on screen, e.g. Today's `todayReason`) wins over the
// presence-based guess below: a task starting today but due next week appears in Today by its
// START, and postponing it must move that start, not bring the unrelated due date forward a week
// (round 8 review). The guess stays as the fallback for callers with no reason to pass (an
// overdue row, or a caller outside any view).
export function postponeToTomorrow(
  task: TaskDateInput,
  viewerTimeZone: string,
  now: Date = new Date(),
  reason?: "due" | "start" | "status",
): { dueAt: string } | { startAt: string } {
  const field =
    reason === "start" && task.startAt
      ? "startAt"
      : reason === "due" && task.dueAt
        ? "dueAt"
        : task.dueAt || !task.startAt
          ? "dueAt"
          : "startAt";
  const current = field === "dueAt" ? task.dueAt : task.startAt;
  if (!current || task.allDay) {
    return field === "dueAt" ? { dueAt: "tomorrow" } : { startAt: "tomorrow" };
  }
  const tomorrow = addDays(todayIn(viewerTimeZone, now), 1);
  const value = zonedIso(
    tomorrow,
    wallTimeIn(current, viewerTimeZone),
    viewerTimeZone,
  );
  return field === "dueAt" ? { dueAt: value } : { startAt: value };
}

// "12/set" in Portuguese, "Sep 12" in English: the day and the short month, with the year when it
// is not this year's.
// NOTE: Intl writes "12 de set." for pt-BR, which is long for a chip; the slash form is how the
// dates are written in this app's own copy.
export function shortDate(date: string, locale: string, today: string): string {
  const withYear = date.slice(0, 4) !== today.slice(0, 4);
  const parts = formatter(locale, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    ...(withYear ? { year: "numeric" } : {}),
  }).formatToParts(new Date(dateToUtcMs(date)));
  if (locale.toLowerCase().startsWith("pt")) {
    const part = (type: string) =>
      parts.find((p) => p.type === type)?.value.replace(/\.$/, "") ?? "";
    const dayMonth = `${part("day")}/${part("month")}`;
    return withYear ? `${dayMonth}/${part("year")}` : dayMonth;
  }
  return parts.map((p) => p.value).join("");
}

// "01/10" in pt-BR, "10/01" in en: the numeric day and month, in the locale's order.
export function numericDayMonth(date: string, locale: string): string {
  return formatter(locale, {
    timeZone: "UTC",
    day: "2-digit",
    month: "2-digit",
  }).format(new Date(dateToUtcMs(date)));
}

export function weekdayName(date: string, locale: string): string {
  return formatter(locale, {
    timeZone: "UTC",
    weekday: "long",
  }).format(new Date(dateToUtcMs(date)));
}

export function timeLabel(
  instant: string,
  locale: string,
  timeZone: string,
): string {
  return formatter(locale, {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}

export type RelativeDay =
  | { kind: "today" | "tomorrow" | "yesterday" }
  | { kind: "weekday"; label: string }
  | { kind: "date"; label: string };

// How far `date` is from `today`, as a person would say it: today, tomorrow, yesterday, a weekday
// within the coming week, or a short date.
export function relativeDay(
  date: string,
  today: string,
  locale: string,
): RelativeDay {
  const diff = daysBetween(today, date);
  if (diff === 0) return { kind: "today" };
  if (diff === 1) return { kind: "tomorrow" };
  if (diff === -1) return { kind: "yesterday" };
  if (diff > 1 && diff < 7) {
    return { kind: "weekday", label: weekdayName(date, locale) };
  }
  return { kind: "date", label: shortDate(date, locale, today) };
}

// Milliseconds until the next local midnight in `timeZone`, for the refresh at the turn of the day.
export function msUntilNextMidnight(
  timeZone: string,
  now: Date = new Date(),
): number {
  const tomorrow = addDays(todayIn(timeZone, now), 1);
  const midnight = new Date(zonedIso(tomorrow, "00:00", timeZone)).getTime();
  return Math.max(1000, midnight - now.getTime());
}

// "quarta-feira, 23 de setembro" / "Wednesday, September 23": the day a page is about.
export function longDate(date: string, locale: string): string {
  return formatter(locale, {
    timeZone: "UTC",
    weekday: "long",
    day: "numeric",
    month: "long",
  }).format(new Date(dateToUtcMs(date)));
}

// "23/set 17:52": an instant on the viewer's wall clock, short, for histories and comments.
export function shortDateTime(
  instant: string,
  locale: string,
  timeZone: string,
  now: Date = new Date(),
): string {
  const date = calendarDateIn(instant, timeZone);
  return `${shortDate(date, locale, todayIn(timeZone, now))} ${timeLabel(instant, locale, timeZone)}`;
}

// NOTE: Round 40 review, team decision (see decisions[]): the client's own copy of the server's
// `occurrenceIdentity` (recurrence.roll.ts) -- which occurrence a task is ON, its dueAt, or its
// startAt when the recurrence has no due date. Every caller that sends the server an `occurrence`
// (`useTaskActions.complete`, `TaskPanelBody.changeStatus`) computes it through this SAME function,
// so the two notions of "which occurrence" can never drift apart between client and server.
export function occurrenceIdentity(task: {
  dueAt: string | null;
  startAt: string | null;
}): string | null {
  return task.dueAt ?? task.startAt;
}
