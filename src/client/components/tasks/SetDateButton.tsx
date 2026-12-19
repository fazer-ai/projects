import { CalendarPlus } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { useDayWord } from "@/client/components/tasks/TaskDateChip";
import { useMe } from "@/client/contexts/MeContext";
import { addDays, relativeDay, todayIn } from "@/client/lib/taskDates";

// "Dar data": a due date for a task that has none, in one click for the usual ones.
// NOTE: the quick choices send the API's own words (`today`, `tomorrow`) or a calendar date, which
// the API reads as a whole day in the caller's zone; nothing here decides what "today" is.
export function SetDateButton({
  taskTitle,
  onPick,
}: {
  taskTitle: string;
  onPick: (dueAt: string, label: string) => void;
}) {
  const portalContainer = usePortalContainer();
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const dayWord = useDayWord();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState("");
  const inputId = useId();
  const today = todayIn(timezone);
  const nextWeek = addDays(today, 7);

  const pick = (dueAt: string, label: string) => {
    setOpen(false);
    setCustom("");
    onPick(dueAt, label);
  };

  const quick = [
    { value: "today", label: dayWord({ kind: "today" }) },
    { value: "tomorrow", label: dayWord({ kind: "tomorrow" }) },
    {
      value: nextWeek,
      label: dayWord(relativeDay(nextWeek, today, i18n.language)),
    },
  ];

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen}>
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          aria-label={t("task.setDate.labelFor", "Set a date for {{title}}", {
            title: taskTitle,
          })}
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover"
        >
          <CalendarPlus className="h-3.5 w-3.5" aria-hidden="true" />
          {t("task.setDate.button", "Set date")}
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          aria-label={t("task.setDate.title", "Due date")}
          className="z-(--z-popover) flex w-60 flex-col gap-1 rounded-lg border border-border bg-bg-secondary p-1 shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
        >
          {quick.map((option) => (
            <button
              key={option.value}
              type="button"
              onClick={() => pick(option.value, option.label)}
              className="rounded-md px-2 py-1.5 text-left text-sm text-text-secondary transition-colors first-letter:uppercase hover:bg-bg-hover hover:text-text-primary"
            >
              {option.label}
            </button>
          ))}
          <form
            className="flex items-center gap-2 border-t border-border px-1 pt-2 pb-1"
            onSubmit={(e) => {
              e.preventDefault();
              if (custom) pick(custom, custom);
            }}
          >
            <label htmlFor={inputId} className="sr-only">
              {t("task.setDate.custom", "Another date")}
            </label>
            <input
              id={inputId}
              type="date"
              value={custom}
              onChange={(e) => setCustom(e.target.value)}
              className="h-8 min-w-0 flex-1 rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm text-text-primary transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none"
            />
            <Button type="submit" disabled={!custom}>
              {t("task.setDate.apply", "Set")}
            </Button>
          </form>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
