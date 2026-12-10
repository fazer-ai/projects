// NOTE: fazer-ai/projects#297, Codex r1 on #312. A task panel skips reading a task's comments,
// files or history when the task counts none. That count is only as new as the read of the task
// that brought it, so a part that changed after that read started (this tab's own comment, an
// upload's event, a completion's event) is read whatever the count says. One clock for the tab:
// `tick()` stamps when a read of the task starts, `partChanged` when a part changed, and a zero is
// trusted only when it was read after the part's last change.

//
// Codex r4 on #312: the zero must also come from the task's latest read that settled, and that read
// must have succeeded. A failed reread could not confirm it, and a completion made elsewhere with no
// event stamps nothing here, so after a failure the sections read their part as before.
// A reread still out leaves the last verdict standing until it settles; a failure is announced
// (`useTaskReadVerdicts`) so a section that skipped its read reads it then.

import { useSyncExternalStore } from "react";

export type TaskPart = "comments" | "attachments" | "completions";

let clock = 0;
const changedAt = new Map<string, number>();
// NOTE: per task, the start of its latest read, and of the latest one that settled, either way.
const latestRead = new Map<string, number>();
// NOTE: and whether that read's counts can be trusted: a failure, or a task answered from the
// offline copy, settles the read without making its zeros current (Codex r8 on #437).
const lastSettled = new Map<string, { at: number; ok: boolean }>();
const listeners = new Set<() => void>();
let failures = 0;

const keyOf = (taskId: string, part: TaskPart) => `${taskId}:${part}`;

// NOTE: the clock as it reads now, without moving it: the offline copy keeps it with what it saves,
// so an answer read back from the copy carries the stamp of the read that brought it (Codex r18 on
// #437).
export function clockNow(): number {
  return clock;
}

export function tick(): number {
  clock += 1;
  return clock;
}

// NOTE: the panel's read of a task: `taskReadStarted` when it is sent (its stamp is the `asOf` the
// task it brings travels with), `taskReadSettled` when it ends. Only the latest one started counts;
// one a newer read replaced settles nothing.
export function taskReadStarted(taskId: string): number {
  const at = tick();
  latestRead.set(taskId, at);
  return at;
}

export function taskReadSettled(taskId: string, at: number, ok: boolean): void {
  if (latestRead.get(taskId) !== at) return;
  lastSettled.set(taskId, { at, ok });
  if (ok) return;
  failures += 1;
  for (const listener of listeners) listener();
}

// NOTE: renders again whenever a task read fails, so a section that passed over its part on a zero
// that read was to confirm reads it.
export function useTaskReadVerdicts(): number {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => failures,
    () => 0,
  );
}

export function partChanged(taskId: string, part: TaskPart): void {
  changedAt.set(keyOf(taskId, part), tick());
}

// NOTE: the one way a write of this tab that can raise a part's count is sent: the API functions
// that post a comment (`postComment`, `requestReviewChanges`), add a file (`uploadAttachment`,
// `restoreAttachment`) or record a completion (`completeTask`, `approveReview`) wrap their request in
// it, so no caller can forget it; a status change goes through `changingPartUnlessAnswered` below.
// The part is marked once the write settles, either way: a write whose answer was lost may still
// have landed. A write that can only lower a count (a delete, a removal, a reopen) is not marked: a
// stale count above the real one only costs a read.
export async function changingPart<T>(
  taskId: string,
  part: TaskPart,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } finally {
    partChanged(taskId, part);
  }
}

// NOTE: for a write whose answer carries the part's count after it, the server's own (a status
// change's task, which the panel merges with `completionsCount`): only a write that got no answer is
// marked, since it may still have landed. An answered one leaves the count to its answer, and every
// status change marking the history cost a read of it on each change, most recording no completion
// (the verifier on #312: 36 history reads in a 30-panel walk).
export async function changingPartUnlessAnswered<T>(
  taskId: string,
  part: TaskPart,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    partChanged(taskId, part);
    throw error;
  }
}

// NOTE: whether a count of this part, read by a read of the task that started at `asOf`, can be
// trusted: that read is the task's latest one to settle, it succeeded, and it is newer than anything
// this tab did or heard for the part. Without `asOf` (a caller that has no read of the task) nothing
// is known.
export function countIsCurrent(
  taskId: string,
  part: TaskPart,
  asOf: number | undefined,
): boolean {
  // NOTE: a task on screen came from a read that succeeded, so the latest read to settle being that
  // one says both that it succeeded and that no later one failed or was discarded.
  const settled = lastSettled.get(taskId);
  return (
    asOf !== undefined &&
    settled?.at === asOf &&
    settled.ok &&
    asOf > (changedAt.get(keyOf(taskId, part)) ?? 0)
  );
}

export function resetTaskPartsForTests(): void {
  changedAt.clear();
  latestRead.clear();
  lastSettled.clear();
}
