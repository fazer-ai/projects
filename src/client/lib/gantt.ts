import {
  addDays,
  calendarDateIn,
  daysBetween,
  taskDate,
  wallTimeIn,
  zonedIso,
} from "@/client/lib/taskDates";
import type { Task, TaskPatch } from "@/client/lib/tasks";

// The Gantt layout of a list (fazer-ai/projects#89), as pure functions of the tasks the list and the
// Kanban of the same screen already hold: which rows the chart has and in what order, which days each
// bar covers on the reader's calendar, which arrows join them, the stretch of days on screen, and
// what a move or a resize by whole days asks the API to write. Which tasks there are is never decided
// here: it is the board's one search.

export const GANTT_SCALES = ["day", "week", "month"] as const;
export type GanttScale = (typeof GANTT_SCALES)[number];

// NOTE: how wide a day is at each scale, in steps of the spacing scale (`--spacing`), so the chart
// follows the density setting like every other size in the app: a day scale shows each day's
// number, a week scale a week's start, a month scale the months.
export const DAY_WIDTH_STEPS: Record<GanttScale, number> = {
  day: 10,
  week: 4,
  month: 2,
};

// NOTE: the days a task covers on the reader's calendar, both ends included. A whole day is read in
// the task's own zone (where it was written as noon), an exact time in the reader's zone, the same
// rule every date chip in the app follows (`taskDate`).
export interface GanttSpan {
  start: string;
  end: string;
  // NOTE: a due date alone: a point in time, drawn as a diamond, moved but never stretched.
  milestone: boolean;
}

export function taskSpan(task: Task, viewerTimeZone: string): GanttSpan | null {
  const start = task.startAt
    ? taskDate(task.startAt, task, viewerTimeZone)
    : null;
  const due = task.dueAt ? taskDate(task.dueAt, task, viewerTimeZone) : null;
  if (start === null && due === null) return null;
  if (start === null) {
    return { start: due as string, end: due as string, milestone: true };
  }
  if (due === null) return { start, end: start, milestone: false };
  return start <= due
    ? { start, end: due, milestone: false }
    : { start: due, end: start, milestone: false };
}

export interface GanttRow {
  task: Task;
  // NOTE: how many parents in the chart sit above it (a subtask of a subtask is 2).
  depth: number;
  // NOTE: null for a parent with no dates of its own that is on the chart only to hold its dated
  // subtasks in place; it is in the unscheduled group too.
  span: GanttSpan | null;
}

export interface GanttLink {
  id: string;
  kind: "BLOCKS" | "PRECEDES";
  from: string;
  to: string;
}

export interface GanttModel {
  rows: GanttRow[];
  // NOTE: every task with neither date, in the list's order: never dropped from the screen.
  unscheduled: Task[];
  links: GanttLink[];
}

// NOTE: a task's parent, from its own side of a `SUBTASK_OF` link (every task the API returns carries
// its links, `linksOfTasks`): the link's other task when the direction is `out`.
function parentOf(task: Task): string | null {
  const link = task.links.find(
    (item) => item.kind === "SUBTASK_OF" && item.direction === "out",
  );
  return link?.task.id ?? null;
}

// NOTE: the rows in the list's order, each subtask right under its parent when the parent is on the
// list too (a parent outside it, filtered away or in another project, leaves the subtask a root). A
// dated task is always a row; a dateless one is a row only when a dated subtask needs it above.
export function buildGantt(
  tasks: readonly Task[],
  viewerTimeZone: string,
): GanttModel {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const spans = new Map(
    tasks.map((task) => [task.id, taskSpan(task, viewerTimeZone)]),
  );
  const children = new Map<string, Task[]>();
  const roots: Task[] = [];
  for (const task of tasks) {
    const parent = parentOf(task);
    if (parent !== null && parent !== task.id && byId.has(parent)) {
      children.set(parent, [...(children.get(parent) ?? []), task]);
    } else {
      roots.push(task);
    }
  }
  // NOTE: the API refuses a SUBTASK_OF cycle, but a list read across two moments could still hold
  // one; a task already placed is never placed again, and a cycle's members come in as roots.
  const placed = new Set<string>();
  const hasDated = new Map<string, boolean>();
  const dated = (task: Task, trail: Set<string>): boolean => {
    const known = hasDated.get(task.id);
    if (known !== undefined) return known;
    if (trail.has(task.id)) return false;
    const next = new Set(trail).add(task.id);
    const result =
      spans.get(task.id) !== null ||
      (children.get(task.id) ?? []).some((child) => dated(child, next));
    hasDated.set(task.id, result);
    return result;
  };
  const rows: GanttRow[] = [];
  const visit = (task: Task, depth: number) => {
    if (placed.has(task.id)) return;
    placed.add(task.id);
    if (dated(task, new Set())) {
      rows.push({ task, depth, span: spans.get(task.id) ?? null });
    }
    for (const child of children.get(task.id) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root, 0);
  for (const task of tasks) visit(task, 0);

  const onChart = new Set(
    rows.filter((row) => row.span !== null).map((row) => row.task.id),
  );
  const links: GanttLink[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const link of row.task.links) {
      if (link.direction !== "out") continue;
      if (link.kind !== "BLOCKS" && link.kind !== "PRECEDES") continue;
      if (seen.has(link.id) || !onChart.has(row.task.id)) continue;
      if (!onChart.has(link.task.id)) continue;
      seen.add(link.id);
      links.push({
        id: link.id,
        kind: link.kind,
        from: row.task.id,
        to: link.task.id,
      });
    }
  }
  return {
    rows,
    unscheduled: tasks.filter((task) => spans.get(task.id) === null),
    links,
  };
}

// NOTE: Monday, as the week starts in pt-BR and in ISO 8601.
function weekStart(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function nextMonth(date: string): string {
  const [y, m] = date.split("-").map(Number) as [number, number];
  return m === 12
    ? `${y + 1}-01-01`
    : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

export interface GanttRange {
  start: string;
  // NOTE: the last day on screen, included.
  end: string;
  days: number;
}

const PADDING_DAYS: Record<GanttScale, number> = { day: 3, week: 7, month: 14 };

// NOTE: how far from today the chart reaches, each way: three years. The API takes any date, and a
// typo in a year (2206 for 2026, or a milestone set on 9999-01-01) would otherwise stretch the chart
// over centuries: millions of header cells, and a width past what a browser can lay out.
export const GANTT_REACH_DAYS = 3 * 365 + 1;

// NOTE: every bar and today, with some room on each side, cut at the scale's own units (whole weeks,
// whole months) so the header never opens on half a unit, and never past `GANTT_REACH_DAYS` from
// today: a bar beyond it is drawn cut at the edge (`drawnSpan`).
export function ganttRange(
  spans: readonly GanttSpan[],
  today: string,
  scale: GanttScale,
): GanttRange {
  const floor = addDays(today, -GANTT_REACH_DAYS);
  const ceiling = addDays(today, GANTT_REACH_DAYS);
  let first = today;
  let last = today;
  for (const span of spans) {
    if (span.start < first) first = span.start < floor ? floor : span.start;
    if (span.end > last) last = span.end > ceiling ? ceiling : span.end;
  }
  let start = addDays(first, -PADDING_DAYS[scale]);
  let end = addDays(last, PADDING_DAYS[scale]);
  if (scale === "week") {
    start = weekStart(start);
    end = addDays(weekStart(end), 6);
  } else if (scale === "month") {
    start = monthStart(start);
    end = addDays(nextMonth(end), -1);
  }
  return { start, end, days: daysBetween(start, end) + 1 };
}

export interface GanttUnit {
  // NOTE: the unit's first day; its label is formatted from it by the caller, in the reader's locale.
  date: string;
  // NOTE: in days from the range's start.
  offset: number;
  days: number;
}

// NOTE: the units that overlap `from` to `to` (both included, and within the range): the header
// builds only the stretch around what the chart shows.
function units(
  range: GanttRange,
  startOf: (date: string) => string,
  next: (date: string) => string,
  from: string,
  to: string,
): GanttUnit[] {
  const result: GanttUnit[] = [];
  const last = to > range.end ? range.end : to;
  let unit = startOf(from < range.start ? range.start : from);
  while (unit <= last) {
    const following = next(unit);
    const from = unit < range.start ? range.start : unit;
    const to =
      addDays(following, -1) > range.end ? range.end : addDays(following, -1);
    result.push({
      date: unit,
      offset: daysBetween(range.start, from),
      days: daysBetween(from, to) + 1,
    });
    unit = following;
  }
  return result;
}

// NOTE: the header's two rows: months over days at the day scale, months over weeks at the week
// scale, years over months at the month scale. `window` (days, both included) limits them to the
// units that overlap it; without one they cover the whole range.
export function ganttHeader(
  range: GanttRange,
  scale: GanttScale,
  window?: { from: string; to: string },
): { top: GanttUnit[]; bottom: GanttUnit[] } {
  const from = window?.from ?? range.start;
  const to = window?.to ?? range.end;
  const months = units(range, monthStart, nextMonth, from, to);
  if (scale === "month") {
    const years = units(
      range,
      (date) => `${date.slice(0, 4)}-01-01`,
      (date) => `${Number(date.slice(0, 4)) + 1}-01-01`,
      from,
      to,
    );
    return { top: years, bottom: months };
  }
  if (scale === "week") {
    return {
      top: months,
      bottom: units(range, weekStart, (date) => addDays(date, 7), from, to),
    };
  }
  return {
    top: months,
    bottom: units(
      range,
      (date) => date,
      (date) => addDays(date, 1),
      from,
      to,
    ),
  };
}

// NOTE: #1132. The room the longest name of the header's top row ("nov. de 2026") takes, in the steps
// of `DAY_WIDTH_STEPS`.
const TOP_LABEL_STEPS = 22;

// NOTE: whether a top unit's name can be drawn. One the range cuts to its last days is narrower than
// its name, which would cover the next one's; the range's last unit has none after it to cover.
export function topLabelFits(
  unit: GanttUnit,
  scale: GanttScale,
  range: GanttRange,
): boolean {
  return (
    unit.days * DAY_WIDTH_STEPS[scale] >= TOP_LABEL_STEPS ||
    unit.offset + unit.days >= range.days
  );
}

export interface DrawnSpan extends GanttSpan {
  // NOTE: the task starts before the range (`before`) or ends after it (`after`), so the bar is cut
  // there; a task wholly outside is drawn as its edge day.
  before: boolean;
  after: boolean;
}

// NOTE: what the chart draws of a span: the part inside the range, marked where it was cut.
export function drawnSpan(span: GanttSpan, range: GanttRange): DrawnSpan {
  const clamp = (date: string) =>
    date < range.start ? range.start : date > range.end ? range.end : date;
  return {
    start: clamp(span.start),
    end: clamp(span.end),
    milestone: span.milestone,
    before: span.start < range.start,
    after: span.end > range.end,
  };
}

export type GanttEdit = { kind: "move" | "start" | "end"; days: number };

// NOTE: the edit a press on a bar really makes. A start with no due is a one-day bar with no start
// end of its own to pull apart from its end, so pulling its start moves it. The chart's preview and
// the write both go through here, so what is drawn during a drag is what gets saved.
export function barEdit(task: Task, edit: GanttEdit): GanttEdit {
  return task.dueAt === null && edit.kind === "start"
    ? { kind: "move", days: edit.days }
    : edit;
}

// NOTE: the days a bar covers after an edit. A resize never crosses the other end (a bar is at
// least one day), and a milestone only moves: it has no ends to pull.
export function editSpan(span: GanttSpan, edit: GanttEdit): GanttSpan {
  if (edit.kind === "move" || span.milestone) {
    return {
      ...span,
      start: addDays(span.start, edit.days),
      end: addDays(span.end, edit.days),
    };
  }
  if (edit.kind === "start") {
    const start = addDays(span.start, edit.days);
    return { ...span, start: start > span.end ? span.end : start };
  }
  const end = addDays(span.end, edit.days);
  return { ...span, end: end < span.start ? span.start : end };
}

// NOTE: one date moved by whole days on the calendar it is read on: a whole day as the API's own
// `YYYY-MM-DD` (the server stores it at noon in the task's zone), an exact time as the same wall
// clock hour on the new day in the reader's zone. Neither can slip a day across a zone boundary,
// since neither goes through a UTC midnight.
function shiftDate(
  task: Task,
  value: string,
  days: number,
  viewerTimeZone: string,
): string {
  if (task.allDay) return addDays(calendarDateIn(value, task.timezone), days);
  const date = addDays(calendarDateIn(value, viewerTimeZone), days);
  const moved = zonedIso(
    date,
    wallTimeIn(value, viewerTimeZone),
    viewerTimeZone,
  );
  // NOTE: `zonedIso` carries hours and minutes; the seconds and milliseconds are the same in every
  // zone (offsets are whole minutes), so they are put back as they were (Codex r6).
  const within = ((new Date(value).getTime() % 60_000) + 60_000) % 60_000;
  if (within === 0) return moved;
  const seconds = String(Math.floor(within / 1000)).padStart(2, "0");
  const millis = within % 1000;
  return moved.replace(
    /(T\d{2}:\d{2}):00/,
    `$1:${seconds}${millis ? `.${String(millis).padStart(3, "0")}` : ""}`,
  );
}

// NOTE: a date as the API answers it after a PATCH, for the bar drawn ahead of the answer: a whole
// day at noon in the task's zone, an exact time as the instant sent.
function answered(task: Task, value: string): string {
  return task.allDay ? zonedIso(value, "12:00", task.timezone) : value;
}

export interface GanttChange {
  patch: TaskPatch;
  // NOTE: the task as the API will answer it, for the optimistic chart.
  preview: Task;
}

// NOTE: what an edit asks of the API: a PATCH of the dates alone (never the recurrence: moving the
// current occurrence of a recurring task leaves the series where it is, docs/recurrence.md), or null
// when nothing would change. The ends of the bar are whichever of the two dates sits there, so a task
// saved with its start after its due still resizes the end the reader pulled.
export function ganttChange(
  task: Task,
  edit: GanttEdit,
  viewerTimeZone: string,
): GanttChange | null {
  const span = taskSpan(task, viewerTimeZone);
  if (!span) return null;
  edit = barEdit(task, edit);
  const next = editSpan(span, edit);
  const patch: TaskPatch = {};
  const preview: Task = { ...task };
  const set = (field: "startAt" | "dueAt", days: number) => {
    const value = task[field];
    if (value === null || days === 0) return;
    const shifted = shiftDate(task, value, days, viewerTimeZone);
    patch[field] = shifted;
    preview[field] = answered(task, shifted);
  };
  const startDays = daysBetween(span.start, next.start);
  const endDays = daysBetween(span.end, next.end);
  if (task.startAt === null || task.dueAt === null) {
    const only = task.startAt === null ? "dueAt" : "startAt";
    if (only === "startAt" && edit.kind === "end" && endDays !== 0) {
      // NOTE: a start with no due is a one-day bar; pulling its end gives it a due date, of the same
      // kind as the start so both stay whole days or both exact times.
      const value = task.startAt as string;
      const due = shiftDate(task, value, endDays, viewerTimeZone);
      patch.dueAt = due;
      preview.dueAt = answered(task, due);
    } else {
      set(only, edit.kind === "end" ? endDays : startDays);
    }
  } else {
    const startIsFirst =
      taskDate(task.startAt, task, viewerTimeZone) <=
      taskDate(task.dueAt, task, viewerTimeZone);
    set(startIsFirst ? "startAt" : "dueAt", startDays);
    set(startIsFirst ? "dueAt" : "startAt", endDays);
  }
  return Object.keys(patch).length === 0 ? null : { patch, preview };
}
