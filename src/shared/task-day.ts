// The one reading of a task's date as a calendar day (fazer-ai/projects#231). A whole day is stored
// as 12:00 in the TASK's zone, so it is the day its author picked for every reader, wherever they
// are; an exact time is an instant, and its day is the reader's. The chip, the client's groups,
// the views' groups and the filters all read a task's day here (the filters through
// `allDayBound`, its inverse), and `tests/shared/task-day-fence.test.ts` fails on a read of a
// task's date in the viewer's zone anywhere else.
//
// Intl alone, no `Temporal`: the client imports this too, and not every browser ships it yet.

const DAY_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

// NOTE: The calendar date an instant falls on in a zone, as `YYYY-MM-DD`, compared as a string
// everywhere: the year is padded to four digits by hand, since Intl writes year 999 as `999`, which
// would sort after `2026`.
export function dayIn(at: string | Date, timeZone: string): string {
  let formatter = DAY_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    DAY_FORMATTERS.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(new Date(at));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
}

export interface TaskDayZone {
  allDay: boolean;
  timezone: string;
}

// NOTE: The calendar day one of a task's dates means to a reader in `viewerTimeZone`.
export function taskDay(
  at: string | Date,
  task: TaskDayZone,
  viewerTimeZone: string,
): string {
  return dayIn(at, task.allDay ? task.timezone : viewerTimeZone);
}
