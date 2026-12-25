import { Bell, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import type { ConfirmPayload } from "@/client/components/ConfirmDialog";
import { EmptyState } from "@/client/components/EmptyState";
import type { ModalController } from "@/client/components/Modal";
import { useUnsavedChanges } from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { useMe } from "@/client/contexts/MeContext";
import { useAfterHold, useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useResource } from "@/client/hooks/useResource";
import { ApiError } from "@/client/lib/apiError";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import { searchPeople } from "@/client/lib/people";
import { personLabel } from "@/client/lib/reviews";
import {
  calendarDateIn,
  shortDateTime,
  todayIn,
  wallTimeIn,
  zonedIso,
} from "@/client/lib/taskDates";
import {
  addReminder,
  fetchReminders,
  type Reminder,
  type ReminderBody,
  removeReminder,
  type Task,
  updateReminder,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";

// NOTE: the server's ceiling (`REMINDERS_PER_TASK_MAX`, `REMINDER_MAX_OFFSET_SECONDS`), so the form
// says so before asking.
export const REMINDERS_MAX = 20;
export const REMINDER_MAX_OFFSET_SECONDS = 366 * 24 * 60 * 60;

type Anchor = "DUE" | "START";
type Unit = "minute" | "hour" | "day";
const UNIT_SECONDS: Record<Unit, number> = {
  minute: 60,
  hour: 3600,
  day: 86400,
};

// NOTE: the offsets worth one click, before the date; anything else is the custom offset.
const PRESETS = [0, -900, -3600, -86400] as const;

type Person = { id: string; label: string };

interface Draft {
  kind: "ABSOLUTE" | "RELATIVE";
  date: string;
  time: string;
  anchor: Anchor;
  preset: number | "custom";
  amount: string;
  unit: Unit;
  after: boolean;
  person: Person;
}

// The largest unit that divides the offset exactly, so "-86400" reads "1 day" and "-5400" "90 minutes".
export function offsetParts(seconds: number): { amount: number; unit: Unit } {
  const abs = Math.abs(seconds);
  if (abs % UNIT_SECONDS.day === 0) return { amount: abs / 86400, unit: "day" };
  if (abs % UNIT_SECONDS.hour === 0)
    return { amount: abs / 3600, unit: "hour" };
  return { amount: Math.round(abs / 60), unit: "minute" };
}

function unitText(amount: number, unit: Unit, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit,
    unitDisplay: "long",
  }).format(amount);
}

function isClosed(task: Task): boolean {
  return (
    task.doneAt !== null ||
    task.status.category === "DONE" ||
    task.status.category === "CANCELED"
  );
}

function draftSeconds(draft: Draft): number | null {
  if (draft.preset !== "custom") return draft.preset;
  // NOTE: `Number("")` is 0, which would put the reminder on the date itself (Codex r3 on #827).
  if (draft.amount.trim() === "") return null;
  const amount = Number(draft.amount);
  if (!Number.isInteger(amount) || amount < 0) return null;
  const seconds = amount * UNIT_SECONDS[draft.unit];
  return draft.after ? seconds : -seconds;
}

export function TaskReminders({
  task,
  confirm,
}: {
  task: Task;
  confirm: ModalController<ConfirmPayload>;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language;
  const { showToast } = useToast();
  const { me, timezone } = useMe();
  const { invalidate } = useTasksLive();
  const reminders = useResource(() => fetchReminders(task.id), [task.id]);
  useTasksLive(reminders.reload);
  // NOTE: `null` is the closed form, "new" the form adding one, an id the form editing that one.
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  // NOTE: the form as it opened. What an edit sends is what the person changed from it, never a
  // comparison with the list, which a live reload may have moved meanwhile (Codex r1 on #827), and
  // never a value rebuilt from the form, which reads minutes where the reminder may hold seconds.
  const [start, setStart] = useState<Draft | null>(null);
  const [keys] = useState(() => new SubmissionKeys());
  const [retrying, setRetrying] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const dirty =
    draft !== null && JSON.stringify(draft) !== JSON.stringify(start);
  useUnsavedChanges(dirty);

  const myself: Person | null = me
    ? { id: me.user.id, label: personLabel(me.user) }
    : null;
  const list = reminders.data ?? [];
  // NOTE: firing tells the person, not the task's viewers, so the list reads again once the next
  // moment it shows has passed and never keeps a past time as "Fires" (Codex r6 on #827).
  const nextAt = list
    .map((r) => (r.nextFireAt ? new Date(r.nextFireAt).getTime() : Infinity))
    .reduce((a, b) => Math.min(a, b), Infinity);
  const { reload, settled } = reminders;
  // NOTE: #828. Armed again after every read (`settled`), one that failed included: a server whose
  // clock is behind this one's answers the same moment. Past it, each wait is as long as the moment
  // is overdue, from 1 s to 1 min, so a clock far ahead does not ask every second. After a 429 it
  // waits the hold out, like every read made outside a live round.
  const afterHold = useAfterHold();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settled` is what arms it again
  useEffect(() => {
    if (!Number.isFinite(nextAt)) return;
    const left = nextAt - Date.now();
    const wait =
      left > 0
        ? Math.min(left + 1000, 2 ** 31 - 1)
        : Math.min(Math.max(-left, 1000), 60_000);
    let cancel = () => {};
    const timer = setTimeout(() => {
      cancel = afterHold(() => void reload());
    }, wait);
    return () => {
      clearTimeout(timer);
      cancel();
    };
  }, [nextAt, reload, settled, afterHold]);
  const full = list.length >= REMINDERS_MAX;

  const anchorDate = (anchor: Anchor) =>
    anchor === "DUE" ? task.dueAt : task.startAt;

  const ruleText = (code: string | null): string | null => {
    switch (code) {
      case "reminder_in_past":
        return t(
          "task.reminders.errors.inPast",
          "Pick a moment that is still ahead.",
        );
      case "reminder_offset":
        return t(
          "task.reminders.errors.offset",
          "A reminder can be at most a year before or after the date.",
        );
      case "reminder_recipient":
        return t(
          "task.reminders.errors.recipient",
          "This person cannot get the reminder: they must be active and see the task.",
        );
      case "reminder_not_a_member":
        return t(
          "task.reminders.errors.notAMember",
          "This person is not a member of the organization.",
        );
      case "reminder_limit":
        return t(
          "task.reminders.errors.limit",
          "This task already has 20 reminders, the most it can have.",
        );
      case "reminder_shape":
        return t(
          "task.reminders.errors.shape",
          "Fill in the date and time, or choose how long before or after the date.",
        );
      default:
        return null;
    }
  };

  const shapeText = (reminder: Reminder): string => {
    if (reminder.kind === "ABSOLUTE" && reminder.remindAt) {
      return shortDateTime(reminder.remindAt, locale, timezone);
    }
    const seconds = reminder.relativeSeconds ?? 0;
    const start = reminder.relativeTo === "START";
    if (seconds === 0) {
      return start
        ? t("task.reminders.atStart", "at the start")
        : t("task.reminders.atDue", "at the due time");
    }
    const { amount, unit } = offsetParts(seconds);
    const span = unitText(amount, unit, locale);
    if (seconds < 0) {
      return start
        ? t("task.reminders.beforeStart", "{{span}} before the start", {
            span,
          })
        : t("task.reminders.beforeDue", "{{span}} before the due date", {
            span,
          });
    }
    return start
      ? t("task.reminders.afterStart", "{{span}} after the start", { span })
      : t("task.reminders.afterDue", "{{span}} after the due date", { span });
  };

  // NOTE: a fixed date fires at the moment its line already shows, so only a relative reminder says
  // when it fires; why one will not fire is said for both.
  const fireText = (reminder: Reminder): string | null => {
    if (reminder.nextFireAt) {
      if (reminder.kind === "ABSOLUTE") return null;
      return t("task.reminders.next", "Fires {{at}}", {
        at: shortDateTime(reminder.nextFireAt, locale, timezone),
      });
    }
    if (isClosed(task))
      return t("task.reminders.closed", "Will not fire: the task is closed");
    if (
      reminder.kind === "RELATIVE" &&
      !anchorDate(reminder.relativeTo ?? "DUE")
    )
      return reminder.relativeTo === "START"
        ? t(
            "task.reminders.noStart",
            "Will not fire: the task has no start date",
          )
        : t("task.reminders.noDue", "Will not fire: the task has no due date");
    // NOTE: #828. A reminder moved to a later moment of a date it already fired for. It never says the
    // person was reminded: who gets it may have changed since.
    if (reminder.notFiringBecause === "already_fired")
      return t(
        "task.reminders.alreadyFired",
        "Will not fire: this reminder already fired for this date",
      );
    return t("task.reminders.past", "Will not fire: its moment has passed");
  };

  const open = (target: string, next: Draft) => {
    setEditing(target);
    setDraft(next);
    setStart(next);
    keys.reset();
    setRetrying(null);
    setError(null);
  };

  const close = () => {
    setEditing(null);
    setDraft(null);
    setError(null);
  };

  const startAdd = () => {
    if (!myself) return;
    const anchor: Anchor = task.dueAt ? "DUE" : "START";
    const relative = anchorDate(anchor) !== null;
    const tomorrow = calendarDateIn(
      new Date(Date.now() + 86_400_000),
      timezone,
    );
    open("new", {
      kind: relative ? "RELATIVE" : "ABSOLUTE",
      date: tomorrow,
      time: "09:00",
      anchor,
      preset: -3600,
      amount: "1",
      unit: "hour",
      after: false,
      person: myself,
    });
  };

  const startEdit = (reminder: Reminder) => {
    const seconds = reminder.relativeSeconds ?? -3600;
    const preset = (PRESETS as readonly number[]).includes(seconds)
      ? seconds
      : "custom";
    const { amount, unit } = offsetParts(seconds);
    const at = reminder.remindAt;
    open(reminder.id, {
      kind: reminder.kind,
      date: at ? calendarDateIn(at, timezone) : todayIn(timezone),
      time: at ? wallTimeIn(at, timezone) : "09:00",
      anchor: reminder.relativeTo ?? (task.dueAt ? "DUE" : "START"),
      preset,
      amount: String(amount),
      unit,
      after: seconds > 0,
      person: {
        id: reminder.user.id,
        label: personLabel(reminder.user),
      },
    });
  };

  // NOTE: the body the form means. When editing, only what changed is sent: an absolute reminder
  // that already fired can still change who it is for without being moved to the future.
  const sameOffset = (a: Draft, b: Draft): boolean =>
    a.preset === b.preset &&
    (a.preset !== "custom" ||
      (a.amount === b.amount && a.unit === b.unit && a.after === b.after));

  // NOTE: field by field (Codex r2 on #827): a relative edit that only moves the anchor leaves the
  // offset out, which the form holds in minutes where the reminder may hold seconds, and a field
  // left alone never overwrites what another session changed in it.
  const bodyOf = (
    form: Draft,
    from: Draft | null,
    allowPast = false,
  ): ReminderBody | string => {
    const body: ReminderBody = {};
    const switched = !from || form.kind !== from.kind;
    if (form.kind === "ABSOLUTE") {
      if (switched || form.date !== from?.date || form.time !== from?.time) {
        if (!form.date || !form.time) return "reminder_shape";
        const remindAt = zonedIso(form.date, form.time, timezone);
        if (!allowPast && new Date(remindAt).getTime() <= Date.now())
          return "reminder_in_past";
        body.remindAt = remindAt;
      }
    } else {
      if (switched || !sameOffset(form, from as Draft)) {
        const seconds = draftSeconds(form);
        if (seconds === null) return "reminder_shape";
        if (Math.abs(seconds) > REMINDER_MAX_OFFSET_SECONDS)
          return "reminder_offset";
        body.relativeSeconds = seconds;
      }
      if (switched || form.anchor !== from?.anchor)
        body.relativeTo = form.anchor;
    }
    if (
      from ? form.person.id !== from.person.id : form.person.id !== myself?.id
    )
      body.userId = form.person.id;
    return body;
  };

  const submit = async () => {
    if (!draft || busy) return;
    const target = editing && editing !== "new" ? editing : null;
    // NOTE: a retry of the same submission whose answer never came is not checked for a moment now
    // past (Codex r3 on #827): it goes out under the same key, so the ledger answers what the first
    // attempt did instead of the form refusing it locally.
    const unchecked = bodyOf(draft, target ? start : null, true);
    const signature = JSON.stringify([task.id, target, unchecked]);
    const body =
      typeof unchecked !== "string" && signature === retrying
        ? unchecked
        : bodyOf(draft, target ? start : null);
    if (typeof body === "string") {
      setError(ruleText(body));
      return;
    }
    if (target && Object.keys(body).length === 0) {
      close();
      return;
    }
    setBusy(true);
    setError(null);
    const attempt = keys.for(signature);
    try {
      if (target) await updateReminder(task.id, target, body, attempt.key);
      else await addReminder(task.id, body, attempt.key);
      attempt.finish(false);
      setRetrying(null);
      showToast(
        target
          ? t("task.reminders.saved", "Reminder changed")
          : t("task.reminders.added", "Reminder added"),
        "success",
      );
      close();
      await reminders.reload();
      void invalidate();
    } catch (err) {
      const retryable =
        !(err instanceof ApiError) ||
        isRetryableIdempotentWriteStatus(err.status);
      attempt.finish(retryable);
      setRetrying(retryable ? signature : null);
      const rule =
        err instanceof ApiError && err.status === 422
          ? ruleText(err.code)
          : null;
      setError(
        rule ??
          errorMessage(
            t,
            err,
            t("task.reminders.failed", "Could not save the reminder"),
          ),
      );
    } finally {
      setBusy(false);
    }
  };

  // NOTE: the reminder being edited was removed elsewhere: its row, and the form in it, left with the
  // live reload, so the editor closes and says so instead of staying armed out of sight.
  const gone =
    editing !== null &&
    editing !== "new" &&
    reminders.data !== undefined &&
    !reminders.data.some((r) => r.id === editing);
  useEffect(() => {
    if (!gone) return;
    setEditing(null);
    setDraft(null);
    setError(null);
    showToast(
      t(
        "task.reminders.goneWhileEditing",
        "The reminder you were changing was removed",
      ),
      "error",
    );
  }, [gone, showToast, t]);

  const remove = (reminder: Reminder) =>
    confirm.open({
      title: t("task.reminders.removeTitle", "Remove this reminder?"),
      message: t(
        "task.reminders.removeMessage",
        "{{who}} will not be reminded {{when}}.",
        {
          who: personLabel(reminder.user),
          when: shapeText(reminder),
        },
      ),
      confirmLabel: t("task.reminders.remove", "Remove"),
      danger: true,
      onConfirm: async () => {
        try {
          await removeReminder(task.id, reminder.id);
        } catch (err) {
          // NOTE: a retry after an answer that never came finds the reminder already gone (Codex r5
          // on #827): that is the removal having happened, not a failure.
          const gone =
            err instanceof ApiError &&
            err.status === 404 &&
            (await fetchReminders(task.id).then(
              (now) => !now.some((r) => r.id === reminder.id),
              () => false,
            ));
          if (!gone) {
            showToast(
              errorMessage(
                t,
                err,
                t(
                  "task.reminders.removeFailed",
                  "Could not remove the reminder",
                ),
              ),
              "error",
            );
            throw err;
          }
        }
        showToast(t("task.reminders.removed", "Reminder removed"), "success");
        if (editing === reminder.id) close();
        await reminders.reload();
        void invalidate();
      },
    });

  const loadPeople = async (query: string): Promise<PickerOption[]> =>
    (await searchPeople(query))
      .filter((person) => person.kind === "HUMAN")
      .map((person) => ({
        id: person.id,
        label: personLabel(person),
        hint: `@${person.handle}`,
      }));

  const set = (patch: Partial<Draft>) =>
    setDraft((current) => (current ? { ...current, ...patch } : current));

  const presetText = (seconds: number, anchor: Anchor) => {
    if (seconds === 0)
      return anchor === "START"
        ? t("task.reminders.atStart", "at the start")
        : t("task.reminders.atDue", "at the due time");
    const { amount, unit } = offsetParts(seconds);
    return t("task.reminders.presetBefore", "{{span}} before", {
      span: unitText(amount, unit, locale),
    });
  };

  const form = draft && (
    <form
      id={formId}
      aria-label={
        editing === "new"
          ? t("task.reminders.addTitle", "New reminder")
          : t("task.reminders.editTitle", "Change the reminder")
      }
      className="flex flex-col gap-3 rounded-lg border border-border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <fieldset className="flex flex-wrap gap-3 text-sm">
        <legend className="sr-only">{t("task.reminders.kind", "When")}</legend>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            name={`${formId}-kind`}
            checked={draft.kind === "RELATIVE"}
            onChange={() => set({ kind: "RELATIVE" })}
            disabled={busy}
          />
          {t("task.reminders.relative", "Relative to a date of the task")}
        </label>
        <label className="flex items-center gap-1.5">
          <input
            type="radio"
            name={`${formId}-kind`}
            checked={draft.kind === "ABSOLUTE"}
            onChange={() => set({ kind: "ABSOLUTE" })}
            disabled={busy}
          />
          {t("task.reminders.absolute", "At a date and time")}
        </label>
      </fieldset>

      {draft.kind === "ABSOLUTE" ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-1.5 text-text-secondary">
            {t("task.reminders.date", "Date")}
            <input
              type="date"
              value={draft.date}
              onChange={(e) => set({ date: e.target.value })}
              disabled={busy}
              className="h-8 rounded-md border border-border-hover bg-bg-tertiary px-2 text-text-primary"
            />
          </label>
          <label className="flex items-center gap-1.5 text-text-secondary">
            {t("task.reminders.time", "Time")}
            <input
              type="time"
              value={draft.time}
              onChange={(e) => set({ time: e.target.value })}
              disabled={busy}
              className="h-8 rounded-md border border-border-hover bg-bg-tertiary px-2 text-text-primary"
            />
          </label>
          <span className="text-xs text-text-muted">{timezone}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2 text-sm">
          <div className="flex flex-wrap gap-3">
            {(["DUE", "START"] as const).map((anchor) => {
              const missing = anchorDate(anchor) === null;
              return (
                <label
                  key={anchor}
                  className={cn("flex items-center gap-1.5", {
                    "text-text-muted": missing,
                  })}
                >
                  <input
                    type="radio"
                    name={`${formId}-anchor`}
                    checked={draft.anchor === anchor}
                    onChange={() => set({ anchor })}
                    disabled={busy || missing}
                  />
                  {anchor === "DUE"
                    ? t("task.reminders.due", "Due date")
                    : t("task.reminders.start", "Start date")}
                  {missing && (
                    <span className="text-xs">
                      {anchor === "DUE"
                        ? t(
                            "task.reminders.setDueFirst",
                            "(set a due date first)",
                          )
                        : t(
                            "task.reminders.setStartFirst",
                            "(set a start date first)",
                          )}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {PRESETS.map((seconds) => (
              <button
                key={seconds}
                type="button"
                aria-pressed={draft.preset === seconds}
                disabled={busy}
                onClick={() => set({ preset: seconds })}
                className={cn(
                  "rounded-full border px-2 py-0.5 text-xs transition-colors hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-60",
                  {
                    "border-border-focus text-text-primary":
                      draft.preset === seconds,
                    "border-border text-text-secondary":
                      draft.preset !== seconds,
                  },
                )}
              >
                {presetText(seconds, draft.anchor)}
              </button>
            ))}
            <button
              type="button"
              aria-pressed={draft.preset === "custom"}
              disabled={busy}
              onClick={() => set({ preset: "custom" })}
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs transition-colors hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-60",
                {
                  "border-border-focus text-text-primary":
                    draft.preset === "custom",
                  "border-border text-text-secondary":
                    draft.preset !== "custom",
                },
              )}
            >
              {t("task.reminders.custom", "Other")}
            </button>
          </div>
          {draft.preset === "custom" && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor={`${formId}-amount`}>
                {t("task.reminders.amount", "How long")}
              </label>
              <input
                id={`${formId}-amount`}
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                value={draft.amount}
                onChange={(e) => set({ amount: e.target.value })}
                disabled={busy}
                className="h-8 w-20 rounded-md border border-border-hover bg-bg-tertiary px-2 text-text-primary"
              />
              <label className="sr-only" htmlFor={`${formId}-unit`}>
                {t("task.reminders.unit", "Unit")}
              </label>
              <select
                id={`${formId}-unit`}
                value={draft.unit}
                onChange={(e) => set({ unit: e.target.value as Unit })}
                disabled={busy}
                className="h-8 rounded-md border border-border-hover bg-bg-tertiary px-2 text-text-primary"
              >
                <option value="minute">
                  {t("task.reminders.minutes", "minutes")}
                </option>
                <option value="hour">
                  {t("task.reminders.hours", "hours")}
                </option>
                <option value="day">{t("task.reminders.days", "days")}</option>
              </select>
              <label className="sr-only" htmlFor={`${formId}-side`}>
                {t("task.reminders.side", "Before or after")}
              </label>
              <select
                id={`${formId}-side`}
                value={draft.after ? "after" : "before"}
                onChange={(e) => set({ after: e.target.value === "after" })}
                disabled={busy}
                className="h-8 rounded-md border border-border-hover bg-bg-tertiary px-2 text-text-primary"
              >
                <option value="before">
                  {t("task.reminders.before", "before")}
                </option>
                <option value="after">
                  {t("task.reminders.after", "after")}
                </option>
              </select>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-text-secondary">
          {t("task.reminders.who", "Remind")}
        </span>
        <span className="rounded-full bg-bg-hover px-2 py-0.5 text-xs text-text-primary">
          {draft.person.label}
        </span>
        <PickerPopover
          title={t("task.reminders.pickPerson", "Who is reminded")}
          trigger={
            <button
              type="button"
              disabled={busy}
              className="inline-flex h-8 items-center gap-1 rounded-md border border-dashed border-border px-2.5 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
            >
              {t("task.reminders.changePerson", "Someone else")}
            </button>
          }
          selectedIds={new Set([draft.person.id])}
          load={loadPeople}
          onToggle={async (option, select) => {
            if (select) set({ person: { id: option.id, label: option.label } });
          }}
        />
      </div>

      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}

      <div className="flex justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={close}
        >
          {t("common.cancel", "Cancel")}
        </Button>
        <Button type="submit" size="sm" loading={busy}>
          {t("common.save", "Save")}
        </Button>
      </div>
    </form>
  );

  return (
    <section className="flex flex-col gap-2" data-reminders-section>
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-medium text-text-primary">
          <Bell className="h-4 w-4 text-text-muted" aria-hidden="true" />
          {t("task.reminders.title", "Reminders")}
        </h3>
        {editing === null && reminders.data && (
          <Button
            size="sm"
            variant="secondary"
            onClick={startAdd}
            disabled={full || !myself}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {t("task.reminders.add", "Add reminder")}
          </Button>
        )}
      </div>

      {reminders.loading && !reminders.data ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : reminders.error && !reminders.data ? (
        <div role="alert" className="flex flex-col gap-2 text-sm text-error">
          <p>
            {errorMessage(
              t,
              reminders.error,
              t("task.reminders.loadFailed", "Could not load the reminders."),
            )}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void reminders.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : (
        <>
          {list.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {list.map((reminder) => {
                if (editing === reminder.id)
                  return <li key={reminder.id}>{form}</li>;
                const fire = fireText(reminder);
                return (
                  <li
                    key={reminder.id}
                    data-reminder-id={reminder.id}
                    className="flex items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-bg-hover"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-text-primary">
                        {t("task.reminders.line", "Remind {{who}} {{when}}", {
                          who: personLabel(reminder.user),
                          when: shapeText(reminder),
                        })}
                      </p>
                      {fire !== null && (
                        <p
                          className={cn("text-xs", {
                            "text-text-secondary": reminder.nextFireAt !== null,
                            "text-text-muted": reminder.nextFireAt === null,
                          })}
                        >
                          {fire}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => startEdit(reminder)}
                        disabled={editing !== null || busy}
                        aria-label={t(
                          "task.reminders.editLabel",
                          "Change the reminder for {{who}}",
                          { who: personLabel(reminder.user) },
                        )}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("task.reminders.edit", "Change")}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => remove(reminder)}
                        disabled={busy}
                        aria-label={t(
                          "task.reminders.removeLabel",
                          "Remove the reminder for {{who}}",
                          { who: personLabel(reminder.user) },
                        )}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("task.reminders.remove", "Remove")}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            editing !== "new" && (
              <EmptyState
                compact
                icon={Bell}
                title={t("task.reminders.empty", "No reminders")}
              />
            )
          )}
          {full && editing === null && (
            <p className="text-xs text-text-muted">
              {t(
                "task.reminders.errors.limit",
                "This task already has 20 reminders, the most it can have.",
              )}
            </p>
          )}
          {editing === "new" && form}
        </>
      )}
    </section>
  );
}
