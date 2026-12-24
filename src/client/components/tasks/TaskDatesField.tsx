import { X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { blurredIntoDiscard } from "@/client/components/DiscardDialog";
import { useUnsavedChanges } from "@/client/components/Modal";
import { Switch } from "@/client/components/Switch";
import {
  type FieldSave,
  useUnsavedToast,
} from "@/client/components/tasks/unsavedToasts";
import { useMe } from "@/client/contexts/MeContext";
import { sameTaskId } from "@/client/lib/offlineQueue";
import { calendarDateIn, wallTimeIn, zonedIso } from "@/client/lib/taskDates";
import type { Task, TaskPatch } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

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

function without<T extends object>(map: T, keys: readonly (keyof T)[]): T {
  if (!keys.some((key) => key in map)) return map;
  const next = { ...map };
  for (const key of keys) delete next[key];
  return next;
}

function samePart(a: DatePart, b: DatePart, allDay: boolean): boolean {
  return a.date === b.date && (allDay || a.time === b.time);
}

type DateKey = keyof DatesDraft;
const DATE_KEYS = ["allDay", "start", "due"] as const satisfies DateKey[];

function sameKey(a: DatesDraft, b: DatesDraft, key: DateKey): boolean {
  return key === "allDay"
    ? a.allDay === b.allDay
    : samePart(a[key], b[key], a.allDay);
}

// NOTE: whether `sent` is the whole day saved in this date with only the time that switching "all day" off
// gives it. Switched on, the two compare as equal already (`sameKey`).
function savedAsWholeDay(
  sent: DatesDraft,
  saved: DatesDraft,
  key: "start" | "due",
): boolean {
  return (
    saved.allDay &&
    sent[key].date === saved[key].date &&
    sent[key].time === DEFAULT_TIME
  );
}

// NOTE: fazer-ai/projects#1366. A draft on the dates saved `now`: what the person did not type follows.
function rebased(
  draft: DatesDraft,
  typed: ReadonlySet<keyof DatesDraft>,
  now: DatesDraft,
): DatesDraft {
  const allDay = typed.has("allDay") ? draft.allDay : now.allDay;
  const part = (key: "start" | "due"): DatePart => {
    if (typed.has(key)) return draft[key];
    const { date, time } = now[key];
    return { date, time: date && !allDay ? time || DEFAULT_TIME : time };
  };
  return { allDay, start: part("start"), due: part("due") };
}

function DateRow({
  label,
  part,
  allDay,
  onChange,
  onCommit,
  onClear,
  invalid,
}: {
  label: string;
  part: DatePart;
  allDay: boolean;
  onChange: (part: DatePart) => void;
  onCommit: () => void;
  onClear: () => void;
  // NOTE: what it holds was not saved; the toast says why (fazer-ai/projects#1366).
  invalid: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const inputCls = cn(
    "h-8 rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm text-text-primary transition-colors focus:border-border-focus focus:outline-none focus:ring-2 focus:ring-accent-soft",
    { "border-error": invalid },
  );
  return (
    <div className="contents">
      <label htmlFor={id} className="pt-1.5 text-sm text-text-secondary">
        {label}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={id}
          aria-invalid={invalid || undefined}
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
            aria-invalid={invalid || undefined}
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
  onPatch: (patch: TaskPatch) => Promise<FieldSave>;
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
  // NOTE: fazer-ai/projects#1366. Start, due and "all day" are told apart all the way: each is typed, sent,
  // answered and refused on its own, so one that failed neither takes the other with it nor is sent
  // again by it. Refs, not state: committing changes them well before the answer moves `saved`.
  //
  // What the person typed and is not saved yet. The rest follows the server, a save on its way
  // included, so sending the draft does not take back what someone else changed. Kept apart from the
  // values: a date set and then cleared equals the saved one until the first save lands.
  const typed = useRef(new Set<DateKey>());
  // NOTE: how many times each was typed, now and as of its last commit: one typed again while its save
  // was out is not what that save's answer settles, whatever its value.
  const touches = useRef({ allDay: 0, start: 0, due: 0 });
  const committed = useRef({ allDay: 0, start: 0, due: 0 });
  // NOTE: what is on its way, by date. A commit is compared with it, not with `saved`, which is still
  // the state from before it: clearing a date whose save is out would read as no change, and the late
  // answer would bring the date back (round 19 review).
  const flying = useRef<Partial<DatesDraft>>({});
  // NOTE: the last commit that sent each date: only its answer counts for it, and none once the panel is on
  // another task.
  const lastSent = useRef<Partial<Record<DateKey, number>>>({});
  const seq = useRef(0);
  // NOTE: what failed stays in the field: leaving it unchanged does not send it again, and closing the
  // panel asks first. The toast sends that date alone, unless "all day" goes too. `quiet`: it failed with
  // a date that says so for both (fazer-ai/projects#1381).
  const [failed, setFailed] = useState<
    Partial<Record<DateKey, { value: DatesDraft; why: string; quiet: boolean }>>
  >({});
  // NOTE: what is saved when an answer lands, not when its save was asked for.
  const latest = useRef(saved);
  latest.current = saved;
  // NOTE: bumped by an answer, so what it settled follows `saved` from then on.
  const [answers, setAnswers] = useState(0);
  // NOTE: switching to a DIFFERENT task always replaces the draft; a live update to THIS task's
  // dates (another tab, a teammate, an agent) must not clobber an uncommitted edit. Same pattern as
  // TitleField in TaskPanelBody.
  if (task.id !== taskId) {
    setTaskId(task.id);
    if (!sameTaskId(task.id, taskId)) {
      setDraft(saved);
      setFailed({});
      typed.current = new Set();
      flying.current = {};
      lastSent.current = {};
    }
  }
  const touch = (key: DateKey) => {
    typed.current.add(key);
    touches.current[key] += 1;
  };
  const settle = (key: DateKey) => {
    if (touches.current[key] === committed.current[key])
      typed.current.delete(key);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `answers` says that `typed` changed
  useEffect(() => {
    const kept = new Set(typed.current);
    setDraft((now) => rebased(now, kept, saved));
  }, [saved, answers]);
  const switchId = useId();
  // NOTE: `saved` is memoized from the task's own dates, so a failed PATCH (which leaves `task`
  // untouched) never resyncs `draft` back on its own; without this the field kept showing the typed
  // dates as though the write had gone through, with no way to tell and nothing to warn about
  // closing over it (round 2 review).
  useUnsavedChanges(!sameDraft(draft, saved));
  // NOTE: a saved date caught up with the one that failed, as the title's.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settle` only reads refs
  useEffect(() => {
    const landed = DATE_KEYS.filter(
      (key) => failed[key] && sameKey(draft, saved, key),
    );
    if (landed.length === 0) return;
    for (const key of landed) settle(key);
    setFailed((now) => without(now, landed));
  }, [draft, saved, failed]);

  const commit = async (next: DatesDraft = draft, again?: DateKey) => {
    const baseline = { ...saved, ...flying.current };
    const changed = DATE_KEYS.filter((key) => !sameKey(next, baseline, key));
    const switched = changed.includes("allDay");
    const wanted = changed.filter((key) => {
      if (key === again || key in flying.current) return true;
      // NOTE: fazer-ai/projects#1381. A date nobody typed reads as changed next to "all day" (it got a
      // time), and goes only because of it.
      if (switched && key !== "allDay" && !typed.current.has(key)) return false;
      const before = failed[key];
      return (
        !before ||
        before.value.allDay !== next.allDay ||
        !sameKey(next, before.value, key)
      );
    });
    const seen = (key: DateKey) => {
      committed.current[key] = touches.current[key];
    };
    for (const key of DATE_KEYS) {
      if (wanted.includes(key)) continue;
      seen(key);
      if (!changed.includes(key) && !(key in flying.current)) settle(key);
    }
    if (wanted.length === 0) return;
    // NOTE: switching "all day" sends both dates, in the new form.
    const keys = switched ? DATE_KEYS : wanted;
    const target = { ...baseline };
    for (const key of keys) Object.assign(target, { [key]: next[key] });
    const patch = datesPatch(target, timezone, task, saved, baseline);
    if (!patch) return;
    // NOTE: fazer-ai/projects#1381. Sent for its own sake, a date is the person's: a time typed before the
    // switch went on and off reads as settled while the whole day hides it.
    if (!switched) for (const key of keys) typed.current.add(key);
    const picked = keys.filter((key) => typed.current.has(key));
    // NOTE: with no date saved, "all day" is only the form of the date picked: that date is what was not
    // saved.
    const undated = saved.start.date === "" && saved.due.date === "";
    const typedAt = { ...touches.current };
    const mine = ++seq.current;
    for (const key of keys) {
      seen(key);
      Object.assign(flying.current, { [key]: target[key] });
      lastSent.current[key] = mine;
    }
    const answer = await onPatch(patch);
    const own = keys.filter((key) => lastSent.current[key] === mine);
    for (const key of own) delete flying.current[key];
    if (answer.saved) {
      for (const key of own) settle(key);
      setFailed((now) => without(now, own));
      setAnswers((count) => count + 1);
      return;
    }
    const { why } = answer;
    if (why === null) return;
    // NOTE: fazer-ai/projects#1381. A date saved on its own while "all day" was switched is not lost: only
    // its new form is.
    const kept = own.filter(
      (key) =>
        key !== "allDay" &&
        touches.current[key] === typedAt[key] &&
        savedAsWholeDay(target, latest.current, key),
    );
    for (const key of kept) typed.current.delete(key);
    const lost = own.filter(
      (key) => picked.includes(key) && typed.current.has(key),
    );
    const quiet = undated && lost.some((key) => key !== "allDay");
    setFailed((now) => ({
      ...without(now, kept),
      ...Object.fromEntries(
        lost.map((key) => [
          key,
          { value: target, why, quiet: quiet && key === "allDay" },
        ]),
      ),
    }));
  };
  useUnsavedToast(
    t("task.unsaved.start", "Start not saved."),
    failed.start,
    () => void commit(draft, "start"),
  );
  useUnsavedToast(
    t("task.unsaved.due", "Due not saved."),
    failed.due,
    () => void commit(draft, "due"),
  );
  useUnsavedToast(
    t("task.unsaved.allDay", "“All day” not saved."),
    failed.allDay?.quiet ? null : failed.allDay,
    () => void commit(draft, "allDay"),
  );

  const hasDate = draft.start.date !== "" || draft.due.date !== "";

  return (
    <>
      <DateRow
        label={t("task.dates.start", "Start")}
        part={draft.start}
        allDay={draft.allDay}
        onChange={(start) => {
          setDraft((d) => ({ ...d, start }));
          touch("start");
        }}
        onCommit={() => commit()}
        onClear={() => {
          const next = { ...draft, start: { date: "", time: "" } };
          touch("start");
          setDraft(next);
          commit(next);
        }}
        invalid={!!failed.start}
      />
      <DateRow
        label={t("task.dates.due", "Due")}
        part={draft.due}
        allDay={draft.allDay}
        onChange={(due) => {
          setDraft((d) => ({ ...d, due }));
          touch("due");
        }}
        onCommit={() => commit()}
        onClear={() => {
          const next = { ...draft, due: { date: "", time: "" } };
          touch("due");
          setDraft(next);
          commit(next);
        }}
        invalid={!!failed.due}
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
            touch("allDay");
            if (hasDate) commit(next);
          }}
        />
      </div>
    </>
  );
}
