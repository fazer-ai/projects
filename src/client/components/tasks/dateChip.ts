import {
  isOverdue,
  type RelativeDay,
  relativeDay,
  shortDate,
  taskDate,
  timeLabel,
  todayIn,
} from "@/client/lib/taskDates";
import type { TaskReason } from "@/client/lib/tasks";

// What the date slot of a row says, before it is put in words: which date (due or start), which
// day relative to today, the time for an exact date, and how urgent it looks.

export type ChipTone = "overdue" | "today" | "neutral";

export type DateChip =
  | { kind: "inProgress"; tone: "neutral" }
  | {
      kind: "due" | "start";
      // NOTE: the day is in the past (a due date that passed, a start that already happened).
      past: boolean;
      day: RelativeDay;
      // NOTE: the day as briefly as it can be said, for a crowded row: a weekday becomes its date
      // ("28/set"); today, tomorrow, yesterday and a date already short stay as they are.
      shortDay: RelativeDay;
      time: string | null;
      tone: ChipTone;
    };

export interface ChipTask {
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  timezone: string;
}

export function describeTaskDate(
  task: ChipTask,
  {
    reason,
    timezone,
    locale,
    now = new Date(),
  }: {
    reason?: TaskReason;
    timezone: string;
    locale: string;
    now?: Date;
  },
): DateChip | null {
  if (reason === "status") return { kind: "inProgress", tone: "neutral" };
  const field =
    reason === "start" || (!reason && !task.dueAt && task.startAt)
      ? "start"
      : "due";
  const instant = field === "due" ? task.dueAt : task.startAt;
  if (!instant) return null;
  const today = todayIn(timezone, now);
  const date = taskDate(instant, task, timezone);
  const overdue = field === "due" && isOverdue(task, timezone, now);
  const day = relativeDay(date, today, locale);
  return {
    kind: field,
    past: date < today,
    day,
    shortDay:
      day.kind === "weekday"
        ? { kind: "date", label: shortDate(date, locale, today) }
        : day,
    time: task.allDay ? null : timeLabel(instant, locale, timezone),
    tone: overdue ? "overdue" : date === today ? "today" : "neutral",
  };
}
