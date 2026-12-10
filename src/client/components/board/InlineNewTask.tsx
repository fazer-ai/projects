import { Plus } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useId } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/client/components/Input";
import { cn } from "@/client/lib/utils";
import { TASK_TITLE_MAX_LENGTH } from "@/shared/text-limits";

// A "new task" button that turns into a title field: Enter creates the task with what the place it
// was opened from implies (the project, the column's status, person, priority or label) and keeps
// the field open for the next one; Escape, or leaving it empty, closes it.
//
// NOTE: the draft lives in the board, not here (#81): whether the field is open, what it holds and
// whether it had the focus. Regrouping, re-sorting, filtering, switching layout or a live update
// all remount the group this sits in, and a field that kept its own state lost the title each time
// (three review rounds found three such paths). The board keeps one draft and shows it wherever it
// belongs after the list changes shape. It also sends it (`onSubmit`), so the answer to a create
// can only clear the draft it was sent from, never one typed while it was on its way.
export function InlineNewTask({
  label,
  inputLabel,
  variant = "button",
  className,
  open,
  title,
  autoFocus,
  onOpen,
  onTitleChange,
  onClose,
  onFocusChange,
  onSubmit,
  busy,
  blocked,
}: {
  label: string;
  inputLabel: string;
  // NOTE: `row` (#81) is the ghost "+ New task" line at the end of a list group or a Kanban column:
  // the height and inset of a task row, so it reads as the next row rather than as a control.
  variant?: "button" | "row";
  className?: string;
  open: boolean;
  title: string;
  // NOTE: true when the field is opened by a click, or remounted while it had the focus; false when
  // the reader had moved on (a Display change, say), so a remount never steals the focus back.
  autoFocus: boolean;
  onOpen: () => void;
  onTitleChange: (title: string) => void;
  onClose: () => void;
  onFocusChange: (focused: boolean) => void;
  onSubmit: (title: string) => void;
  // NOTE: the draft's create is on its way.
  busy: boolean;
  // NOTE: another ghost row's create is on its way, and this one does not open until it lands.
  blocked: boolean;
}) {
  const { t } = useTranslation();
  const hintId = useId();
  const close = onClose;

  function submit(event: FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (trimmed === "" || busy) return;
    onSubmit(trimmed);
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          if (!blocked) onOpen();
        }}
        // NOTE: named by its label alone, the "Creating task…" hint is its description.
        aria-label={label}
        aria-disabled={blocked || undefined}
        aria-describedby={blocked ? hintId : undefined}
        className={cn(
          "flex w-full items-center text-left text-sm text-text-muted transition-colors",
          {
            "hover:bg-bg-tertiary hover:text-text-primary": !blocked,
            "cursor-not-allowed opacity-60": blocked,
            "gap-2 rounded-lg px-3 py-2": variant === "button",
            "gap-2.5 px-3 py-1.5": variant === "row",
          },
          className,
        )}
      >
        <Plus
          className={cn("shrink-0", {
            "h-4 w-4": variant === "button",
            "h-4.5 w-4.5 p-px": variant === "row",
          })}
          aria-hidden="true"
        />
        {label}
        {blocked && (
          <span id={hintId} className="ml-auto text-xs">
            {t("board.newTask.creating", "Creating task…")}
          </span>
        )}
      </button>
    );
  }

  return (
    <form
      onSubmit={submit}
      className={cn({ "px-2 py-0.5": variant === "row" }, className)}
    >
      <Input
        value={title}
        onChange={(event) => onTitleChange(event.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => onFocusChange(true)}
        onBlur={() => {
          onFocusChange(false);
          if (title.trim() === "" && !busy) close();
        }}
        maxLength={TASK_TITLE_MAX_LENGTH}
        // NOTE: read-only, not disabled, while the task is created: a disabled field loses the
        // focus, and the next title would need a click first.
        readOnly={busy}
        aria-busy={busy}
        autoFocus={autoFocus}
        aria-label={inputLabel}
        placeholder={t("board.newTask.placeholder", "Task title, then Enter")}
        className="text-sm"
      />
    </form>
  );
}
