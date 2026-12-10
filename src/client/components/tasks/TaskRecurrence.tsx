import { Repeat } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { EventTime } from "@/client/components/EventTime";
import { HelpPopover } from "@/client/components/HelpPopover";
import { useUnsavedChanges } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { useMe } from "@/client/contexts/MeContext";
import { useAfterHold, useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useResource } from "@/client/hooks/useResource";
import { describeRecurrence } from "@/client/lib/recurrenceText";
import {
  calendarDateIn,
  shortDate,
  todayIn,
  weekdayName,
} from "@/client/lib/taskDates";
import {
  removeTaskRecurrence,
  setTaskRecurrence,
} from "@/client/lib/taskMutations";
import { countIsCurrent, useTaskReadVerdicts } from "@/client/lib/taskParts";
import {
  type CompletionsPage,
  fetchCompletions,
  fetchRecurrenceNext,
  previewRecurrence,
  type Task,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";
import { RECURRENCE_SPEC_MAX_LENGTH } from "@/shared/text-limits";

export const PREVIEW_DEBOUNCE_MS = 300;
export const PREVIEW_COUNT = 5;

// NOTE: the specs worth one click; anything else is typed (the grammar is in the help).
const QUICK_SPECS = [
  "daily",
  "weekly",
  "monthly",
  "monthly:1",
  "monthly-last",
  "every:30d!",
] as const;

// NOTE: the anchor the API will give the rule when it is saved (the local date of the due date,
// else of the start, in the task's zone), so the preview shows the dates the save will produce.
// NOTE: where an event's time goes in a translated sentence (fazer-ai/projects#384).
const TIME_SLOT = "\u2063";

export function recurrenceAnchor(
  task: Pick<Task, "dueAt" | "startAt" | "timezone">,
): string | undefined {
  const instant = task.dueAt ?? task.startAt;
  return instant ? calendarDateIn(instant, task.timezone) : undefined;
}

function DateList({ dates, timeZone }: { dates: string[]; timeZone: string }) {
  const { i18n } = useTranslation();
  const locale = i18n.language;
  const today = todayIn(timeZone);
  return (
    <ol className="flex flex-wrap gap-1.5">
      {dates.map((iso) => {
        const date = calendarDateIn(iso, timeZone);
        return (
          <li
            key={iso}
            data-date={date}
            className="rounded-md bg-bg-hover px-2 py-0.5 text-xs text-text-primary"
          >
            {`${weekdayName(date, locale).slice(0, 3)} ${shortDate(date, locale, today)}`}
          </li>
        );
      })}
    </ol>
  );
}

export function TaskRecurrence({
  task,
  onChanged,
  countAsOf,
}: {
  task: Task;
  onChanged: () => Promise<void>;
  // NOTE: when the read of the task that brought its `completionsCount` started (`taskParts.ts`).
  // Without it the history is read as always.
  countAsOf?: number;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { timezone } = useMe();
  const rule = task.recurrence;
  const saved = rule ? (rule.shorthand ?? rule.rrule) : "";
  const [editing, setEditing] = useState(false);
  const [spec, setSpec] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<
    { next: string[] } | { error: string } | null
  >(null);
  const inputId = useId();
  const seq = useRef(0);
  const dirty = editing && spec.trim() !== saved;
  useUnsavedChanges(dirty);

  const next = useResource(
    () => (rule ? fetchRecurrenceNext(task.id) : Promise.resolve([])),
    [task.id, rule?.rrule, rule?.dtstart, task.dueAt],
  );
  useTasksLive(next.reload);
  // NOTE: fazer-ai/projects#297. Most tasks have no history: with none counted on the task, by a
  // read of it that started after the last completion the tab heard of (`countAsOf`,
  // `taskParts.ts`), there is nothing to ask for, on opening or on a live round. A completion
  // recorded or undone anywhere reaches the task's reread, and its count reads the history again.
  const counted = task.completionsCount > 0;
  // NOTE: whether the history on screen was passed over on a trusted zero, not read: a zero that a
  // later task read fails to confirm reads it then (Codex r4 on #312).
  const passedOver = useRef(false);
  const completions = useResource<CompletionsPage>(() => {
    passedOver.current =
      !counted && countIsCurrent(task.id, "completions", countAsOf);
    return passedOver.current
      ? Promise.resolve({ data: [], total: 0, limit: 20, offset: 0 })
      : fetchCompletions(task.id);
  }, [task.id, task.dueAt]);
  useTaskReadVerdicts();
  const doubted =
    !counted && !countIsCurrent(task.id, "completions", countAsOf);
  const { reload: readCompletions, readingNow, appliedNow } = completions;
  // NOTE: a history passed over on a zero is read once the task counts a completion, or once the
  // zero is no longer confirmed. Outside the live round, so it waits out a 429's hold, and is
  // dropped when a read of the history (the round the hold kept) started or landed meanwhile
  // (Codex r5 on #312).
  const afterHold = useAfterHold();
  useEffect(() => {
    if (!((counted || doubted) && passedOver.current)) return;
    const seen = appliedNow();
    return afterHold(() => {
      if (readingNow() || appliedNow() !== seen) return;
      void readCompletions();
    });
  }, [counted, doubted, readCompletions, readingNow, appliedNow, afterHold]);
  // NOTE: completing the LAST occurrence of a finite recurrence adds a completion record without
  // moving `dueAt` (there is no next one); reopening removes it without moving it either. The deps
  // above miss that change, so this must also follow every live view like every other read of task
  // data does.
  useTasksLive(completions.reload);

  const anchor = recurrenceAnchor(task);
  const text = spec.trim();
  useEffect(() => {
    const mine = ++seq.current;
    if (!editing || text === "") {
      setPreview(null);
      return;
    }
    const timer = setTimeout(() => {
      previewRecurrence({
        spec: text,
        ...(anchor && { dtstart: anchor }),
        tz: task.timezone,
        count: PREVIEW_COUNT,
      })
        .then((result) => {
          if (mine === seq.current) setPreview({ next: result.next });
        })
        .catch((err: unknown) => {
          if (mine !== seq.current) return;
          setPreview({
            error: errorMessage(
              t,
              err,
              t("task.recurrence.previewFailed", "Could not preview"),
            ),
          });
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [editing, text, anchor, task.timezone, t]);

  // NOTE: `action` is `setTaskRecurrence`/`removeTaskRecurrence` (`taskMutations.ts`), which already
  // queue themselves against the task's other writes (a completion in flight rolls the task using
  // the CURRENT rule; a recurrence write racing it must not reach the server before or during that
  // roll, round 26 review). This only tracks the editor's own `busy`/`editing` state around it.
  const run = async (action: () => Promise<void>, done: string) => {
    setBusy(true);
    try {
      await action();
      showToast(done, "success");
      setEditing(false);
      await onChanged();
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.actions.updateFailed", "Could not update the task"),
        ),
        "error",
      );
    } finally {
      setBusy(false);
    }
  };

  // NOTE: submitting with the rule unchanged (a stray Enter, a re-click of Save) used to send the
  // same PUT anyway. The API defaults an omitted `dtstart` to the CURRENT due date, so replacing an
  // unchanged rule silently reanchors the series to wherever the task's date happens to be right
  // now instead of leaving the original anchor alone (a review finding on this round's PR). Saving
  // with nothing to save just closes the editor, like Cancel.
  const save = () => {
    if (text === saved) {
      setEditing(false);
      return;
    }
    return run(
      async () => {
        await setTaskRecurrence(task.id, text);
      },
      t("task.recurrence.saved", "Recurrence saved"),
    );
  };
  const remove = () =>
    run(
      () => removeTaskRecurrence(task.id),
      t("task.recurrence.removed", "Recurrence removed"),
    );

  const help = t(
    "task.recurrence.help",
    "daily, weekly, weekly:mon,wed, monthly (same day), monthly:10, monthly-last (last day), yearly, every:30d, every:2w.\n\nEnd with ! to count from the completion instead of the calendar (every:30d!).\n\nA raw RRULE also works: FREQ=MONTHLY;BYDAY=-1TH.",
  );

  return (
    <section className="flex flex-col gap-2" data-recurrence-section>
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
          <Repeat className="h-4 w-4 text-text-muted" aria-hidden="true" />
          {t("task.recurrence.title", "Recurrence")}
        </h3>
        {!editing && (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setSpec(saved);
              setEditing(true);
            }}
          >
            {rule
              ? t("task.recurrence.edit", "Change")
              : t("task.recurrence.add", "Repeat")}
          </Button>
        )}
      </div>

      {!editing && rule && (
        <div className="flex flex-col gap-2 text-sm">
          <p className="text-text-secondary">
            {t("task.recurrence.current", "Repeats: {{spec}}", {
              spec: describeRecurrence(rule, t, i18n.language),
            })}
          </p>
          {next.data && next.data.length > 0 && (
            <DateList dates={next.data} timeZone={task.timezone} />
          )}
        </div>
      )}
      {!editing && !rule && (
        <p className="text-sm text-text-muted">
          {t("task.recurrence.none", "Does not repeat.")}
        </p>
      )}

      {editing && (
        <form
          className="flex flex-col gap-3 rounded-lg border border-border p-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (text && !busy) void save();
          }}
        >
          <div className="flex items-center gap-2">
            <label htmlFor={inputId} className="text-sm text-text-secondary">
              {t("task.recurrence.spec", "Rule")}
            </label>
            <HelpPopover
              content={help}
              label={t("task.recurrence.helpLabel", "How to write a rule")}
            />
          </div>
          <input
            id={inputId}
            type="text"
            // biome-ignore lint/a11y/noAutofocus: opened on purpose by the Change button
            autoFocus
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            placeholder="monthly:1"
            maxLength={RECURRENCE_SPEC_MAX_LENGTH}
            disabled={busy}
            className="h-8 rounded-md border border-border-hover bg-bg-tertiary px-2.5 font-mono text-sm text-text-primary transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
          <div className="flex flex-wrap gap-1.5">
            {QUICK_SPECS.map((quick) => (
              <button
                key={quick}
                type="button"
                disabled={busy}
                onClick={() => setSpec(quick)}
                className={cn(
                  "rounded-full border px-2 py-0.5 font-mono text-xs transition-colors hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-60",
                  {
                    "border-border-focus text-text-primary": text === quick,
                    "border-border text-text-secondary": text !== quick,
                  },
                )}
              >
                {quick}
              </button>
            ))}
          </div>
          <div aria-live="polite" className="flex flex-col gap-1.5">
            {preview && "next" in preview && (
              <>
                <p className="text-xs text-text-secondary">
                  {t("task.recurrence.preview", "Next {{count}} dates", {
                    count: preview.next.length,
                  })}
                </p>
                <DateList dates={preview.next} timeZone={task.timezone} />
              </>
            )}
            {preview && "error" in preview && (
              <p className="text-sm text-error">{preview.error}</p>
            )}
          </div>
          <div className="flex flex-wrap justify-between gap-2">
            {rule ? (
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={busy}
                onClick={() => void remove()}
              >
                {t("task.recurrence.remove", "Stop repeating")}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => setEditing(false)}
              >
                {t("common.cancel", "Cancel")}
              </Button>
              <Button
                type="submit"
                size="sm"
                loading={busy}
                disabled={!text || (preview !== null && "error" in preview)}
              >
                {t("common.save", "Save")}
              </Button>
            </div>
          </div>
        </form>
      )}

      {completions.data && completions.data.total > 0 && (
        <details className="text-sm">
          <summary className="text-text-secondary">
            {t("task.recurrence.history", "History ({{count}})", {
              count: completions.data.total,
            })}
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {completions.data.data.map((c) => {
              // NOTE: fazer-ai/projects#384. When it was done is an event, so it reads like every
              // other event's time; the occurrence's date is a due date and stays absolute. The
              // sentence is translated whole and cut where the time goes.
              const [before = "", after = ""] = t(
                "task.recurrence.completion",
                "{{occurrence}} done {{at}} by {{who}}",
                {
                  occurrence: shortDate(
                    calendarDateIn(c.occurrenceDueAt, task.timezone),
                    i18n.language,
                    todayIn(timezone),
                  ),
                  at: TIME_SLOT,
                  who: c.completedBy ? `@${c.completedBy.handle}` : "?",
                },
              ).split(TIME_SLOT);
              return (
                <li key={c.id} className="text-xs text-text-secondary">
                  {before}
                  <EventTime at={c.completedAt} />
                  {after}
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
