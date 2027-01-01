// The SINGLE client-side path for every write to a task: complete, reopen/undo, a statusId PATCH
// entering or leaving DONE, an ordinary field PATCH (including dates), recurrence set/remove, move.
// Called by INTENT (`completeOccurrence(taskId, occurrence)`, `patchFields(taskId, patch)`), never
// by component: TaskRow, TaskPanelBody, TaskDatesField, TaskRecurrence, MoveTaskDialog and
// useTaskActions all reduce to callers of this module and hold no lock, queue or idempotency key of
// their own (round 31 review, team decision -- see decisions[] in the round's own validation notes:
// "escrita de tarefa no cliente centralizada num módulo; linha e painel continuam podendo
// concluir").
//
// Rounds 25-30 each closed one more shape of the same defect ("two writes to the SAME task, or the
// SAME occurrence, racing each other") one CALLER at a time. Rounds 31-34 then found four more
// shapes of a DIFFERENT defect: this module tried to reproduce, with its own client-side state
// (a completion lock, a reopened-occurrence set, two retry-key maps), guarantees the server already
// gives with a transaction (docs/recurrence.md, docs/api.md) -- completing the same occurrence
// twice is a no-op the server recognizes by the recurrence rule's `rollSeq`, and a reopen that has
// nothing eligible to undo (no completion yet, or a date changed since the roll) answers 422
// instead of guessing. Every one of rounds 31-34's findings was a new way that
// client-side copy could disagree with the server's own answer. Round 35 (team decision, see
// decisions[]) deleted it: the server decides completion/reopen eligibility, this module just sends
// the request and shows the result.
//
// What is left here is the part that is genuinely this module's job, because the server has no way
// to know about it: keeping two callers of the SAME task (a row's checkbox, the same task's open
// panel) from racing each other on the WIRE. One queue per task (serialization, and a baseline
// cache for a date undo's own "before" values), and fusing an intent identical to one already
// in-flight into that SAME promise -- the SAME task, the SAME kind of write, the SAME occurrence or
// payload -- so two callers doing the exact same thing produce one request, not two (see `fuse` in
// `taskWriteQueue.ts`).
//
// Round 38 review, team decision (see decisions[]): rounds 35-38 kept finding a new shape of the
// SAME defect in a client-side RETAINED Idempotency-Key -- a key kept alive past a failed attempt so
// a later, sequential retry could reuse it. Each fix (a per-action map, then a generation stamp to
// tell a genuine retry from a later attempt sharing the same content) closed one gap and opened
// another (round 37: the generation was stamped AFTER the response settled, not when the write was
// enqueued, so an intervening write's own bump could be misattributed). The decision was to delete
// the mechanism rather than patch it again, exactly like round 35 deleted the completion/reopen
// locks below: every attempt here -- complete, reopen, an ordinary or `statusId` field PATCH -- mints
// its OWN `Idempotency-Key` and that key dies with the response, success or failure, never reused by
// a later attempt. Two things make this safe without retention: a field PATCH is idempotent by
// nature (resending the same values again is a no-op, whether or not the first attempt's response
// ever arrived), and a failed complete/reopen is followed by a REREAD of the task from the server
// (`useTaskActions.complete`/`reopen`, `TaskPanelBody.toggleDone`/`changeStatus`) before another
// action is allowed, so a completion that actually committed server-side despite a lost response
// shows up as its real, rolled state instead of inviting a blind retry that would roll it twice.
// `TaskComments.tsx`'s comment draft/edit and `useQuickCaptureSubmit.ts`'s capture are the one
// exception (team decision item 3): there the key lives with the draft's CURRENT text and is
// regenerated whenever that text changes, never retained/retired by HTTP status.
import { useSyncExternalStore } from "react";
import {
  offlineUser,
  onOfflineIdentity,
  readCachedJson,
} from "@/client/lib/offlineCache";
import {
  hasPendingWrites,
  hasRefusedEdits,
  isQueuedResult,
  isTemporaryId,
  markQueuedResult,
  offlineIdentity,
  onServerTask,
  otherIdsOf,
  queueUnreadable,
  realIdOf,
  refreshQueue,
  setKnownTask,
  taskFieldOf,
  useQueuedWrites,
  withQueued,
  writtenFields,
} from "@/client/lib/offlineQueue";
import {
  approveReview as apiApproveReview,
  cancelReview as apiCancelReview,
  nudgeReview as apiNudgeReview,
  requestReview as apiRequestReview,
  requestReviewChanges as apiRequestReviewChanges,
  type ReviewApproval,
} from "@/client/lib/reviews";
import { reorderTasks } from "@/client/lib/taskBoard";
import { calendarDateIn } from "@/client/lib/taskDates";
import { tick } from "@/client/lib/taskParts";
import {
  completeTask as apiCompleteTask,
  deleteTask as apiDeleteTask,
  mergeTask as apiMergeTask,
  moveTask as apiMoveTask,
  patchTask as apiPatchTask,
  previewMerge as apiPreviewMerge,
  removeRecurrence as apiRemoveRecurrence,
  reopenTask as apiReopenTask,
  setRecurrence as apiSetRecurrence,
  toggleTaskCheckbox as apiToggleTaskCheckbox,
  type CompleteResult,
  copyReadStamp,
  isBehindWrite,
  MergeNotSentError,
  type MergePreview,
  type MergeResult,
  newKey,
  type RecurrenceWithNext,
  type Task,
  type TaskPatch,
} from "@/client/lib/tasks";
import {
  anyAheadFails,
  enqueueForTask,
  enqueueForTasks,
  enqueueUnlessAheadFails,
  fuse,
  pendingSettled,
  resetTaskWriteQueueForTests,
  setKeyAliases,
  settledFor,
} from "@/client/lib/taskWriteQueue";
import type { ChecklistToggle } from "@/shared/checklist";
import type { ReviewOnApprove } from "@/shared/reviews";

export { AheadFailedError } from "@/client/lib/taskWriteQueue";

// --- busy: one shared signal per task ------------------------------------------------------------
// NOTE: components render THIS, rather than tracking their own `busy`/`completing` state: while
// ANY caller has a write in flight for a task, every view of it (the row, its own open panel) shows
// busy together, since the whole point of the queue above is that they are serialized against each
// other -- a caller unaware of the OTHER's write looked interactive while it was really just next
// in line.
const busyCounts = new Map<string, number>();
const busyListeners = new Set<() => void>();

function setBusyDelta(taskId: string, delta: 1 | -1): void {
  const next = (busyCounts.get(taskId) ?? 0) + delta;
  if (next <= 0) busyCounts.delete(taskId);
  else busyCounts.set(taskId, next);
  for (const listener of busyListeners) listener();
}

export function isTaskBusy(taskId: string): boolean {
  return (busyCounts.get(taskId) ?? 0) > 0;
}

export function useTaskBusy(taskId: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      busyListeners.add(onChange);
      return () => busyListeners.delete(onChange);
    },
    () => isTaskBusy(taskId),
    () => false,
  );
}

async function withBusy<T>(taskId: string, run: () => Promise<T>): Promise<T> {
  setBusyDelta(taskId, 1);
  try {
    return await run();
  } finally {
    setBusyDelta(taskId, -1);
  }
}

// A cache of the last confirmed FULL state of a task, updated by every write that returns one
// (completing, reopening, a statusId PATCH, an ordinary field PATCH). Two independent readers:
// `changeDates`'s own undo baseline (below) reconciles the date fields against the freshest ones,
// not just its own prior writes; `useTaskSnapshot` (round 42 review) is what a row merges over the
// task its list read (`fresherTask`), so a write's answer shows on the row before the list's
// reread lands.
const taskSnapshots = new Map<string, Task>();
// NOTE: fazer-ai/projects#313, Codex r4 and r5 on #331. When the server answer behind a snapshot
// started (`tick()` in `taskParts.ts`): the read that brought it, or the write whose answer it is,
// taken before the request, since that answer is the task as the server had it after the write
// began.
const snapshotReadAt = new Map<string, number>();
const snapshotListeners = new Set<() => void>();

// NOTE: the clock when the snapshots last went with the person signed in: a write started before it
// lays none (Codex r48 on #437).
let snapshotsClearedAt = 0;

export function clearTaskSnapshots(): void {
  snapshotsClearedAt = tick();
  snapshotReadAt.clear();
  // NOTE: and the versions this tab's saves were answered with: the next person's edit is never made
  // on a version only the previous one saw (Codex r48 on #438).
  savedVersions.clear();
  serverTasks.clear();
  if (taskSnapshots.size === 0) return;
  taskSnapshots.clear();
  for (const listener of snapshotListeners) listener();
}

// NOTE: `startedAt` is when the write that brings `task` began, checked against the person changing;
// a read brings none. `readAt` is how old the task is, kept for the counts (Codex r49 on #437).
function setSnapshot(
  taskId: string,
  task: Task,
  readAt?: number,
  startedAt: number | null = readAt ?? null,
): void {
  if (startedAt !== null && startedAt < snapshotsClearedAt) return;
  taskSnapshots.set(taskId, task);
  if (readAt === undefined) snapshotReadAt.delete(taskId);
  else snapshotReadAt.set(taskId, readAt);
  for (const listener of snapshotListeners) listener();
}

// NOTE: by task, the newest version this tab's own writes were answered with: what an edit offline
// may be made on beside the version the caller shows. A read or another tab's change reaches the
// snapshot but not this, since the caller may not have seen it (Codex r23 on #438).
// NOTE: the task as the screens show it after this tab's saves: a field save lays only its own
// fields over it, and moves its version only when the rest of its answer is what was shown, so a
// change of someone else's that a save brought along is not taken for shown by the next save
// either (Codex r36 on #438).
const savedVersions = new Map<string, Task>();

function savedVersion(taskId: string): string | undefined {
  return savedVersions.get(taskId)?.updatedAt;
}

function savedSnapshot(
  taskId: string,
  task: Task,
  startedAt: number,
  // NOTE: the fields a field save wrote: the screens merge only those from its answer, so the
  // version it was answered with is this tab's only when the rest of the answer is what this tab
  // already had. One that carries someone else's change to another field is not a version this
  // tab saw, and an edit of that field must not be made on it (Codex r34 on #438).
  wrote?: readonly string[],
  // NOTE: the task the screen showed when the save was made, when this cache held none.
  shown?: Task | null,
): void {
  // NOTE: a save started before the person changed is no one's version now (Codex r48 on #438).
  if (startedAt < snapshotsClearedAt) return;
  // NOTE: a completion, reopen or dates write queued offline lays its own fields over a newer
  // snapshot, like a queued field edit (Codex r53 on #438).
  if (isQueuedResult(task) && wrote) {
    setQueuedSnapshot(taskId, task, wrote, startedAt);
    return;
  }
  // NOTE: never the snapshot alone: a read may have moved it past what the caller shows, and a save
  // laid over a version nobody saw would let a later edit offline skip that change's conflict
  // (Codex r50 on #438).
  // NOTE: and the newer of this tab's last save and the task the caller shows: a read the screen
  // took since that save is what this one was made on (Codex r65 on #438).
  const saved = savedVersions.get(taskId);
  const before =
    shown && (!saved || shown.updatedAt > saved.updatedAt)
      ? shown
      : (saved ?? shown ?? undefined);
  setSnapshot(taskId, task, startedAt);
  noteSaved(taskId, task, before, wrote);
}

// NOTE: what a save of `wrote` leaves shown: its own fields laid over what was, and its version only
// when the rest of its answer is what was shown.
function noteSaved(
  taskId: string,
  task: Task,
  before: Task | undefined,
  wrote: readonly string[] | undefined,
): void {
  if (isQueuedResult(task) || typeof task.updatedAt !== "string") return;
  // NOTE: a write that does not say which fields it wrote is not taken for shown: the screens merge
  // a completion's fields only, and may not show the rest of its answer (Codex r37 on #438).
  if (!wrote || !before) return;
  const touched = touchedBy(wrote);
  const laid = { ...before } as unknown as Record<string, unknown>;
  for (const field of touched)
    if (field in task)
      laid[field] = (task as unknown as Record<string, unknown>)[field];
  laid.updatedAt =
    onlyWhatItWrote(before, task, wrote) && task.updatedAt > before.updatedAt
      ? task.updatedAt
      : before.updatedAt;
  savedVersions.set(taskId, laid as unknown as Task);
}

const CONTENT_FIELDS = [
  "title",
  "description",
  "priority",
  "statusId",
  "dueAt",
  "startAt",
  "allDay",
  "labels",
  "assignees",
] as const;

// NOTE: what a write of `wrote` may change besides those fields: a status rolls a recurring task's
// dates, and a date carries its whole-day flag.
function touchedBy(wrote: readonly string[]): string[] {
  // NOTE: a set's own keys (`addLabelIds`, `assigneeIds`) answer as its field (Codex r35 on #438).
  const out = wrote
    .map(taskFieldOf)
    .filter((field): field is string => field !== null);
  if (out.includes("statusId")) out.push("dueAt", "startAt", "allDay");
  if (out.includes("dueAt") || out.includes("startAt")) out.push("allDay");
  return out;
}

function sameContent(a: unknown, b: unknown): boolean {
  const ids = (v: unknown) =>
    Array.isArray(v)
      ? v
          .map((item) =>
            item && typeof item === "object" && "id" in item
              ? String((item as { id: unknown }).id)
              : JSON.stringify(item),
          )
          .sort()
          .join(",")
      : JSON.stringify(v ?? null);
  return ids(a) === ids(b);
}

// NOTE: what a completion or a reopen writes, as the panel merges it: the status and what a roll
// moves (`touchedBy`).
const COMPLETION_WRITE = ["statusId", "status", "isOpen", "doneAt"];

// NOTE: whether `after` holds what `before` held in every content field outside `fields`.
export function sameOutside(
  before: Task,
  after: Task,
  fields: readonly string[],
): boolean {
  return onlyWhatItWrote(before, after, fields);
}

function onlyWhatItWrote(
  before: Task,
  after: Task,
  wrote: readonly string[],
): boolean {
  const touched = touchedBy(wrote);
  return CONTENT_FIELDS.every(
    (field) =>
      touched.includes(field) ||
      sameContent(
        (before as unknown as Record<string, unknown>)[field],
        (after as unknown as Record<string, unknown>)[field],
      ),
  );
}

function evictSnapshot(taskId: string): void {
  savedVersions.delete(taskId);
  snapshotReadAt.delete(taskId);
  if (!taskSnapshots.delete(taskId)) return;
  for (const listener of snapshotListeners) listener();
}

// NOTE: the fresher of a snapshot and a task read elsewhere: the snapshot only when strictly newer.
// On a tie the read wins (fazer-ai/projects#55): the same `updatedAt` does not mean the same task,
// since a status can change category under it (TODO to CANCELED, `replaceStatuses`) without the
// task's own row moving, and a tie that kept the snapshot showed the old state past every reread.
// Strictly newer is still what covers the gap between a write settling and the list's reread.
// `changeDates`'s undo baseline keeps its own `>=`: there the other side is a row prop that may be
// stale, a tie means this module's own confirmed write, and a status change never moves a date.
export function fresherTask(snapshot: Task | undefined, read: Task): Task {
  return snapshot && snapshot.updatedAt > read.updatedAt ? snapshot : read;
}

// NOTE: a READ of a task, not a write, brought to a snapshot this cache already holds: how a board
// learns what another client did to a row it retains (fazer-ai/projects#49), since only this tab's
// own writes reach the cache otherwise. `null` is the task answering 404, gone or out of reach, and
// evicts it like `deleteTaskIntent` does. A read never adds an entry (nothing retains a task this
// tab never wrote) and never replaces a strictly newer one (`fresherTask`): a write of this tab
// that landed while the read was out wins over it.
export function recordTaskRead(
  taskId: string,
  read: Task | null,
  readAt?: number,
): void {
  if (read === null) {
    evictSnapshot(taskId);
    return;
  }
  const current = taskSnapshots.get(taskId);
  if (current === undefined) return;
  // NOTE: a copy read before a write this tab saw confirmed does not take back the snapshot that
  // write left, even on a tie (Codex r49 on #437).
  if (isBehindWrite(read)) return;
  // NOTE: a task from the offline copy stands for the read the copy kept, not the one that just
  // asked for it: a newer count laid over it stays (Codex r20 on #437).
  const stamp = copyReadStamp(read) ?? readAt;
  // NOTE: fazer-ai/projects#499. On a tie, a snapshot from an answer sent after this one stays: a
  // write's answer is built before a read of its version that lands while it is on its way, and a
  // comment posted meanwhile changes the count without the version.
  if (
    stamp !== undefined &&
    read.updatedAt === current.updatedAt &&
    getTaskSnapshotReadAt(taskId) > stamp
  ) {
    // NOTE: still with every write waiting laid over it: a read from the copy brings another tab's
    // edit queued since, and dates only the answer under it (Codex r5 on #514).
    const laid = withQueued(current);
    if (
      Object.keys(laid).some(
        (field) =>
          !sameContent(
            (laid as unknown as Record<string, unknown>)[field],
            (current as unknown as Record<string, unknown>)[field],
          ),
      )
    )
      setSnapshot(taskId, laid, getTaskSnapshotReadAt(taskId), null);
    return;
  }
  const next = fresherTask(current, read);
  if (next !== current) setSnapshot(taskId, next, stamp, null);
}

// NOTE: the snapshots are the person's whose store it is: another tab signing someone else in
// changes it without this tab's sign-in hearing of it, and the queue must not build the next
// person's edit on them (Codex r87 on #438).
onOfflineIdentity(() => clearTaskSnapshots());
// NOTE: a write under one of a task's ids waits for those still on their way under the others: the
// real id and the temporary one it was created offline with (Codex r102 and r103 on #438).
setKeyAliases(otherIdsOf);

// NOTE: the queue builds what an edit offline shows from the freshest task this tab knows, the
// snapshot included (Codex r54 on #438).
setKnownTask(
  (id) =>
    taskSnapshots.get(id) as unknown as Record<string, unknown> | undefined,
);

// NOTE: the last task the queue had from the server, by id, without the writes waiting laid over:
// what a snapshot goes back to when one of those writes is refused or dropped.
const serverTasks = new Map<string, Task>();

// NOTE: a write refused or dropped with no task of the server's in hand: the snapshot built on that
// task with the writes waiting laid over is built again with only those still waiting, unless a
// read newer than that task replaced it since (Codex r68 on #438).
function relayQueued(taskId: string) {
  const base = serverTasks.get(taskId);
  const current = taskSnapshots.get(taskId);
  if (!current) return;
  // NOTE: with no task of the server's to go back to, or a snapshot newer than it (a read, which the
  // queue laid its writes over too), the snapshot that may hold the refused write goes, and the
  // screens show their own reads (Codex r70 and r71 on #438).
  if (!base || current.updatedAt > base.updatedAt) {
    evictSnapshot(taskId);
    return;
  }
  setSnapshot(taskId, withQueued(base), undefined, null);
}

// NOTE: fazer-ai/projects#434. A queued write that replayed, or that the person dropped to keep the
// server's version: the snapshot takes the task as the server has it, so the value refused here does
// not stay on screen (Codex r1 on #438).
onServerTask((task, origin, wrote, taskId, startedAt) => {
  if (!task || typeof task.id !== "string") {
    if (taskId !== undefined) relayQueued(realIdOf(taskId));
    return;
  }
  const before = taskSnapshots.get(task.id);
  // NOTE: a replayed write's task is rebuilt by the server, as of now, so it replaces the snapshot
  // like any answer (fazer-ai/projects#476).
  serverTasks.set(task.id, task as unknown as Task);
  const answer = withQueued(task as unknown as Task);
  // NOTE: fazer-ai/projects#499. A read of the same version sent after this attempt keeps what it
  // brought (a count a comment changed meanwhile), but not this write's own fields: that read had
  // the write laid over it while it waited, and its answer is what the server made of them (Codex r1
  // on #514). A write that does not say which fields it wrote leaves the answer whole.
  const readAt = getTaskSnapshotReadAt(task.id);
  if (
    before !== undefined &&
    startedAt !== undefined &&
    before.updatedAt === answer.updatedAt &&
    readAt > startedAt
  ) {
    if (!wrote) setSnapshot(task.id, answer, startedAt, null);
    else {
      const laid = { ...before } as unknown as Record<string, unknown>;
      // NOTE: the fields the queue laid over that read (`writtenFields`: a status brings its
      // category and completion) and the dates a roll moves (`touchedBy`) (Codex r2 on #514).
      for (const field of new Set([
        ...writtenFields(wrote),
        ...touchedBy(wrote),
      ]))
        if (field in answer)
          laid[field] = (answer as unknown as Record<string, unknown>)[field];
      // NOTE: and every write still waiting over it, another tab's queued since that read included
      // (Codex r4 on #514).
      setSnapshot(task.id, withQueued(laid as unknown as Task), readAt, null);
    }
  } else recordTaskRead(task.id, answer, startedAt);
  // NOTE: a write of this tab that replayed is one of its saves (Codex r26 on #438).
  // NOTE: by the same rule as a save made online: only its own fields, and its version only when
  // the rest of its answer is what was shown (Codex r38 on #438).
  if (origin === "saved")
    noteSaved(
      task.id,
      task as unknown as Task,
      savedVersions.get(task.id) ?? before,
      wrote,
    );
});

// NOTE: `undefined` for a task this cache never saw a write for (never rolled, so no board retains
// it), or one `evictSnapshot` already dropped (deleted, round 42 review).
export function getTaskSnapshot(taskId: string): Task | undefined {
  return taskSnapshots.get(taskId);
}

// NOTE: when the server answer behind a task's snapshot started, `-Infinity` with no snapshot.
export function getTaskSnapshotReadAt(taskId: string): number {
  return snapshotReadAt.get(taskId) ?? Number.NEGATIVE_INFINITY;
}

export function useTaskSnapshot(taskId: string): Task | undefined {
  return useSyncExternalStore(
    (onChange) => {
      snapshotListeners.add(onChange);
      return () => snapshotListeners.delete(onChange);
    },
    () => taskSnapshots.get(taskId),
    () => undefined,
  );
}

// Completes `updatedAt` (the occurrence shown when the call was made). A duplicate completion of
// the SAME occurrence -- this caller's own retry of a lost response, or a second caller (a row and
// the same task's open panel) racing this one -- is the server's to recognize (docs/recurrence.md:
// keyed on the recurrence rule's `rollSeq`, not on anything this module remembers), except for the
// genuinely concurrent case, which `fuse` still folds into one request below. No key survives past
// this call's own response (round 38 review, team decision): a retry after a failure mints its own
// fresh key, and the caller (`useTaskActions.complete`) rereads the task from the server before
// allowing another action, so a completion that actually committed despite a lost response shows up
// as its real, rolled state instead of being retried blind. `occurrence` (round 39 review, team
// decision, renamed round 40) is the SECOND, independent half of that same fix: `TaskRow`'s checkbox
// re-enables before a failed complete's own reread lands, so a second, genuinely SEQUENTIAL click
// can reach the server before this task's row anywhere on screen shows anything different -- a fresh
// key (this round's own fix) stops the ledger from replaying a stale response, but says nothing about
// whether the OCCURRENCE being completed is still the one on screen. Sent as-is (the caller's own
// `occurrenceIdentity(task)`, `null` included): the server refuses to roll again once it no longer
// matches the task's actual current occurrence, answering with the real state instead.
export function completeOccurrence(
  taskId: string,
  updatedAt: string,
  occurrence?: string | null,
): Promise<CompleteResult> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  const actionId = `complete:${taskId}:${updatedAt}`;
  return withBusy(taskId, () =>
    fuse(taskId, actionId, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const result = await apiCompleteTask(taskId, newKey(), occurrence);
        savedSnapshot(taskId, result.task, startedAt, COMPLETION_WRITE);
        return result;
      }),
    ),
  );
}

// Reopens the task: undoes its last roll, or throws (the caller shows the server's own message) when
// there is nothing eligible -- no completion yet, a date changed since the roll, or (given
// `undoCompletionId`) that completion is no longer the last one -- which the server answers as a 422
// (docs/recurrence.md). Used for BOTH a live "Reopen" click (no
// `undoCompletionId`: reopen whatever roll is last, same as always) and a completion toast's own
// Undo (`undoCompletionId`: the `completionId` THAT toast's own `completeOccurrence` call answered
// with, round 35 review finding 2). The server checks the completion identity, not this module: two
// toasts for two different completions of the same task each carry their own id, so undoing one
// never touches the other's roll, and a stale toast for a completion someone else already undid is
// refused instead of guessing at whatever roll happens to be last now.
// No key survives past this call's own response either (round 38 review, team decision): the
// caller (`useTaskActions.reopen`, `TaskPanelBody.toggleDone`) rereads the task on failure before
// allowing another action.
export function reopenTask(
  taskId: string,
  undoCompletionId?: string,
): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  const actionId = `reopen:${taskId}:${undoCompletionId ?? "any"}`;
  return withBusy(taskId, () =>
    fuse(taskId, actionId, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const result = await apiReopenTask(taskId, newKey(), undoCompletionId);
        savedSnapshot(taskId, result, startedAt, COMPLETION_WRITE);
        return result;
      }),
    ),
  );
}

// An ordinary field PATCH (title, description, priority, status, assignees, labels, or a dates edit
// from `TaskDatesField`): no occurrence lock, just the shared queue and content-based fusion, so two
// callers issuing the EXACT same patch (the common case is a `TaskDatesField` re-sending its own
// commit while a slow response is still in flight) share one request instead of two. A `statusId`
// PATCH that rolls a recurring task into DONE goes through here too now (round 35): the same
// completion service path on the server handles it (docs/recurrence.md: "every way into DONE...
// rolls a recurring task through one service path"), so there is no separate client-side guard left
// to keep it in its own function for.
//
// Refreshes `taskSnapshots` from every successful response, not just a dedicated date write (round
// 33 review): `changeDates`'s own undo baseline (below) reconciles the cache against whatever `task`
// prop the CALLER happens to have, and a still-stale row (its own reread slow or in flight) loses a
// panel save this cache never learned about -- postponing from that row then computes "before" from
// the date the panel edit REPLACED, not the one it actually set, so Undo overwrites a save that
// already succeeded. Every OTHER field this function patches leaves the dates unchanged, so setting
// the cache from the full response either updates it correctly or is a no-op against the same values
// it already held.
// No retained key here either (round 38 review, team decision item 1): unlike complete/reopen, an
// ordinary or `statusId` field PATCH does not even need the reread-on-failure fallback, because
// resending the exact same field values is idempotent by nature -- a repeat write changes nothing,
// whether or not the first attempt's response ever arrived. Every attempt mints its own fresh key.
// NOTE: Codex r1 on #377. The one PATCH of a task, fused on what it sends: the board's drop and the
// panel's status field can send the same `{ statusId, occurrence }`, which is one request, and each
// caller reads the raw answer in its own shape (`patchFields` the task, `completeWithStatus`
// `/complete`'s). Fusing each caller's own shape let whichever went first answer both. The snapshot
// keeps the task alone, without a completion's `completionId` or `rolled`.
// NOTE: the newer of the version the caller shows and the one this tab's own saves were answered
// with: a field save merges its fields, not its `updatedAt`, so the panel's task can lag behind its
// own save (Codex r19 on #438).
export function newestVersion(
  shown: string | undefined,
  saved: string | undefined,
): string | undefined {
  if (shown === undefined) return saved;
  if (saved === undefined) return shown;
  return saved > shown ? saved : shown;
}

// NOTE: the task as the screen showed it, from this device's copy, when that copy is the version
// the caller shows: what a save's answer is compared with (Codex r34 on #438).
async function shownTask(
  taskId: string,
  madeOn: string | undefined,
): Promise<Task | null> {
  if (madeOn === undefined) return null;
  // NOTE: the snapshot when it is the version the caller shows, the copy kept when that is.
  const snapshot = taskSnapshots.get(taskId);
  if (snapshot) return snapshot.updatedAt === madeOn ? snapshot : null;
  const kept = await readCachedJson<Task>(
    "GET",
    `/api/v1/tasks/${taskId}`,
  ).catch(() => null);
  return kept?.updatedAt === madeOn ? kept : null;
}

type PatchAnswer = Task & {
  completionId?: string;
  rolled?: CompleteResult["rolled"];
};
// NOTE: the version a caller holding a task's temporary id shows is this device's own, from before
// the task was on the server: once its create replayed, the queue takes the create's answer instead
// (Codex r93 and r94 on #438).
function madeOnServer(
  taskId: string,
  madeOn: string | undefined,
): string | undefined {
  return isTemporaryId(taskId) && realIdOf(taskId) !== taskId
    ? undefined
    : madeOn;
}

// NOTE: who the write was made by, taken when it was submitted, before any wait (the task read from
// the copy, the writes ahead on this task): it is neither sent nor queued once someone else is signed
// in, another tab's sign-in included (Codex r95 on #438).
export function submittedBy(): () => void {
  const user = offlineUser();
  const identity = offlineIdentity();
  return () => {
    if (offlineUser() !== user || offlineIdentity() !== identity)
      throw new Error("someone else signed in before this write was sent");
  };
}

function sendPatch(
  taskId: string,
  patch: TaskPatch,
  idempotencyKey?: string,
  madeOn?: string,
): Promise<PatchAnswer> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  const stillMadeBy = submittedBy();
  madeOn = madeOnServer(taskId, madeOn);
  taskId = realIdOf(taskId);
  const actionId = `patch:${taskId}:${idempotencyKey ?? JSON.stringify(patch)}`;
  return withBusy(taskId, () =>
    fuse(taskId, actionId, () =>
      enqueueForTask(taskId, async () => {
        const key = idempotencyKey ?? newKey();
        const shown = await shownTask(taskId, madeOn);
        const startedAt = tick();
        stillMadeBy();
        // NOTE: the version this tab shows, which an edit queued offline is made on (Codex r13 on
        // #438).
        const answer = (await apiPatchTask(
          taskId,
          patch,
          key,
          newestVersion(madeOn, savedVersion(taskId)),
        )) as PatchAnswer;
        const { completionId: _completion, rolled: _rolled, ...task } = answer;
        // NOTE: the queue's answer is a write kept here, not one the server saved.
        if (isQueuedResult(answer))
          setQueuedSnapshot(taskId, task, Object.keys(patch), startedAt);
        else savedSnapshot(taskId, task, startedAt, Object.keys(patch), shown);
        return answer;
      }),
    ),
  );
}

// NOTE: a write queued offline is answered from the copy kept, which may be older than the snapshot
// a confirmed save left: its own fields go over the snapshot then, which keeps its version, instead
// of the copy taking back the save (Codex r52 on #438).
// NOTE: fazer-ai/projects#499. A write the queue answered was read by no one: the snapshot it leaves
// is as old as the answer it was laid over, the kept copy's or the newer snapshot's, so a replay's
// answer of the same version still brings what changed since (Codex r3 on #514).
function setQueuedSnapshot(
  taskId: string,
  task: Task,
  wrote: readonly string[],
  startedAt: number,
): void {
  // NOTE: over a snapshot of its version or newer, the write lays its own fields and the snapshot keeps
  // the rest and its stamp; the queue's answer is a new object, with no stamp of its own (Codex r4
  // and r5 on #514). Over an older one, or none, it stands for the copy it was built on.
  const current = taskSnapshots.get(taskId);
  const over = current !== undefined && current.updatedAt >= task.updatedAt;
  // NOTE: with every write waiting laid over it again, another tab's queued since the snapshot
  // included (Codex r6 on #514).
  setSnapshot(
    taskId,
    over ? withQueued(overNewer(taskId, task, wrote, true)) : task,
    over ? snapshotReadAt.get(taskId) : copyReadStamp(task),
    startedAt,
  );
}

function overNewer(
  taskId: string,
  task: Task,
  wrote: readonly string[],
  // NOTE: over a snapshot of the same version too (`setQueuedSnapshot`).
  orSame = false,
): Task {
  const current = taskSnapshots.get(taskId);
  if (
    !current ||
    !(
      current.updatedAt > task.updatedAt ||
      (orSame && current.updatedAt === task.updatedAt)
    )
  )
    return task;
  const laid = { ...task, ...current } as unknown as Record<string, unknown>;
  // NOTE: the fields the write sets, with what goes along with them (Codex r72 on #438), and no more:
  // a status write does not carry the dates, which only the server's roll moves (Codex r54 on #438).
  for (const field of writtenFields(wrote))
    if (field in task)
      laid[field] = (task as unknown as Record<string, unknown>)[field];
  return laid as unknown as Task;
}

// NOTE: `madeOn`, the `updatedAt` of the task the caller shows: an edit queued offline is made on
// it, not on a newer copy another tab kept (Codex r13 and r14 on #438).
export async function patchFields(
  taskId: string,
  patch: TaskPatch,
  idempotencyKey?: string,
  madeOn?: string,
): Promise<Task> {
  return sendPatch(taskId, patch, idempotencyKey, madeOn);
}

// NOTE: fazer-ai/projects#454. One box of the description, on the task's queue like every other write,
// so two quick ticks reach the server in the order they were clicked; each names the item as the
// markdown had it after the ticks before it. Its own key, dead with the answer.
export async function toggleDescriptionCheckbox(
  taskId: string,
  toggle: ChecklistToggle,
): Promise<Task> {
  return withBusy(taskId, () =>
    enqueueForTask(taskId, async () => {
      const startedAt = tick();
      const task = await apiToggleTaskCheckbox(taskId, toggle, newKey());
      setSnapshot(taskId, task, startedAt);
      return task;
    }),
  );
}

// NOTE: fazer-ai/projects#272. The status field closing an open task: a PATCH of `statusId` into a
// DONE status, which the server completes (or rolls) through the same path as `/complete`, on the
// same queue and with the same fusion as any other field PATCH, answered in `/complete`'s shape so
// `useTaskActions` follows it with the same toast, Undo and reread. `occurrence` binds it to the
// occurrence on screen, as `completeOccurrence` does.
export async function completeWithStatus(
  taskId: string,
  statusId: string,
  occurrence: string | null,
  // NOTE: the `updatedAt` of the task on screen, as `patchFields` takes it (Codex r15 on #438).
  madeOn?: string,
): Promise<CompleteResult> {
  const answer = await sendPatch(
    taskId,
    { statusId, occurrence },
    undefined,
    madeOn,
  );
  const { completionId, rolled, ...task } = answer;
  if (isQueuedResult(answer)) markQueuedResult(task);
  return { task, rolled: rolled ?? null, completionId };
}

// NOTE: evicts the snapshot cache too (round 42 review): nothing else ever tells that cache the
// task is gone.
export function deleteTaskIntent(taskId: string): Promise<void> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    enqueueForTask(taskId, async () => {
      await apiDeleteTask(taskId);
      evictSnapshot(taskId);
    }),
  );
}

// --- dates: postpone/setDueDate from a row's quick-pick, with the undo baseline reconciliation
// rounds 27/28 built (see the NOTE on `changeDates` itself) ----------------------------------------

// NOTE: the value a date field had, in a form a PATCH takes back as the same thing: a whole day as
// its calendar date in the task's zone (an ISO instant would turn it into an exact time), an exact
// time as the instant it was.
export function restorableDate(
  task: Pick<Task, "allDay" | "timezone">,
  value: string | null,
): string | null {
  if (value === null) return null;
  return task.allDay ? calendarDateIn(value, task.timezone) : value;
}

export interface DateChangeResult {
  before: TaskPatch;
}

// NOTE: the "before" values are computed INSIDE the queued action, from `taskSnapshots` (the
// previous write's own confirmed result), not synchronously from the `task` argument: choosing
// Today and then Tomorrow before either response arrives must have the SECOND undo restore what the
// FIRST write actually set, not the original task both calls were issued against (round 27 review).
//
// NOTE: whichever of the cache and the `task` argument is actually more recent wins (round 28
// review): the cached baseline when it is a still-pending write of this SAME task's the `task`
// argument has not caught up to yet, or the fresh `task` argument itself when it reflects a later
// edit (a live reread, another caller, another client) the cache does not know about.
export function changeDates(
  task: Task,
  patch: TaskPatch,
): Promise<DateChangeResult> {
  const stillMadeBy = submittedBy();
  const taskId = realIdOf(task.id);
  return withBusy(taskId, () =>
    fuse(
      taskId,
      `dates:${taskId}:${task.updatedAt}:${JSON.stringify(patch)}`,
      () =>
        enqueueForTask(taskId, async () => {
          const cached = taskSnapshots.get(taskId);
          const baseline =
            cached && cached.updatedAt >= task.updatedAt ? cached : task;
          const before: TaskPatch = {};
          if ("dueAt" in patch) {
            before.dueAt = restorableDate(baseline, baseline.dueAt);
          }
          if ("startAt" in patch) {
            before.startAt = restorableDate(baseline, baseline.startAt);
          }
          const startedAt = tick();
          // NOTE: the version the row showed, or this tab's own later save: a newer snapshot only a
          // read brought is the Undo baseline, never what the edit says it was made on (Codex r31 on
          // #438).
          stillMadeBy();
          const response = await apiPatchTask(
            taskId,
            patch,
            undefined,
            newestVersion(
              madeOnServer(task.id, task.updatedAt),
              savedVersion(taskId),
            ),
          );
          // NOTE: the row's task is the one it showed (Codex r35 on #438): the task the caller shows, not a
          // newer snapshot only a read brought, which stays the Undo baseline (Codex r59 on #438).
          savedSnapshot(taskId, response, startedAt, Object.keys(patch), task);
          return { before };
        }),
    ),
  );
}

export function undoDates(taskId: string, before: TaskPatch): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    enqueueForTask(taskId, async () => {
      const startedAt = tick();
      const response = await apiPatchTask(taskId, before);
      savedSnapshot(taskId, response, startedAt, Object.keys(before));
      return response;
    }),
  );
}

// --- recurrence -----------------------------------------------------------------------------------
// NOTE: the recurrence routes answer the rule, not the task, so the snapshot of a task this cache
// already holds takes the rule it now has (fazer-ai/projects#52); one it does not hold is left
// alone, since a rule is not a whole task to start one from.
function setSnapshotRecurrence(
  taskId: string,
  recurrence: Task["recurrence"],
  startedAt: number,
): void {
  const cached = taskSnapshots.get(taskId);
  // NOTE: the rest of the task, its comment count included, is as old as the answer it came from.
  if (cached)
    setSnapshot(
      taskId,
      { ...cached, recurrence },
      snapshotReadAt.get(taskId),
      startedAt,
    );
}

export function setTaskRecurrence(
  taskId: string,
  spec: string,
): Promise<RecurrenceWithNext> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `recurrence-set:${taskId}:${spec}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const result = await apiSetRecurrence(taskId, spec);
        const { next: _next, ...rule } = result;
        setSnapshotRecurrence(taskId, rule, startedAt);
        return result;
      }),
    ),
  );
}

export function removeTaskRecurrence(taskId: string): Promise<void> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `recurrence-remove:${taskId}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        await apiRemoveRecurrence(taskId);
        setSnapshotRecurrence(taskId, null, startedAt);
      }),
    ),
  );
}

// --- move -------------------------------------------------------------------------------------
// NOTE: the moved task goes in the snapshot like every other write's answer (fazer-ai/projects#52):
// a rolled row kept past the view's reads is drawn from it, and kept the old project, and the Move
// dialog opened from that row took the old project as current.
export function moveTaskTo(taskId: string, projectId: string): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `move:${taskId}:${projectId}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const response = await apiMoveTask(taskId, projectId);
        savedSnapshot(taskId, response, startedAt);
        return response;
      }),
    ),
  );
}

// --- merge ------------------------------------------------------------------------------------
// NOTE: fazer-ai/projects#1341. A merge copies what the server has, so it goes behind the writes of
// both tasks, and is not sent while one of them has a write waiting on this device: a passage deleted
// from the source offline would be copied into the target and stay there. Nor while the server refused
// an edit of one of them and the person has not decided on it, for the same reason. Asked of the queue
// as it is kept, since another tab may hold a write this one has not loaded.
async function nothingHeld(taskIds: readonly string[]): Promise<void> {
  await refreshQueue();
  if (queueUnreadable())
    throw new MergeNotSentError({ why: "queueUnreadable" });
  const [held] = holdsOf(taskIds);
  if (held) throw new MergeNotSentError(held);
}

export type MergeHold = { why: "waiting" | "refused"; taskId: string };

// NOTE: fazer-ai/projects#1677. What was on its way for these tasks when the merge was asked for: an
// edit that failed is not on the server, and the merge would copy the text from before it. The screen
// takes it when the person chooses or merges, and passes it to every check it makes on its own after
// that, so a failure is only let go once they ask again.
export type WritesAhead = (taskIds: readonly string[]) => Promise<void>;

export function writesAhead(taskIds: readonly string[]): WritesAhead {
  const ahead = taskIds.map((taskId) => ({
    taskId,
    failed: anyAheadFails(taskId),
  }));
  return async (asked) => {
    for (const { taskId, failed } of ahead)
      if (asked.includes(taskId) && (await failed))
        throw new MergeNotSentError({ why: "editFailed", taskId });
  };
}

function holdsOf(taskIds: readonly string[]): MergeHold[] {
  return taskIds.flatMap((taskId): MergeHold[] =>
    hasPendingWrites(taskId)
      ? [{ why: "waiting", taskId }]
      : hasRefusedEdits(taskId)
        ? [{ why: "refused", taskId }]
        : [],
  );
}

export async function previewTaskMerge(
  id: string,
  intoId: string,
  asked?: WritesAhead,
): Promise<MergePreview> {
  const ahead = writesAhead([id, intoId]);
  await Promise.all([settledFor(id), settledFor(intoId)]);
  await nothingHeld([id, intoId]);
  await asked?.([id, intoId]);
  await ahead([id, intoId]);
  return apiPreviewMerge(id, intoId);
}

export function mergeTaskInto(
  id: string,
  intoId: string,
  // NOTE: `stillMadeBy` is asked again once the wait is over (`submittedBy`).
  {
    confirmAudience,
    stillMadeBy,
    asked,
  }: {
    confirmAudience?: string;
    stillMadeBy: () => void;
    asked?: WritesAhead;
  },
): Promise<MergeResult> {
  const ahead = writesAhead([id, intoId]);
  return withBusy(id, () =>
    withBusy(intoId, () =>
      enqueueForTasks([id, intoId], async () => {
        await nothingHeld([id, intoId]);
        try {
          stillMadeBy();
        } catch {
          throw new MergeNotSentError({ why: "otherPerson" });
        }
        await asked?.([id, intoId]);
        await ahead([id, intoId]);
        // NOTE: the answer is not kept as the target's snapshot: an edit begun on its text from before
        // the merge would then be saved over the merged one with no conflict.
        return apiMergeTask(id, intoId, { confirmAudience });
      }),
    ),
  );
}

// NOTE: what holds a merge of these tasks on this device now, for the screen that would merge them.
export function useMergeHolds(taskIds: readonly string[]): MergeHold[] {
  useQueuedWrites();
  return holdsOf(taskIds);
}

// --- reorder ----------------------------------------------------------------------------------
// NOTE: a position-only reorder names several tasks and no single one owns it, so it queues per
// PROJECT (a reorder never spans two, see `planDrop`), on the same promise chains as the per-task
// writes above, keyed so no task id can collide with it. Two drags made before the first `/reorder`
// answered used to go out at once, and when the later one reached the server first the older order
// landed after it and replaced the reader's last choice (fazer-ai/projects#54). Queued, the second is
// sent once the first has settled, success or failure, and the server applies them in the order the
// reader made them. No busy signal: a second drag is the reader's next intent, not a conflict.
// NOTE: fazer-ai/projects#260. The four writes of a review request are writes to the task: an
// approval completes it (and rolls it when it recurs), and the other three change what every row
// and panel of the task shows. So they take the same queue and the same busy signal as the rest of
// this module, and nothing else may call the raw ones of `lib/reviews.ts` (fenced in
// `tests/client/lib/taskMutations-fence.test.ts`). Sent on its own, an approval could overtake a
// date PATCH still in flight: the task would roll, and the late PATCH would land on the dates of
// the next occurrence.
// NOTE: the three answers carry the `review.id` the screen showed when the answer was asked for,
// which the queue may only send later: the server refuses it if the task's request is another one
// by then (Codex r5 on fazer-ai/projects#262).
export function requestTaskReview(
  taskId: string,
  approverId: string,
  onApprove: ReviewOnApprove,
  note?: string,
): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `review-request:${taskId}:${approverId}:${onApprove}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const task = await apiRequestReview(
          taskId,
          approverId,
          onApprove,
          note,
        );
        savedSnapshot(taskId, task, startedAt);
        return task;
      }),
    ),
  );
}

export function cancelTaskReview(
  taskId: string,
  reviewId: string,
): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `review-cancel:${taskId}:${reviewId}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const task = await apiCancelReview(taskId, reviewId);
        savedSnapshot(taskId, task, startedAt);
        return task;
      }),
    ),
  );
}

// NOTE: "Cobrar" writes nothing a task reads as, and still goes through the task's queue: a nudge
// asked while the request is being cancelled or answered leaves after it, and is refused by the
// API for what the task then is, not sent ahead of it.
export function nudgeTaskReview(
  taskId: string,
  reviewId: string,
): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `review-nudge:${taskId}:${reviewId}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const task = await apiNudgeReview(taskId, reviewId);
        savedSnapshot(taskId, task, startedAt);
        return task;
      }),
    ),
  );
}

export function approveTaskReview(
  taskId: string,
  reviewId: string,
): Promise<ReviewApproval> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `review-approve:${taskId}:${reviewId}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const result = await apiApproveReview(taskId, reviewId);
        savedSnapshot(taskId, result.task, startedAt);
        return result;
      }),
    ),
  );
}

export function requestTaskReviewChanges(
  taskId: string,
  reviewId: string,
  comment: string,
): Promise<Task> {
  // NOTE: one key per task, whichever id the caller holds: a row kept under a task's temporary id
  // and the panel under its real one write in turn, not at once (Codex r44 on #438).
  taskId = realIdOf(taskId);
  return withBusy(taskId, () =>
    fuse(taskId, `review-changes:${taskId}:${reviewId}:${comment}`, () =>
      enqueueForTask(taskId, async () => {
        const startedAt = tick();
        const result = await apiRequestReviewChanges(taskId, reviewId, comment);
        savedSnapshot(taskId, result.task, startedAt);
        return result.task;
      }),
    ),
  );
}

const reorderKey = (projectId: string) => `reorder:project:${projectId}`;

// NOTE: a queued reorder was planned on the order the screen showed, which included every reorder
// still pending ahead of it. When one of those fails, the server never took that order, and the
// block `/reorder` places where its earliest id sits lands somewhere the reader never put it (the
// verifier on #150: C dropped on top ended in the middle). So it is queued with
// `enqueueUnlessAheadFails`: not sent when a reorder ahead of it did not go through, failing with
// `AheadFailedError` instead, and the drop rereads the board and says so rather than guessing at an
// intent the server cannot apply. A drop made after the failure settled plans on the order put back,
// and goes out.
export function reorderInProject(
  projectId: string,
  ids: string[],
): Promise<unknown> {
  return enqueueUnlessAheadFails(reorderKey(projectId), () =>
    reorderTasks(ids),
  );
}

// NOTE: a read of tasks in the manual order goes out only once no reorder is on its way, in any
// project. A read that crossed one (a focus or a live event's reread, or an earlier drop's once a
// drag made after it had queued another reorder) answered with the order from before it and showed
// the board back in that order until the reorder landed (#150). A read already on its way when a
// drop is made needs nothing here: the drop's optimistic `setData` discards its answer.
export async function readAfterReorders<T>(read: () => Promise<T>): Promise<T> {
  await pendingSettled("reorder:");
  return read();
}

// NOTE: test-only, see the NOTE on `resetTaskWriteQueueForTests` in `taskWriteQueue.ts`. Clears the
// snapshot cache too, or a test resetting only the queue would leave one wedging a LATER test's
// date-undo baseline, or a row's display, for the same task id.
export function resetTaskMutationsForTests(): void {
  snapshotReadAt.clear();
  resetTaskWriteQueueForTests();
  busyCounts.clear();
  taskSnapshots.clear();
  savedVersions.clear();
  serverTasks.clear();
  snapshotListeners.clear();
}
