import { CalendarClock, CalendarDays, Timer } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  type ChipTask,
  describeTaskDate,
} from "@/client/components/tasks/dateChip";
import { useMe } from "@/client/contexts/MeContext";
import type { RelativeDay } from "@/client/lib/taskDates";
import type { TaskReason } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

function capitalize(text: string, locale: string): string {
  return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}

export function useDayWord(): (day: RelativeDay) => string {
  const { t } = useTranslation();
  return (day) => {
    if (day.kind === "today") return t("task.day.today", "today");
    if (day.kind === "tomorrow") return t("task.day.tomorrow", "tomorrow");
    if (day.kind === "yesterday") return t("task.day.yesterday", "yesterday");
    if (day.kind === "weekday" || day.kind === "date") return day.label;
    return "";
  };
}

// The date of a row in words: "Venceu 12/set", "Começa hoje", "Amanhã 14:30", "Em andamento".
// NOTE: `short` (a crowded list row, #81) drops the wording around the day and says the day as
// briefly as it can ("Começa segunda-feira 14:00" becomes "28/set 14:00", "Venceu ontem" becomes
// "Ontem"), the time kept: the icon and the colour still tell a start from a due date and an
// overdue one, and the full wording is still read out.
export function TaskDateChip({
  task,
  reason,
  className,
  short = false,
}: {
  task: ChipTask;
  reason?: TaskReason;
  className?: string;
  short?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const dayWord = useDayWord();
  const locale = i18n.language;
  const chip = describeTaskDate(task, { reason, timezone, locale });
  if (!chip) return null;

  let label: string;
  let shortLabel: string;
  if (chip.kind === "inProgress") {
    label = t("task.date.inProgress", "In progress");
    shortLabel = label;
  } else {
    const day = dayWord(chip.day);
    shortLabel = capitalize(dayWord(chip.shortDay), locale);
    if (chip.time) shortLabel = `${shortLabel} ${chip.time}`;
    if (chip.kind === "start") {
      label = chip.past
        ? t("task.date.started", "Started {{day}}", { day })
        : t("task.date.starts", "Starts {{day}}", { day });
    } else if (chip.past) {
      label = t("task.date.overdue", "Due {{day}}", { day });
    } else {
      label = capitalize(day, locale);
    }
    if (chip.time) label = `${label} ${chip.time}`;
  }
  const Icon =
    chip.kind === "inProgress"
      ? Timer
      : chip.kind === "start"
        ? CalendarClock
        : CalendarDays;

  // NOTE: the colour is on the icon; the words stay in a text token. `success` does not reach 4.5:1
  // as text in the light theme (tests/client/theme-contrast.test.ts), and red is the one tone that
  // has to read as text, for an overdue date.
  return (
    <span
      data-tone={chip.tone}
      data-short={(short && shortLabel !== label) || undefined}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-xs whitespace-nowrap",
        {
          "text-error": chip.tone === "overdue",
          "text-text-primary": chip.tone === "today",
          "text-text-secondary": chip.tone === "neutral",
        },
        className,
      )}
    >
      <Icon
        className={cn("h-3.5 w-3.5", { "text-success": chip.tone === "today" })}
        aria-hidden="true"
      />
      {short && shortLabel !== label ? (
        <>
          <span aria-hidden="true">{shortLabel}</span>
          <span className="sr-only">{label}</span>
        </>
      ) : (
        label
      )}
    </span>
  );
}
