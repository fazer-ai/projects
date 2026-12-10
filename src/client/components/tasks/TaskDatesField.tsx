import { X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { blurredIntoDiscard } from "@/client/components/DiscardDialog";
import { useUnsavedChanges } from "@/client/components/Modal";
import { Switch } from "@/client/components/Switch";
import { useMe } from "@/client/contexts/MeContext";
import { sameTaskId } from "@/client/lib/offlineQueue";
import { calendarDateIn, wallTimeIn, zonedIso } from "@/client/lib/taskDates";
import type { Task, TaskPatch } from "@/client/lib/tasks";

// Start and due date, with "whole day". The API keeps ONE `allDay` for both dates and refuses a
// whole day next to an exact time, so every change here sends both dates together, in the same form.

export interface DatePart {
  date: string;
  time: string;
}

export interface DatesDraft {
  allDay: boolean;
  start: DatePart;
  due: DatePart;
}

export const DEFAULT_TIME = "09:00";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;

// NOTE: a whole day is read in the TASK's zone (it is stored as noon there); an exact time in the
// viewer's, like every instant on screen. A task with no date offers "whole day" first, the common
// case for a to-do.
export function readDates(
  task: Pick<Task, "startAt" | "dueAt" | "allDay" | "timezone">,
  viewerTimeZone: string,
): DatesDraft {
  const allDay = task.allDay || (!task.startAt && !task.dueAt);
  const part = (instant: string | null): DatePart => {
    if (!instant) return { date: "", time: "" };
    if (allDay) {
      return { date: calendarDateIn(instant, task.timezone), time: "" };
    }
    return {
      date: calendarDateIn(instant, viewerTimeZone),
      time: wallTimeIn(instant, viewerTimeZone),
    };
  };
  return { allDay, start: part(task.startAt), due: part(task.dueAt) };
}

// NOTE: null when the draft cannot be sent yet (a date half typed): the field keeps it on screen
// and nothing is written until it is a date.
//
// The API's `resolveDates()` keeps an OMITTED field at its current value (re-anchoring it if the
// task's own zone changed), and only rejects a mismatched `allDay` when BOTH fields are explicitly
// present in the same request; an omitted field can never conflict. So a PATCH sends only the
// key(s) the user actually touched, UNLESS `allDay` itself changed, since converting one date's
// shape without the other is what `all_day_mismatch` exists to catch (round 25 review: a
// `TaskDatesField` editing only Due unconditionally resent Start too, serializing it against the
// task's single write queue with a value the user never touched, and a completion that rolled the
// task's Start in between the resend being computed and it landing was silently overwritten).
//
// `original` (the task's own, unmodified instants) and `saved` (the draft `readDates` last built
// from them) are what let a touched field still skip reconstruction when its OWN value is
// unchanged: round-tripping it through wall-clock date/time strings drops its seconds and, across a
// DST transition, can resolve to a different UTC offset than it actually has, silently moving an
// instant nobody touched (round 7 review).
//
// `touchedAgainst` (defaulting to `saved`) is what a field is actually compared against to decide
// whether IT was the one just edited: `commit()` passes its own `baseline` (the target of a write
// still in flight, when there is one) here, not `saved`, for the same reason it already compares
// against `baseline` before ever calling this function. Comparing a SECOND, queued edit against the
// stale, still-unconfirmed `saved` would call a genuinely new edit "unchanged" whenever it happens
// to match the CONFIRMED value from before the first edit was even issued (e.g. clearing a date
// right back to what it was before a still-pending set), silently dropping it from the patch.
export function datesPatch(
  draft: DatesDraft,
  viewerTimeZone: string,
  original?: Pick<Task, "startAt" | "dueAt">,
  saved?: DatesDraft,
  touchedAgainst: DatesDraft | undefined = saved,
): Partial<Pick<TaskPatch, "startAt" | "dueAt">> | null {
  const partUnchanged = (part: DatePart, savedPart: DatePart) =>
    part.date === savedPart.date &&
    (draft.allDay || part.time === savedPart.time);
  const value = (
    part: DatePart,
    savedPart: DatePart | undefined,
    originalInstant: string | null | undefined,
  ): string | null | undefined => {
    if (part.date === "") return null;
    if (!DATE_RE.test(part.date)) return undefined;
    // NOTE: all-day input is ALWAYS a plain `YYYY-MM-DD` (docs/data-model.md: `startAt`/`dueAt`
    // take an ISO instant OR that plain date, never both shapes in the same PATCH); the ORIGINAL
    // instant this branch would otherwise reuse is the noon-in-the-task's-zone ISO string the API
    // itself stores it as, which `resolveDates()` rejects alongside a plain date on the OTHER field
    // as `all_day_mismatch`. Reusing the original instant is only safe for a TIMED task, where both
    // fields are always sent as full instants either way (round 8 review, regression of round 7's
    // own fix).
    if (
      !draft.allDay &&
      saved &&
      savedPart &&
      originalInstant &&
      draft.allDay === saved.allDay &&
      partUnchanged(part, savedPart)
    ) {
      return originalInstant;
    }
    if (draft.allDay) return part.date;
    const time = TIME_RE.test(part.time) ? part.time : DEFAULT_TIME;
    return zonedIso(part.date, time, viewerTimeZone);
  };
  const allDayChanged = touchedAgainst
    ? draft.allDay !== touchedAgainst.allDay
    : true;
  const startTouched =
    allDayChanged ||
    !touchedAgainst ||
    !partUnchanged(draft.start, touchedAgainst.start);
  const dueTouched =
    allDayChanged ||
    !touchedAgainst ||
    !partUnchanged(draft.due, touchedAgainst.due);
  if (!startTouched && !dueTouched) return null;
  const patch: Partial<Pick<TaskPatch, "startAt" | "dueAt">> = {};
  if (startTouched) {
    const startAt = value(draft.start, saved?.start, original?.startAt);
    if (startAt === undefined) return null;
    patch.startAt = startAt;
  }
  if (dueTouched) {
    const dueAt = value(draft.due, saved?.due, original?.dueAt);
    if (dueAt === undefined) return null;
    patch.dueAt = dueAt;
  }
  return patch;
}

function sameDraft(a: DatesDraft, b: DatesDraft): boolean {
  const norm = (d: DatesDraft) =>
    JSON.stringify({
      allDay: d.allDay,
      start: { date: d.start.date, time: d.allDay ? "" : d.start.time },
      due: { date: d.due.date, time: d.allDay ? "" : d.due.time },
    });
  return norm(a) === norm(b);
}

function DateRow({
  label,
  part,
  allDay,
  onChange,
  onCommit,
  onClear,
}: {
  label: string;
  part: DatePart;
  allDay: boolean;
  onChange: (part: DatePart) => void;
  onCommit: () => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const inputCls =
    "h-8 rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm text-text-primary transition-colors focus:border-border-focus focus:outline-none focus:ring-2 focus:ring-accent-soft";
  return (
    <div className="contents">
      <label htmlFor={id} className="pt-1.5 text-sm text-text-secondary">
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={id}
          type="date"
          value={part.date}
          onChange={(e) => onChange({ ...part, date: e.target.value })}
          onBlur={(event) => {
            if (!blurredIntoDiscard(event)) onCommit();
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") onCommit();
          }}
          className={inputCls}
        />
        {!allDay && (
          <input
            type="time"
            aria-label={t("task.dates.timeOf", "Time of {{field}}", {
              field: label,
            })}
            value={part.time}
            disabled={part.date === ""}
            onChange={(e) => onChange({ ...part, time: e.target.value })}
            onBlur={(event) => {
              if (!blurredIntoDiscard(event)) onCommit();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") onCommit();
            }}
            className={inputCls}
          />
        )}
        {part.date !== "" && (
          <button
            type="button"
            onClick={onClear}
            aria-label={t("task.dates.clear", "Clear {{field}}", {
              field: label,
            })}
            className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

export function TaskDatesField({
  task,
  onPatch,
}: {
  task: Task;
  onPatch: (patch: TaskPatch) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { timezone } = useMe();
  const { startAt, dueAt, allDay, timezone: taskZone } = task;
  const saved = useMemo(
    () => readDates({ startAt, dueAt, allDay, timezone: taskZone }, timezone),
    [startAt, dueAt, allDay, taskZone, timezone],
  );
  const [taskId, setTaskId] = useState(task.id);
  const [draft, setDraft] = useState(saved);
  // NOTE: a ref, not state: it must never itself be a dependency of the effect below, or committing
  // (which flips it to `false` synchronously, well before `onPatch` resolves and `saved` follows)
  // re-runs that effect and resyncs `draft` from a `saved` that has not caught up yet. Measured in
  // round 1 review: turning off "all day" right after setting a date read the still-dateless
  // `saved`, so `hasDate` (computed from the now-reverted `draft`) was false and the exact-time
  // patch was never sent.
  const touchedRef = useRef(false);
  // NOTE: the target of a write still in flight, or `null` between commits. `commit`'s "is this
  // actually a change" check has to compare against whichever is more current: with nothing in
  // flight, `saved` (the last CONFIRMED value); with one in flight, ITS target, since the server
  // hasn't answered yet and `saved` still reflects the state from BEFORE it. Comparing against
  // `saved` alone let a set-then-clear-before-the-response-lands sequence compare the clear against
  // the still-stale, dateless `saved`, silently skip sending it as "no change", and then have the
  // first write's late response reinstate the date the user had already cleared (round 19 review).
  const pendingRef = useRef<DatesDraft | null>(null);
  // NOTE: only the response of the MOST RECENTLY ISSUED commit is ever trusted to clear `pendingRef`
  // or revert a failed draft; an earlier commit's response landing after a later one has already
  // started must not touch state a newer write now owns (same shape as `TaskDetail.save`'s own
  // `saveSeq`, round 19 review).
  const seq = useRef(0);
  // NOTE: switching to a DIFFERENT task always replaces the draft; a live update to THIS task's
  // dates (another tab, a teammate, an agent) must not clobber an uncommitted edit. Same pattern as
  // TitleField in TaskPanelBody.
  if (task.id !== taskId) {
    setTaskId(task.id);
    if (!sameTaskId(task.id, taskId)) {
      setDraft(saved);
      touchedRef.current = false;
      pendingRef.current = null;
    }
  }
  useEffect(() => {
    // NOTE: round 47 review. `touchedRef` alone is not enough: `commit()` clears it SYNCHRONOUSLY at
    // call time, well before its own write resolves, so a second commit issued while the first is
    // still in flight already reads `touchedRef.current === false` by the time the FIRST write's
    // response lands and moves `saved` -- resyncing `draft` from that now-stale value would overwrite
    // the second, still-pending commit's own draft. `pendingRef` already names whichever commit is
    // the most recently issued one (or `null` once nothing is outstanding, cleared by `commit` itself
    // right after its own response lands), so gating on it too skips every response except the LAST
    // one issued, exactly the one `saved` is expected to catch up to.
    if (!touchedRef.current && pendingRef.current === null) setDraft(saved);
  }, [saved]);
  const switchId = useId();
  // NOTE: `saved` is memoized from the task's own dates, so a failed PATCH (which leaves `task`
  // untouched) never resyncs `draft` back on its own; without this the field kept showing the typed
  // dates as though the write had gone through, with no way to tell and nothing to warn about
  // closing over it (round 2 review).
  const dirty = !sameDraft(draft, saved);
  useUnsavedChanges(dirty);

  const commit = async (next: DatesDraft = draft) => {
    touchedRef.current = false;
    const baseline = pendingRef.current ?? saved;
    if (sameDraft(next, baseline)) return;
    const patch = datesPatch(next, timezone, task, saved, baseline);
    if (!patch) return;
    const mine = ++seq.current;
    pendingRef.current = next;
    const ok = await onPatch(patch);
    if (mine !== seq.current) return;
    pendingRef.current = null;
    if (!ok) {
      // NOTE: mirrors TitleField: a failed save discards the edit rather than leaving it stuck on
      // screen, since `onPatch` (`TaskDetail.save`) already reported the error toast. But a
      // failed save's response landing after the user has ALREADY typed a newer edit (the field
      // stays enabled while this awaits) must not blow that newer edit away: only revert to
      // `saved`, and only clear `touchedRef`, when the draft still matches what THIS call actually
      // submitted (same stale-response race class as TaskComments' stopEdit, round 9 self-scan).
      setDraft((current) => {
        if (!sameDraft(current, next)) return current;
        touchedRef.current = false;
        return saved;
      });
    }
  };

  const hasDate = draft.start.date !== "" || draft.due.date !== "";

  return (
    <>
      <DateRow
        label={t("task.dates.start", "Start")}
        part={draft.start}
        allDay={draft.allDay}
        onChange={(start) => {
          setDraft((d) => ({ ...d, start }));
          touchedRef.current = true;
        }}
        onCommit={() => commit()}
        onClear={() => {
          const next = { ...draft, start: { date: "", time: "" } };
          setDraft(next);
          commit(next);
        }}
      />
      <DateRow
        label={t("task.dates.due", "Due")}
        part={draft.due}
        allDay={draft.allDay}
        onChange={(due) => {
          setDraft((d) => ({ ...d, due }));
          touchedRef.current = true;
        }}
        onCommit={() => commit()}
        onClear={() => {
          const next = { ...draft, due: { date: "", time: "" } };
          setDraft(next);
          commit(next);
        }}
      />
      <label htmlFor={switchId} className="text-sm text-text-secondary">
        {t("task.dates.allDay", "All day")}
      </label>
      <div className="flex items-center">
        <Switch
          id={switchId}
          checked={draft.allDay}
          onCheckedChange={(wholeDay) => {
            const withTimes = (part: DatePart): DatePart =>
              part.date && !wholeDay && !part.time
                ? { ...part, time: DEFAULT_TIME }
                : part;
            const next = {
              allDay: wholeDay,
              start: withTimes(draft.start),
              due: withTimes(draft.due),
            };
            setDraft(next);
            touchedRef.current = true;
            if (hasDate) commit(next);
          }}
        />
      </div>
    </>
  );
}
