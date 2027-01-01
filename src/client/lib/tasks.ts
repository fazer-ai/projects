import { api } from "@/client/lib/api";
import { LINK_KIND_FROM_OTHER_SIDE } from "@/client/lib/linkKinds";
import {
  noteCommentWithoutAccess,
  noteTaskWithoutAccess,
} from "@/client/lib/noAccess";
import { offlineUser } from "@/client/lib/offlineCache";
import {
  frozenDates,
  hasPendingProjectComments,
  hasPendingWrites,
  isOfflineFailure,
  isTemporaryId,
  offlineIdentity,
  queueComment,
  queueComplete,
  queueCreate,
  queuePatch,
  queueReopen,
  queueReply,
  queueUnreadable,
  realCommentIdOf,
  realIdOf,
  refreshQueue,
} from "@/client/lib/offlineQueue";
import { postedSession } from "@/client/lib/postedComments";
import type { ChecklistToggle } from "@/shared/checklist";
import type { FilterNode } from "@/shared/filter-dsl";

// The client's side of the task API: types derived from the Eden treaty (docs/eden-treaty.md) and
// the writes, each with an `Idempotency-Key` minted for the user action it performs. Nothing here
// decides a business rule: which tasks are in a view, what "open" means and which day "tomorrow"
// is all come from the API.

// NOTE: The `{ error }` member of every `/api/v1` success type comes from the auth macro, which can
// answer before the handler; a 2xx never carries it.
type Ok<T> = Exclude<NonNullable<T>, { error: string }>;
type DataOf<F extends (...args: never[]) => Promise<{ data: unknown }>> = Ok<
  Awaited<ReturnType<F>>["data"]
>;

type TaskRoute = ReturnType<typeof api.api.v1.tasks>;

export type Task = DataOf<TaskRoute["get"]>;
export type TodayView = DataOf<typeof api.api.v1.views.today.get>;
export type TodayTask = TodayView["today"][number];
export type TaskReason = TodayTask["reason"];
export type UpcomingView = DataOf<typeof api.api.v1.views.upcoming.get>;
export type UpcomingTask = UpcomingView["days"][number]["tasks"][number];
export type ViewCounts = DataOf<typeof api.api.v1.views.counts.get>;
export type Status = DataOf<typeof api.api.v1.statuses.get>["data"][number];
export type Label = DataOf<typeof api.api.v1.labels.get>["data"][number];
export type ProjectNode = DataOf<
  typeof api.api.v1.projects.tree.get
>["data"][number];
export type CompleteResult = DataOf<TaskRoute["complete"]["post"]>;
export type TaskPatch = NonNullable<Parameters<TaskRoute["patch"]>[0]>;
export type TaskCreate = NonNullable<
  Parameters<typeof api.api.v1.tasks.post>[0]
>;

import { ApiError } from "@/client/lib/apiError";
import {
  OFFLINE_BEHIND_WRITE_HEADER,
  OFFLINE_CACHED_HEADER,
  OFFLINE_PARTIAL_HEADER,
  OFFLINE_READ_STAMP_HEADER,
} from "@/client/lib/offlineCache";
import {
  changingPart,
  changingPartUnlessAnswered,
} from "@/client/lib/taskParts";

export { ApiError };

interface EdenResult<T> {
  data: T;
  error: { status: unknown; value: unknown } | null;
  status?: unknown;
}

// NOTE: A network failure has no status; it is reported as 0 so a caller can tell "the server said
// no" from "nobody answered". Eden does not reject on one: it resolves an `EdenFetchError` with
// status 503 and the fetch's own `TypeError` as the value, which read as a server 503 until the value
// was checked (#62).
// NOTE: fazer-ai/projects#454 (Codex r8 on #459). A box refused because the item changed answers 409
// with `current`, the task or the comment as it is now: carried to the caller, which shows it at once
// instead of waiting for a reread, so an edit opened in between never starts from the old text.
export class ChecklistConflictError<T> extends ApiError {
  constructor(
    message: string | null,
    readonly current: T,
  ) {
    super(409, message);
    this.name = "ChecklistConflictError";
  }
}

function unwrapToggle<T>(result: EdenResult<T>): Ok<T> {
  if (result.error && result.error.status === 409) {
    const value = result.error.value as {
      error?: unknown;
      current?: unknown;
    } | null;
    if (value?.current && typeof value.current === "object") {
      throw new ChecklistConflictError(
        typeof value.error === "string" && value.error !== ""
          ? value.error
          : null,
        value.current as Ok<T>,
      );
    }
  }
  return unwrap(result);
}

export function unwrap<T>(result: EdenResult<T>): Ok<T> {
  if (result.error) {
    const value = result.error.value as {
      error?: unknown;
      code?: unknown;
    } | null;
    const status =
      value instanceof Error || typeof result.error.status !== "number"
        ? 0
        : result.error.status;
    const message =
      typeof value?.error === "string" && value.error !== ""
        ? value.error
        : null;
    throw new ApiError(
      status,
      message,
      typeof value?.code === "string" ? { code: value.code } : undefined,
    );
  }
  // NOTE: every 2xx the API writes is a JSON object or array. Anything else arrived, so it is not a
  // connection fault (#124): an empty body, a proxy's page or a plain "ok" come back from Eden as a
  // string or null, and used to reach the caller as data (a list read showed "No links yet") or be
  // reported as status 0, "check your connection".
  const data = result.data as { error?: unknown } | null;
  if (
    data === null ||
    typeof data !== "object" ||
    typeof data.error === "string"
  ) {
    throw new ApiError(
      typeof result.status === "number" ? result.status : 200,
      typeof data?.error === "string" ? data.error : null,
      { unreadable: true },
    );
  }
  // NOTE: an answer from the offline copy says so on the data itself, so whatever is built from it
  // can tell (`fromCopyIf`), per read and never from state shared by every read (Codex r16 on #437).
  if (markedFromCopy(result as { headers?: unknown })) {
    fromCopy.add(data);
    const { headers } = result as unknown as { headers: Headers };
    const stamp = headers.get(OFFLINE_READ_STAMP_HEADER);
    if (stamp !== null) copyStamps.set(data, Number(stamp));
    // NOTE: and on the list a reader takes out of it (`.data`), which is what most screens keep
    // (Codex r36 on #437).
    if (headers.has(OFFLINE_BEHIND_WRITE_HEADER)) {
      behindWrite.add(data);
      const inner = (data as { data?: unknown }).data;
      if (typeof inner === "object" && inner !== null) behindWrite.add(inner);
    }
  }
  return result.data as Ok<T>;
}

const fromCopy = new WeakSet<object>();
// NOTE: answers from a copy read before a write this tab saw confirmed (Codex r35 on #437).
const behindWrite = new WeakSet<object>();

export function isBehindWrite(value: unknown): boolean {
  return typeof value === "object" && value !== null && behindWrite.has(value);
}
// NOTE: an answer from the copy, by the read clock of the read the copy kept, when this page sent it
// (Codex r18 on #437).
const copyStamps = new WeakMap<object, number>();

export function isFromCopy(value: unknown): boolean {
  return typeof value === "object" && value !== null && fromCopy.has(value);
}

// NOTE: the read stamp an answer from the copy stands for: its read's, or, for one kept before this
// page, older than anything read since. Undefined for an answer from the server.
export function copyReadStamp(value: unknown): number | undefined {
  if (!isFromCopy(value)) return undefined;
  return copyStamps.get(value as object) ?? Number.NEGATIVE_INFINITY;
}

// NOTE: a value put together from answers (a list from its pages) is from the copy when any of them
// is, and stands for the oldest read among them.
export function fromCopyIf<T>(value: T, parts: readonly unknown[]): T {
  if (
    typeof value === "object" &&
    value !== null &&
    parts.some((part) => isFromCopy(part))
  ) {
    fromCopy.add(value);
    if (parts.some((part) => isBehindWrite(part))) behindWrite.add(value);
    const stamps = parts
      .map(copyReadStamp)
      .filter((stamp): stamp is number => stamp !== undefined);
    copyStamps.set(value, Math.min(...stamps));
  }
  return value;
}

// NOTE: `crypto.randomUUID` only exists in a secure context (HTTPS or localhost) and THROWS when
// missing, which inside a click handler escapes every error boundary. The fallback trades
// unpredictability for uniqueness, which is all an idempotency key needs. Exported so a caller that
// needs to hold a key across retries of the same action (`useQuickCaptureSubmit`) can mint one the
// same way every other write here does.
export function newKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// One key per user action: a retry of the SAME action may reuse it, a new action never does.
export function idempotencyHeaders(key: string = newKey()) {
  return { headers: { "idempotency-key": key } };
}

// NOTE: fazer-ai/projects#434. A write the queue takes: with no connection (nobody answered), or on
// a task that already has writes waiting (so this one does not overtake them), or on a task created
// offline. The queue answers what the screen shows meanwhile, marked (`isQueuedResult`); it answers
// null when it has nothing to show the write on (a task never read on this device) or could not keep
// it, and then the original failure stands. `attempted` tells the queue the request already went
// out once, and may have landed.
async function orQueued<T>(
  taskId: string | null,
  queue: (
    attempted: boolean,
    owner: string | null,
    sentAt?: number,
  ) => Promise<Record<string, unknown> | null>,
  send: () => Promise<T>,
  // NOTE: the person who made the write, taken when it was submitted, before any wait (the dates
  // frozen from IndexedDB): if someone else is signed in by then, or by the time it fails or the
  // queue takes it, it is neither sent nor queued for them (Codex r4, r7 and r10 on #438).
  madeBy: string | null = offlineUser(),
  // NOTE: writes waiting that this one must go behind: a task's, or a project thread's comments
  // (Codex r15 on #438).
  waiting: () => boolean = () => taskId !== null && hasPendingWrites(taskId),
  // NOTE: the sign-in it was made under: a logout and a sign-in back as the same person is another,
  // and keeps nothing of it (Codex r83 on #438).
  madeIn: number = offlineIdentity(),
): Promise<T> {
  const moved = () => offlineUser() !== madeBy || offlineIdentity() !== madeIn;
  if (moved())
    throw new Error("someone else signed in before this write was sent");
  // NOTE: asked of the queue as it is kept, not as this tab last heard of it: another tab may have
  // kept a write this one has not loaded yet, and this one must not overtake it (Codex r41 on #438).
  await refreshQueue();
  if (moved())
    throw new Error("someone else signed in before this write was sent");
  // NOTE: a queue that could not be read may hold a write this one would overtake (Codex r59 on
  // #438).
  if (queueUnreadable())
    throw new Error("the offline queue could not be read; nothing was sent");
  if ((taskId !== null && isTemporaryId(taskId)) || waiting()) {
    const queued = await queue(false, madeBy);
    if (queued) return queued as T;
    // NOTE: it cannot go behind the writes waiting, and it must not overtake them (Codex r3 on #438).
    throw new Error("the offline queue could not keep this write");
  }
  // NOTE: when the request went out, which is when the server's idempotency window starts: the
  // failure may be handled much later, after the browser slept (Codex r20 on #438).
  const sentAt = Date.now();
  try {
    return await send();
  } catch (error) {
    if (!isOfflineFailure(error) || moved()) throw error;
    const queued = await queue(true, madeBy, sentAt);
    if (queued) return queued as T;
    throw error;
  }
}

export async function fetchTask(id: string): Promise<Task> {
  return unwrap(await api.api.v1.tasks({ id }).get());
}

// NOTE: the task, and whether this very answer came from the offline copy (its own header, not
// state shared by every read of the path, which an overlapping read could change): a task from the
// copy says nothing current about its parts (Codex r7 and r10 on #437).
export async function fetchTaskRead(
  id: string,
): Promise<{ task: Task; fromCopy: boolean }> {
  const result = await api.api.v1.tasks({ id }).get();
  const task = unwrap(result);
  return { task, fromCopy: markedFromCopy(result) };
}

// NOTE: a task created offline is written to under the id the server gave it, once it has one.
export async function patchTask(
  taskId: string,
  edit: TaskPatch,
  idempotencyKey?: string,
  // NOTE: the version the caller showed when the edit was made, for the offline queue only: the
  // request itself goes out as before (Codex r13 on #438).
  madeOn?: string,
): Promise<Task> {
  const madeBy = offlineUser();
  const session = postedSession();
  const madeIn = offlineIdentity();
  // NOTE: Postpone's `tomorrow` as the date it means, before the first attempt (Codex r2 on #438).
  const patch = (
    idempotencyKey === undefined
      ? await frozenDates(edit as Record<string, unknown>)
      : await frozenOnce(idempotencyKey, edit as Record<string, unknown>)
  ) as TaskPatch;
  // NOTE: after the dates are ready: a create may have replayed meanwhile (Codex r16 on #438).
  const id = realIdOf(taskId);
  // NOTE: and then the version the edit was made on is this device's own, from before the task was
  // on the server: the queue takes the create's answer, kept as the task's copy, instead (Codex r93
  // on #438).
  const versionOn = isTemporaryId(taskId) && id !== taskId ? undefined : madeOn;
  const key = idempotencyKey ?? newKey();
  const send = () =>
    orQueued(
      id,
      (attempted, owner) =>
        queuePatch(
          id,
          patch as Record<string, unknown>,
          key,
          attempted,
          owner,
          versionOn,
        ),
      async () =>
        noteTaskWithoutAccess(
          unwrap(
            await api.api.v1
              .tasks({ id })
              .patch(patch, idempotencyHeaders(key)),
          ),
          session,
        ),
      madeBy,
      undefined,
      madeIn,
    );
  // NOTE: a status change into DONE completes the task, and may record a completion. Its answer is
  // the task with the server's count, which the panel merges (`COMPLETION_KEYS`); only one with no
  // answer marks the history changed (`taskParts.ts`).
  return "statusId" in patch
    ? changingPartUnlessAnswered(id, "completions", send)
    : send();
}

// NOTE: fazer-ai/projects#454. One box of the description's task list, as the reader saw it.
export async function toggleTaskCheckbox(
  id: string,
  toggle: ChecklistToggle,
  idempotencyKey?: string,
): Promise<Task> {
  return unwrapToggle(
    await api.api.v1
      .tasks({ id })
      .description.checkbox.post(toggle, idempotencyHeaders(idempotencyKey)),
  );
}

export async function completeTask(
  taskId: string,
  idempotencyKey?: string,
  // NOTE: Round 39 review, renamed round 40 (`occurrenceDueAt` -> `occurrence`, team decision, see
  // decisions[]): the occurrence identity the CALLER was displaying for this task -- `dueAt`, or
  // `startAt` when it has no due date (`occurrenceIdentity`, taskDates.ts), `null` for one with
  // neither. The server refuses to roll again, answering with the task's current state instead,
  // when this no longer matches what is actually on the row, which is what keeps a lost response's
  // retry from silently completing the NEXT occurrence too.
  occurrence?: string | null,
): Promise<CompleteResult> {
  const id = realIdOf(taskId);
  const key = idempotencyKey ?? newKey();
  const body = occurrence !== undefined ? { occurrence } : {};
  return changingPart(id, "completions", () =>
    orQueued(
      id,
      (attempted, owner, sentAt) =>
        queueComplete(id, body, key, owner, attempted, sentAt),
      async () =>
        unwrap(
          await api.api.v1
            .tasks({ id })
            .complete.post(body, idempotencyHeaders(key)),
        ),
    ),
  );
}

export async function reopenTask(
  taskId: string,
  idempotencyKey?: string,
  // NOTE: The `completionId` a prior `complete` answered with (round 35 review, finding 2). Passed
  // straight through as `undoCompletionId`: the server refuses (422, nothing
  // changed) unless that completion is STILL the last one, so this toast can never undo a DIFFERENT
  // roll than the one it came from. Omitted, the server keeps undoing whichever roll is last.
  undoCompletionId?: string,
): Promise<Task> {
  const id = realIdOf(taskId);
  const key = idempotencyKey ?? newKey();
  const body = undoCompletionId ? { undoCompletionId } : {};
  return orQueued(
    id,
    (attempted, owner, sentAt) =>
      queueReopen(id, body, key, owner, attempted, sentAt),
    async () =>
      unwrap(
        await api.api.v1
          .tasks({ id })
          .reopen.post(body, idempotencyHeaders(key)),
      ),
  );
}

export async function moveTask(id: string, projectId: string): Promise<Task> {
  return unwrap(
    await api.api.v1
      .tasks({ id })
      .move.post({ projectId }, idempotencyHeaders()),
  );
}

// NOTE: fazer-ai/projects#1241. Undo a task's merge, on the merged task: it comes back on its own.
// NOTE: fazer-ai/projects#1317. `intoId`, the target the notice shows: the server refuses the undo
// (409 `undo_stale`) when the task's last merge went elsewhere since.
export async function unmergeTask(id: string, intoId?: string): Promise<Task> {
  return unwrap(
    await api.api.v1
      .tasks({ id })
      .unmerge.post(intoId ? { intoId } : {}, idempotencyHeaders()),
  ).task;
}

// NOTE: fazer-ai/projects#1314. The merge's two answers, from the treaty: with `dryRun` the preview
// (what would move and end, whether more people would read it, the refusal it would get), without it
// the target as it is now with what moved.
type MergeAnswer = DataOf<TaskRoute["merge"]["post"]>;
export type MergePreview = Extract<MergeAnswer, { dryRun: true }>;
export type MergeResult = Exclude<MergeAnswer, { dryRun: true }>;

// NOTE: fazer-ai/projects#1341. Why this client stopped a merge, or its dry run, with nothing written:
// - waiting: a task of it has writes on this device that have not reached the server, which would copy
//   the task as it was before them;
// - refused: the server refused an edit of the task, and the person has not decided on it yet;
// - editFailed: an edit of the task still on its way when the merge was asked for did not go through;
// - queueUnreadable: the queue could not be read, so it may hold such a write;
// - otherPerson: someone else signed in since the merge was asked for;
// - serverBehind: the dry run came from a server that does not know `audienceKey` (a replica behind
//   during a deploy, or an image put back). It does not count every reader the merge would add, and
//   would write it with no confirmation.
export type MergeStop =
  | { why: "waiting" | "refused" | "editFailed"; taskId: string }
  | { why: "queueUnreadable" | "otherPerson" | "serverBehind" };

export class MergeNotSentError extends Error {
  constructor(readonly stop: MergeStop) {
    super(`merge not sent: ${stop.why}`);
    this.name = "MergeNotSentError";
  }
}

export async function previewMerge(
  id: string,
  intoId: string,
): Promise<MergePreview> {
  const answer = unwrap(
    await api.api.v1.tasks({ id }).merge.post({ intoId, dryRun: true }),
  );
  if (!("dryRun" in answer)) throw new Error("merge preview without dryRun");
  if (!("audienceKey" in answer))
    throw new MergeNotSentError({ why: "serverBehind" });
  return answer;
}

// NOTE: fazer-ai/projects#1314. `confirmAudience` is the dry run's `audienceKey`, sent only when the
// person confirmed the warning that the merge shows the task to more people: the server refuses such
// a merge without it, or when those readers changed since (409 `audience_unconfirmed`).
export async function mergeTask(
  id: string,
  intoId: string,
  { confirmAudience }: { confirmAudience?: string } = {},
): Promise<MergeResult> {
  const answer = unwrap(
    await api.api.v1
      .tasks({ id })
      .merge.post(
        confirmAudience === undefined
          ? { intoId }
          : { intoId, confirmAudience },
        idempotencyHeaders(),
      ),
  );
  if ("dryRun" in answer) throw new Error("merge answered a preview");
  return answer;
}

// NOTE: fazer-ai/projects#1314. A merge whose answer said no (a 4xx the client read) did not happen.
// Anything else (nobody answered, the body broke halfway, the server failed) may have committed.
export function isMergeRefusal(error: unknown): boolean {
  return (
    error instanceof MergeNotSentError ||
    (error instanceof ApiError &&
      !error.unreadable &&
      error.status >= 400 &&
      error.status < 500)
  );
}

// NOTE: the task as the server has it now, or null: the offline copy says nothing about a write that
// may have just committed, so an answer from it is no answer.
async function freshTask(id: string): Promise<Task | null> {
  try {
    const { task, fromCopy } = await fetchTaskRead(id);
    return fromCopy ? null : task;
  } catch {
    return null;
  }
}

// NOTE: whether a merge with no answer landed, read from the task that would have gone: true when it
// is merged into that target now, false when it is not merged, null when that cannot be known.
export async function mergeLanded(
  id: string,
  intoId: string,
): Promise<boolean | null> {
  const task = await freshTask(id);
  if (!task) return null;
  if (task.mergedInto?.id === intoId) return true;
  return task.merged ? null : false;
}

// NOTE: the same for an undo: true when the task is on its own now (this undo, or another one, such
// as the notice's, brought it back), false while it is still merged into that target, null when that
// cannot be known.
export async function unmergeLanded(
  id: string,
  intoId: string,
): Promise<boolean | null> {
  const task = await freshTask(id);
  if (!task) return null;
  if (!task.merged && task.mergedInto === null) return true;
  return task.mergedInto?.id === intoId ? false : null;
}

export async function deleteTask(id: string): Promise<void> {
  unwrap(await api.api.v1.tasks({ id }).delete({}, idempotencyHeaders()));
}

// NOTE: fazer-ai/projects#387. The trash: restore a deleted task, purge it now, list what is in it.
export async function restoreTask(id: string): Promise<Task> {
  return unwrap(
    await api.api.v1.tasks({ id }).restore.post({}, idempotencyHeaders()),
  );
}

export async function purgeTask(id: string): Promise<void> {
  unwrap(await api.api.v1.tasks({ id }).purge.post({}, idempotencyHeaders()));
}

export type TrashPage = Awaited<ReturnType<typeof fetchTrash>>;
export type TrashedTask = TrashPage["data"][number];

export async function fetchTrash(
  query: { limit?: number; offset?: number } = {},
) {
  return unwrap(await api.api.v1.tasks.trash.get({ query }));
}

// NOTE: takes an explicit key (unlike every other write here) so a caller whose response was lost
// - the request committed, but the network dropped before the answer arrived - can retry the SAME
// draft under the SAME key instead of newKey()'s default minting a fresh one every call, which
// would create a genuine duplicate task rather than replaying the first response (round 16 review).
// NOTE: a draft retried under its key after midnight sends the dates it was first sent with: the
// body of a key is frozen once, never recomputed (Codex r6 on #438).
const frozenByKey = new Map<string, Record<string, unknown>>();

async function frozenOnce(
  key: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const slot = `${key} ${JSON.stringify(body)}`;
  const kept = frozenByKey.get(slot);
  if (kept) return kept;
  const frozen = await frozenDates(body);
  frozenByKey.set(slot, frozen);
  if (frozenByKey.size > 200)
    frozenByKey.delete(frozenByKey.keys().next().value as string);
  return frozen;
}

export async function createTask(
  submitted: TaskCreate,
  idempotencyKey?: string,
): Promise<Task> {
  const madeBy = offlineUser();
  const session = postedSession();
  const madeIn = offlineIdentity();
  const key = idempotencyKey ?? newKey();
  // NOTE: `today`/`tomorrow` as dates before the first attempt, so a retry or a replay under this
  // key sends the same request (Codex r1 on #438).
  const body = (await frozenOnce(
    key,
    submitted as Record<string, unknown>,
  )) as TaskCreate;
  return orQueued(
    null,
    (attempted, owner, sentAt) =>
      queueCreate(
        body as Record<string, unknown>,
        key,
        owner,
        attempted,
        sentAt,
      ),
    async () =>
      noteTaskWithoutAccess(
        unwrap(await api.api.v1.tasks.post(body, idempotencyHeaders(key))),
        session,
      ),
    madeBy,
    undefined,
    madeIn,
  );
}

// NOTE: every workflow's statuses, the default workflow's first (see `src/client/lib/workflows.ts`).
export async function fetchStatuses(): Promise<Status[]> {
  return unwrap(await api.api.v1.statuses.get({ query: { all: true } })).data;
}

export async function fetchLabels(): Promise<Label[]> {
  return unwrap(await api.api.v1.labels.get()).data;
}

export async function createLabel(title: string): Promise<Label> {
  return unwrap(await api.api.v1.labels.post({ title }, idempotencyHeaders()));
}

export async function fetchProjectTree(): Promise<ProjectNode[]> {
  return unwrap(await api.api.v1.projects.tree.get({ query: {} })).data;
}

export async function fetchToday(): Promise<TodayView> {
  return unwrap(await api.api.v1.views.today.get({ query: {} }));
}

export async function fetchUpcoming(): Promise<UpcomingView> {
  return unwrap(await api.api.v1.views.upcoming.get({ query: {} }));
}

// NOTE: `filter` narrows every counter as it narrows the lists (fazer-ai/projects#255): My tasks'
// tab title reads its number with the board's search through it.
export async function fetchCounts(
  signal?: AbortSignal,
  filter?: FilterNode,
): Promise<ViewCounts> {
  return unwrap(
    await api.api.v1.views.counts.get({
      fetch: { signal },
      query: filter ? { filter: JSON.stringify(filter) } : {},
    }),
  );
}

export type Me = DataOf<typeof api.api.v1.me.get>;

export async function fetchMe(): Promise<Me> {
  return unwrap(await api.api.v1.me.get());
}

export type SearchPage = DataOf<typeof api.api.v1.tasks.search.post>;
export type SearchTask = SearchPage["data"][number];

// Full-text search over the tasks the caller can see (title and description, every word a prefix),
// best match first (`relevance`, fazer-ai/projects#582).
export async function searchTasksByText(
  text: string,
  limit = 8,
): Promise<SearchTask[]> {
  return unwrap(
    await api.api.v1.tasks.search.post({
      filter: { field: "text", op: "contains", value: text },
      sort: [{ field: "relevance", dir: "asc" }],
      limit,
    }),
  ).data;
}

const RECENT_PAGE_SIZE = 25;

// NOTE: fazer-ai/projects#1347. What a task picker lists with nothing typed: the project's tasks the
// caller can see, latest change first, without the ones `leaveOut` names nor the ones created offline
// (no id to point at yet). The filter has no field for an id, so they are taken out here and the next
// page is read until the list is full: a task with many links still gets its `limit`. With no
// connection and no copy kept the list is empty, and only a server's refusal is an error. Once `signal`
// is aborted no further page is asked for.
export async function fetchRecentTasks(
  projectId: string,
  limit: number,
  leaveOut: (id: string) => boolean,
  signal?: AbortSignal,
): Promise<SearchTask[]> {
  const found = new Map<string, SearchTask>();
  try {
    for (let offset = 0; ; offset += RECENT_PAGE_SIZE) {
      const page = unwrap(
        await api.api.v1.tasks.search.post(
          {
            filter: { field: "project", op: "eq", value: projectId },
            sort: [{ field: "updatedAt", dir: "desc" }],
            limit: RECENT_PAGE_SIZE,
            offset,
          },
          { fetch: { signal } },
        ),
      );
      for (const task of page.data)
        if (!isTemporaryId(task.id) && !leaveOut(task.id))
          found.set(task.id, task);
      if (found.size >= limit || offset + RECENT_PAGE_SIZE >= page.total) break;
    }
  } catch (error) {
    if (!isOfflineFailure(error)) throw error;
  }
  return [...found.values()].slice(0, limit);
}

type CommentRoute = ReturnType<typeof api.api.v1.comments>;
export type CommentsPage = DataOf<TaskRoute["comments"]["get"]>;
// NOTE: fazer-ai/projects#458. A page lists root comments, each with its newest replies; a write answers the bare comment.
export type ThreadComment = CommentsPage["data"][number];
export type Comment = Omit<
  ThreadComment,
  "replies" | "repliesCount" | "deleted"
>;
export type LinksPage = DataOf<TaskRoute["links"]["get"]>;
export type TaskLink = LinksPage["data"][number];
export type LinkKind = Parameters<TaskRoute["links"]["post"]>[0]["kind"];
export type RecurrenceWithNext = DataOf<TaskRoute["recurrence"]["put"]>;
export type RecurrencePreview = DataOf<
  typeof api.api.v1.recurrence.preview.post
>;
export type CompletionsPage = DataOf<TaskRoute["completions"]["get"]>;
export type Completion = CompletionsPage["data"][number];
export type ActivityPage = DataOf<TaskRoute["activity"]["get"]>;
export type TaskActivity = ActivityPage["data"][number];

export const COMMENTS_PAGE_SIZE = 200;

// NOTE: a thread is a task's or a project's (fazer-ai/projects#340: the project page shows its own).
// A bare id is a task, which is what every caller before the project's thread passed.
export type CommentTarget = { type: "TASK" | "PROJECT"; id: string };

function commentTargetOf(target: string | CommentTarget): CommentTarget {
  return typeof target === "string" ? { type: "TASK", id: target } : target;
}

// NOTE: the comment pages answered from the offline copy, told by their own answer: such a page
// is no reread, so it does not stand for a comment this tab posted (Codex r11 on #437).
const pagesFromCopy = fromCopy;

export function isPageFromCopy(page: CommentsPage): boolean {
  return pagesFromCopy.has(page);
}

// NOTE: a page the write queue answered with only the comments it holds (Codex r55 on #438).
const partialPages = new WeakSet<CommentsPage>();

export function isPartialPage(page: CommentsPage): boolean {
  return partialPages.has(page);
}

export function markPageFromCopy(page: CommentsPage): CommentsPage {
  pagesFromCopy.add(page);
  return page;
}

function markedFromCopy(result: { headers?: unknown }): boolean {
  return (
    result.headers instanceof Headers &&
    result.headers.has(OFFLINE_CACHED_HEADER)
  );
}

// NOTE: fazer-ai/projects#458. A page kept offline by a version before replies lists its comments
// bare: each is a root with none.
function threadPage(page: CommentsPage): CommentsPage {
  if (page.data.every((c) => Array.isArray(c.replies))) return page;
  return {
    ...page,
    data: page.data.map((c) => ({
      ...c,
      parentId: c.parentId ?? null,
      replies: Array.isArray(c.replies) ? c.replies : [],
      repliesCount: typeof c.repliesCount === "number" ? c.repliesCount : 0,
      deleted: c.deleted === true,
    })),
  };
}

export async function fetchComments(
  target: string | CommentTarget,
  opts: { limit?: number; offset?: number } = {},
): Promise<CommentsPage> {
  const { type, id } = commentTargetOf(target);
  const query = {
    limit: opts.limit ?? COMMENTS_PAGE_SIZE,
    offset: opts.offset ?? 0,
  };
  const result =
    type === "PROJECT"
      ? await api.api.v1.projects({ id }).comments.get({ query })
      : await api.api.v1.tasks({ id }).comments.get({ query });
  const page = threadPage(unwrap(result) as CommentsPage);
  if (markedFromCopy(result)) pagesFromCopy.add(page);
  const { headers } = result as unknown as { headers?: unknown };
  if (headers instanceof Headers && headers.has(OFFLINE_PARTIAL_HEADER))
    partialPages.add(page);
  return page;
}

// NOTE: only a failure to reach the server: a refusal (403, 404) is the server's answer and stands
// (Codex r70 on #437).
function isTransient(error: unknown): boolean {
  return (
    !(error instanceof ApiError) ||
    error.status === 0 ||
    error.status === 429 ||
    error.status >= 500
  );
}

// Comments are stored oldest first; a task with more than a page of them needs the LAST page (the
// most recent comments, including one just posted) rather than the first, which `fetchComments`
// alone would return. Older comments are then reached a page at a time with `Load older`.
export async function fetchLatestComments(
  target: string | CommentTarget,
): Promise<CommentsPage> {
  const first = await fetchComments(target);
  if (first.offset + first.data.length >= first.total) return first;
  // NOTE: offline, the last page the first one points to may never have been kept: the first page
  // stands then, as a later one does below (Codex r71 on #437).
  let last: CommentsPage;
  try {
    last = await fetchComments(target, {
      offset: Math.max(0, first.total - COMMENTS_PAGE_SIZE),
    });
  } catch (error) {
    if (isTransient(error) && isPageFromCopy(first)) return first;
    throw error;
  }
  // NOTE: a later page that counts more than the first (copies kept at different times) is
  // followed to its own last page, a few times at most (Codex r62 on #437).
  for (
    let more = 0;
    more < 3 && last.offset + last.data.length < last.total;
    more += 1
  ) {
    // NOTE: offline, a page the copy never kept is not there: the page already in hand stands
    // (Codex r68 on #437).
    let next: CommentsPage;
    try {
      next = await fetchComments(target, {
        offset: Math.max(0, last.total - COMMENTS_PAGE_SIZE),
      });
    } catch (error) {
      if (isTransient(error) && (isPageFromCopy(last) || isPageFromCopy(first)))
        break;
      throw error;
    }
    if (next.offset <= last.offset) break;
    if (isPageFromCopy(last)) pagesFromCopy.add(next);
    last = next;
  }
  // NOTE: where the last page was found came from the first: a copy there makes the whole read
  // one from the copy (Codex r14 on #437).
  if (isPageFromCopy(first)) pagesFromCopy.add(last);
  if (isPartialPage(first)) partialPages.add(last);
  return last;
}

// Every page `Load older` has reached, still, plus whatever the server has added past `fromOffset`
// since: a live refresh (another tab, a mention, a reconnect) reruns the SAME loader that fetched
// the panel's initial page, and rereading only the latest page would silently drop every older
// comment `Load older` had already brought in while it was being read or edited (round 4 review,
// the same shape as `fetchInboxRange`). Walking forward in full `COMMENTS_PAGE_SIZE` steps, rather
// than one `limit: total - fromOffset` request, is what keeps every request inside the API's 1..200
// bound.
export async function fetchCommentsFrom(
  target: string | CommentTarget,
  fromOffset: number,
): Promise<CommentsPage> {
  let offset = Math.max(0, fromOffset);
  let data: CommentsPage["data"] = [];
  let page: CommentsPage;
  let fromCopy = false;
  let partial = false;
  do {
    page = await fetchComments(target, { offset, limit: COMMENTS_PAGE_SIZE });
    fromCopy ||= isPageFromCopy(page);
    partial ||= isPartialPage(page);
    data = data.concat(page.data);
    offset += page.data.length;
  } while (offset < page.total && page.data.length === COMMENTS_PAGE_SIZE);
  const all = {
    ...page,
    data,
    offset: Math.max(0, fromOffset),
    limit: data.length,
  };
  if (fromCopy) pagesFromCopy.add(all);
  if (partial) partialPages.add(all);
  return all;
}

// NOTE: a partial page goes on top of the thread on screen: its comments are added where missing,
// and the history already loaded stays (Codex r55 on #438).
export function withPartial(
  shown: CommentsPage | undefined,
  page: CommentsPage,
): CommentsPage {
  if (!isPartialPage(page) || !shown) return page;
  const held = new Set(shown.data.map((comment) => comment.id));
  const added = page.data.filter((comment) => !held.has(comment.id));
  return markPageFromCopy({
    ...shown,
    data: [...shown.data, ...added],
    total: shown.total + added.length,
  });
}

export async function postComment(
  target: string | CommentTarget,
  body: string,
  idempotencyKey?: string,
): Promise<Comment> {
  const { type, id: targetId } = commentTargetOf(target);
  const id = type === "TASK" ? realIdOf(targetId) : targetId;
  const key = idempotencyKey ?? newKey();
  const session = postedSession();
  const queue = (attempted: boolean, owner: string | null, sentAt?: number) =>
    queueComment({ type, id }, body, key, owner, attempted, sentAt);
  if (type === "PROJECT") {
    return orQueued(
      null,
      queue,
      async () =>
        noteCommentWithoutAccess(
          unwrap(
            await api.api.v1
              .projects({ id })
              .comments.post({ body }, idempotencyHeaders(key)),
          ),
          session,
        ),
      offlineUser(),
      () => hasPendingProjectComments(id),
    );
  }
  return changingPart(id, "comments", () =>
    orQueued(id, queue, async () =>
      noteCommentWithoutAccess(
        unwrap(
          await api.api.v1
            .tasks({ id })
            .comments.post({ body }, idempotencyHeaders(key)),
        ),
        session,
      ),
    ),
  );
}

// NOTE: fazer-ai/projects#458. The replies of a root comment past the newest few its page brings,
// oldest first.
export type RepliesPage = DataOf<CommentRoute["replies"]["get"]>;

export async function fetchReplies(
  rootId: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<RepliesPage> {
  const route: CommentRoute = api.api.v1.comments({
    id: realCommentIdOf(rootId),
  });
  return unwrap(
    await route.replies.get({
      query: {
        limit: opts.limit ?? COMMENTS_PAGE_SIZE,
        offset: opts.offset ?? 0,
      },
    }),
  );
}

// NOTE: every reply of a root, a page at a time; from the copy when any page is (fazer-ai/projects
// #489).
export async function fetchAllReplies(rootId: string): Promise<Comment[]> {
  let data: Comment[] = [];
  const pages: RepliesPage[] = [];
  for (;;) {
    const page = await fetchReplies(rootId, { offset: data.length });
    pages.push(page);
    data = data.concat(page.data);
    if (page.data.length === 0 || data.length >= page.total)
      return fromCopyIf(data, pages);
  }
}

// NOTE: fazer-ai/projects#458. A reply goes to the comment answered, which the server files under its
// root; one answering a comment still waiting to be sent queues behind it, and goes with its id.
export async function postReply(
  target: CommentTarget,
  answered: { id: string; rootId: string },
  body: string,
  idempotencyKey?: string,
): Promise<Comment> {
  const key = idempotencyKey ?? newKey();
  const id = target.type === "TASK" ? realIdOf(target.id) : target.id;
  const answeredId = realCommentIdOf(answered.id);
  // NOTE: fazer-ai/projects#1317. The task the reply was written on: if a merge or its undo moved the
  // thread since, the server refuses it (409 `comment_moved`) instead of posting it elsewhere. Not for
  // a task still waiting for its server id, which no merge can have touched.
  const seenOn =
    target.type === "TASK" && !isTemporaryId(id) ? { taskId: id } : {};
  const queue = (attempted: boolean, owner: string | null, sentAt?: number) =>
    queueReply(
      { type: target.type, id },
      { id: answeredId, rootId: realCommentIdOf(answered.rootId) },
      body,
      key,
      owner,
      attempted,
      sentAt,
    );
  const session = postedSession();
  const send = async () =>
    noteCommentWithoutAccess(
      unwrap(
        await api.api.v1
          .comments({ id: answeredId })
          .replies.post({ body, ...seenOn }, idempotencyHeaders(key)),
      ),
      session,
    );
  const waiting = () =>
    isTemporaryId(answeredId) ||
    (target.type === "PROJECT"
      ? hasPendingProjectComments(id)
      : hasPendingWrites(id));
  if (target.type === "PROJECT")
    return orQueued(null, queue, send, offlineUser(), waiting);
  return changingPart(id, "comments", () =>
    orQueued(id, queue, send, offlineUser(), waiting),
  );
}

// NOTE: fazer-ai/projects#1317. One comment, with where it is now; null when it is gone or out of
// sight (404).
export async function fetchComment(id: string): Promise<Comment | null> {
  const route: CommentRoute = api.api.v1.comments({ id });
  const answer = await route.get();
  if (answer.error?.status === 404) return null;
  return unwrap(answer) as Comment;
}

// NOTE: fazer-ai/projects#1317. `taskId`, the task the comment was edited on, as a reply sends it.
export async function editComment(
  id: string,
  body: string,
  idempotencyKey?: string,
  taskId?: string,
): Promise<Comment> {
  const route: CommentRoute = api.api.v1.comments({ id });
  // NOTE: fazer-ai/projects#1317. A task created offline is named by the id the server gave it, once
  // it has one: the panel may still be open on the temporary one.
  const seenOn = taskId === undefined ? undefined : realIdOf(taskId);
  const session = postedSession();
  return noteCommentWithoutAccess(
    unwrap(
      await route.patch(
        seenOn === undefined || isTemporaryId(seenOn)
          ? { body }
          : { body, taskId: seenOn },
        idempotencyHeaders(idempotencyKey),
      ),
    ),
    session,
  );
}

// NOTE: fazer-ai/projects#454. One box of a comment's task list, as the reader saw it.
export async function toggleCommentCheckbox(
  id: string,
  toggle: ChecklistToggle,
  idempotencyKey?: string,
): Promise<Comment> {
  const route: CommentRoute = api.api.v1.comments({ id });
  return unwrapToggle(
    await route.checkbox.post(toggle, idempotencyHeaders(idempotencyKey)),
  );
}

export async function deleteComment(id: string): Promise<void> {
  unwrap(await api.api.v1.comments({ id }).delete({}, idempotencyHeaders()));
}

// NOTE: fazer-ai/projects#407. Adds or takes back the caller's reaction; answers the comment.
export async function reactToComment(
  id: string,
  emoji: string,
  add: boolean,
): Promise<Comment> {
  const route = api.api.v1.comments({ id }).reactions;
  return unwrap(
    add
      ? await route.post({ emoji }, idempotencyHeaders())
      : await route.delete({ emoji }, idempotencyHeaders()),
  );
}

export async function fetchLinks(taskId: string): Promise<TaskLink[]> {
  return unwrap(await api.api.v1.tasks({ id: taskId }).links.get()).data;
}

export async function addLink(
  taskId: string,
  toTaskId: string,
  kind: LinkKind,
): Promise<TaskLink> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .links.post({ toTaskId, kind }, idempotencyHeaders()),
  );
}

// NOTE: the task a new one would be linked to was created with no connection and has no id on the
// server yet. The offline queue swaps a temporary id in a write's path, never inside its body, so a
// create carrying it in `links` would be replayed with an id the API refuses, forever.
export class LinkParentPendingError extends Error {
  constructor() {
    super("the task to link to has not reached the server yet");
    this.name = "LinkParentPendingError";
  }
}

// NOTE: fazer-ai/projects#1242. A new task born linked to `taskId`, `kind` read from `taskId`'s side
// as the panel shows it ("Blocked by" the new one): one `POST /tasks` with `links`, so a refused
// link leaves no task behind. A task created offline is linked by the id the server gave it, and
// one still waiting for it is refused here, before anything is sent or queued.
export async function createLinkedTask(
  taskId: string,
  kind: LinkKind,
  fields: Omit<TaskCreate, "links">,
  idempotencyKey?: string,
): Promise<Task> {
  const parentId = realIdOf(taskId);
  if (isTemporaryId(parentId)) throw new LinkParentPendingError();
  return createTask(
    {
      ...fields,
      links: [{ kind: LINK_KIND_FROM_OTHER_SIDE[kind], taskId: parentId }],
    },
    idempotencyKey,
  );
}

export async function removeLink(
  taskId: string,
  linkId: string,
): Promise<void> {
  unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .links({ linkId })
      .delete({}, idempotencyHeaders()),
  );
}

export type Reminder = DataOf<TaskRoute["reminders"]["get"]>["data"][number];

export type ReminderBody = {
  remindAt?: string;
  relativeTo?: "DUE" | "START";
  relativeSeconds?: number;
  userId?: string;
};

export async function fetchReminders(taskId: string): Promise<Reminder[]> {
  return unwrap(await api.api.v1.tasks({ id: taskId }).reminders.get()).data;
}

// NOTE: `key` is the submission's (`SubmissionKeys`): a retry of the same reminder after an answer
// that never came finds the one the server already created instead of adding a second.
export async function addReminder(
  taskId: string,
  body: ReminderBody,
  key?: string,
): Promise<Reminder> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .reminders.post(body, idempotencyHeaders(key)),
  );
}

export async function updateReminder(
  taskId: string,
  reminderId: string,
  body: ReminderBody,
  key?: string,
): Promise<Reminder> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .reminders({ reminderId })
      .patch(body, idempotencyHeaders(key)),
  );
}

export async function removeReminder(
  taskId: string,
  reminderId: string,
): Promise<void> {
  unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .reminders({ reminderId })
      .delete({}, idempotencyHeaders()),
  );
}

export type Follower = NonNullable<Task["followers"]>[number];

// NOTE: a task, or a project's comment thread (fazer-ai/projects#1564).
export interface FollowTarget {
  type: "TASK" | "PROJECT";
  id: string;
}

export async function fetchProjectFollowers(id: string): Promise<Follower[]> {
  return unwrap(await api.api.v1.projects({ id }).subscribers.get()).data;
}

export async function addFollower(
  { type, id }: FollowTarget,
  userId: string,
): Promise<Follower> {
  const headers = idempotencyHeaders();
  return type === "TASK"
    ? unwrap(
        await api.api.v1.tasks({ id }).subscribers({ userId }).put({}, headers),
      )
    : unwrap(
        await api.api.v1
          .projects({ id })
          .subscribers({ userId })
          .put({}, headers),
      );
}

export async function removeFollower(
  { type, id }: FollowTarget,
  userId: string,
): Promise<void> {
  const headers = idempotencyHeaders();
  if (type === "TASK")
    unwrap(
      await api.api.v1
        .tasks({ id })
        .subscribers({ userId })
        .delete({}, headers),
    );
  else
    unwrap(
      await api.api.v1
        .projects({ id })
        .subscribers({ userId })
        .delete({}, headers),
    );
}

export async function setRecurrence(
  taskId: string,
  spec: string,
): Promise<RecurrenceWithNext> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .recurrence.put({ spec }, idempotencyHeaders()),
  );
}

export async function removeRecurrence(taskId: string): Promise<void> {
  unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .recurrence.delete({}, idempotencyHeaders()),
  );
}

export async function previewRecurrence(body: {
  spec: string;
  dtstart?: string;
  tz?: string;
  count?: number;
}): Promise<RecurrencePreview> {
  return unwrap(await api.api.v1.recurrence.preview.post(body));
}

export async function fetchCompletions(
  taskId: string,
): Promise<CompletionsPage> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .completions.get({ query: { limit: 20 } }),
  );
}

export async function fetchActivity(taskId: string): Promise<ActivityPage> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .activity.get({ query: { limit: 50 } }),
  );
}

export async function fetchRecurrenceNext(taskId: string): Promise<string[]> {
  return unwrap(
    await api.api.v1
      .tasks({ id: taskId })
      .recurrence.preview.get({ query: { count: 5 } }),
  ).next;
}
