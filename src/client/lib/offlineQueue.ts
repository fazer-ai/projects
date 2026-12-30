import { useSyncExternalStore } from "react";
import { appRequest } from "@/client/lib/api";
import { ApiError } from "@/client/lib/apiError";
import { isNetworkFailing, onReconnect } from "@/client/lib/connectivity";
import {
  type LinkedTaskAnswer,
  withAnsweredTask,
} from "@/client/lib/linkKinds";
import {
  noteCommentWithoutAccess,
  noteTaskWithoutAccess,
} from "@/client/lib/noAccess";
import {
  canKeepQueue,
  isOtherOrganization,
  keepAnswer,
  listQueueEntries,
  OFFLINE_CACHED_HEADER,
  type OverlaidRead,
  offlineUser,
  onOfflineIdentity,
  onPageOrganizationKnown,
  organizationOwner,
  personOf,
  putQueueEntry,
  readCachedJson,
  refusedReadAt,
  removeQueueEntry,
  SESSION_LOCK,
  StoreNotThereError,
  setAnswerOverlay,
  setLocalRoute,
  setOfflineFallback,
  updateKeptAnswers,
  writeConfirmation,
} from "@/client/lib/offlineCache";
import {
  knownOrganizationIds,
  pageOrganizationId,
} from "@/client/lib/pageOrganization";
import {
  forgetPostedComment,
  replacePostedComment,
} from "@/client/lib/postedComments";
import { impliedGroups } from "@/client/lib/taskBoard";
import { tick } from "@/client/lib/taskParts";
import type { Comment, Task } from "@/client/lib/tasks";
import { serverErrorString } from "@/client/lib/utils";
import type { FilterNode } from "@/shared/filter-dsl";
import { ORGANIZATION_ERROR_HEADER } from "@/shared/organization-slugs";
import { dayIn as dayInZone, taskDay } from "@/shared/task-day";
import { KEY_UNUSED_HEADER } from "@/shared/text-limits";
import {
  activeProjectFilter,
  mineFilter,
  openFilter,
  todayFilter,
  upcomingFilter,
} from "@/shared/view-filters";

// NOTE: fazer-ai/projects#434. The writes made with no connection: create a task, complete, reopen,
// comment, and a field PATCH (carrying `ifUpdatedAt`, #432). Each is one entry in the person's
// offline store (#433), on disk before the screen says it was kept, and replayed in order once a
// request gets through, by one tab at a time and only while the person who made it is still the one
// signed in. While it waits, what it changed shows on the task or the comment, marked as waiting; a
// replay the server refuses stays, with its reason (and, for a 409, the task as it is now), until
// the person dismisses or redoes it. Nothing here runs in the service worker.

export type QueuedKind = "create" | "complete" | "reopen" | "comment" | "patch";

export interface QueuedFailure {
  status: number;
  message: string | null;
  // NOTE: the task as the server has it now, from a 409's `current`.
  current?: Record<string, unknown>;
  // NOTE: the rule the server named in its refusal (`merged`, `organization_moved`).
  code?: string;
  // NOTE: when the request that was refused was sent, by the wall clock the kept reads use.
  at?: number;
  // NOTE: fazer-ai/projects#1366. Nothing was saved under the write's key, by this attempt or before.
  unused?: true;
}

export interface QueuedWrite {
  // NOTE: the entry's own id, which never changes; `key` is the Idempotency-Key, which a redo
  // replaces.
  id: string;
  key: string;
  kind: QueuedKind;
  method: "POST" | "PATCH";
  path: string;
  body: Record<string, unknown>;
  // NOTE: the task the write is about (a temporary id for a task created offline), or, for a
  // project's comment, null.
  taskId: string | null;
  at: number;
  state: "pending" | "failed";
  failure?: QueuedFailure;
  // NOTE: what the screen shows while it waits: the task as changed here, or the comment.
  local: Record<string, unknown>;
  // NOTE: the tab that made it: a write another tab made is not one of this tab's saves, whichever
  // tab replays it (Codex r60 on #438).
  tab?: string;
  // NOTE: the write still waiting on the same task when this one was made. An edit behind it is
  // made on the version that write's answer carries, kept on disk (`#qv/`), so a replay that stops
  // and restarts sends the same precondition; with that write refused, or no version known, the
  // edit is not sent (Codex r1 on #438).
  after: string | null;
  // NOTE: for an edit behind another write, the task's values of the fields it sets, as they were
  // when it was made.
  seen?: Record<string, unknown>;
  // NOTE: for a create, the person's zone when it was made: the lists place it in the group its
  // dates imply on their calendar, as the views do (Codex r11 on #438).
  zone?: string;
  // NOTE: when this key first went out (the request failed with no answer, or a replay lost its
  // answer): a write that is not guarded by a version is not sent again under it once the server
  // may have forgotten it.
  sentAt?: number;
  // NOTE: an edit behind another write made on a version older than the copy that write was made
  // on: the person did not see what the copy holds, so it meets that write's answer as a conflict
  // (Codex r26 on #438).
  behind?: boolean;
  // NOTE: for an edit of dates or status, whether the task's project was active (not archived) in
  // the tree kept when it was made: the personal views leave an archived project's tasks out, and a
  // task does not say (Codex r32 on #438).
  activeProject?: boolean;
  // NOTE: fazer-ai/projects#1366. For a refused create, what was changed on the task since that its
  // body cannot take, sent as an edit right after the create is accepted: a field the create route has
  // none of, or any field while a lost answer leaves open whether the create landed, since its key
  // only answers for the body it first went with. `seen` as an edit's.
  edits?: { patch: Record<string, unknown>; seen: Record<string, unknown> };
}

interface QueueState {
  writes: QueuedWrite[];
  // NOTE: a task created offline: its temporary id and the id the server gave it.
  ids: Record<string, string>;
  // NOTE: fazer-ai/projects#458. A comment written offline, the same way: a reply queued to it goes
  // to the server's id. Apart from the tasks', whose ids another table numbers.
  commentIds: Record<string, string>;
  // NOTE: by write id, the `updatedAt` its answer carried, while an edit made behind it waits.
  versions: Record<string, string>;
  // NOTE: by write id, the task a complete or a reopen answered with, while an edit made behind it
  // waits: an unconditional write lands on whatever the server has, so the edit behind it checks
  // that what it was made on is still there (Codex r8 on #438).
  answered: Record<string, Record<string, unknown>>;
  // NOTE: by write id, when its version was kept: every acknowledged write keeps one for a while,
  // since another tab may be adding an edit behind it as this one finishes (Codex r14 on #438).
  keptAt: Record<string, number>;
}

// NOTE: how long a version is kept with nothing behind it, for an edit another tab adds as the
// write it was made after finishes.
const VERSION_GRACE_MS = 10 * 60 * 1000;

const TEMP_PREFIX = "offline-";
const QUEUED = Symbol("queued");
const ENTRY = "#q/";
const IDS = "#qid/";
const COMMENT_IDS = "#qcid/";
const VERSIONS = "#qv/";
// NOTE: answered for a write whose predecessor was refused (424) or whose version is unknown (428);
// never sent, so no server ever answers them.
export const DEPENDENCY_FAILED = 424;
// NOTE: answered for a write that went out once with no answer and waited past the server's
// idempotency window: sent again it could be done twice, so the person checks first (Codex r13 on
// #438).
export const MAY_HAVE_LANDED = 410;
// NOTE: fazer-ai/projects#1317. Answered for a reply an earlier version sent once with no answer and
// with its text alone: its key's ledger, if the server got it, holds that body, and sent again as it
// is a merge since would put it on the task the thread went to. Kept with its key and body, never
// sent again by itself: the person checks the conversation, and Try again sends it naming the task.
export const REPLY_UNCHECKED = 412;
// NOTE: under the server's 24 h (`IDEMPOTENCY_TTL_MS`), with room for its hourly purge and clocks.
export const KEY_HORIZON_MS = 20 * 60 * 60 * 1000;
export const VERSION_UNKNOWN = 428;
const EMPTY: QueueState = {
  writes: [],
  ids: {},
  commentIds: {},
  versions: {},
  answered: {},
  keptAt: {},
};

// NOTE: the queue of the page's organization, the only one the screens read.
let state: QueueState = EMPTY;
// NOTE: fazer-ai/projects#781. The queues of the person's other organizations, each only while a pass
// here sends it. A pass names its queue by its owner (`organizationOwner`), so what an answer leaves
// goes to the queue and the store the write came from.
const others = new Map<string, QueueState>();

function stateOf(owner: string): QueueState {
  return isOtherOrganization(owner) ? (others.get(owner) ?? EMPTY) : state;
}

function setStateOf(owner: string, next: QueueState) {
  if (isOtherOrganization(owner)) others.set(owner, next);
  else state = next;
}

function signedIn(owner: string): boolean {
  return offlineUser() === personOf(owner);
}

let loadedFor: string | null = null;
let lastAt = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

// NOTE: one queue operation at a time in this tab, so a reload from disk never lands in the middle
// of a write being added or answered.
let chain: Promise<unknown> = Promise.resolve();
function serial<T>(run: () => Promise<T>): Promise<T> {
  const next = chain.then(run, run);
  chain = next.catch(() => undefined);
  return next;
}

// NOTE: another tab's change to the same store: this one reloads it.
const channel =
  typeof BroadcastChannel === "undefined"
    ? null
    : new BroadcastChannel("projects-offline-queue");
// NOTE: writes another tab left are replayed here too when this tab is online: a tab that never saw
// the connection fail gets no reconnect to start it (Codex r11 on #438). The per-person lock keeps
// it to one pass.
if (channel)
  channel.onmessage = (event: MessageEvent) => {
    if (isPostedNews(event.data)) {
      applyPosted(event.data);
      return;
    }
    if (isNamedNews(event.data)) {
      applyNamed(event.data);
      return;
    }
    const before = new Map(state.writes.map((w) => [w.id, w.state]));
    void serial(() => load())
      .then(() => {
        // NOTE: what another tab's replay settled reaches this tab's screens too: a refusal hands
        // them the server's task, a write that went asks them to reread (Codex r16 on #438).
        for (const write of state.writes)
          if (write.state === "failed" && before.get(write.id) === "pending")
            tellServerTask(
              write.failure?.current ?? null,
              "other",
              undefined,
              write.taskId,
            );
        const now = new Set(state.writes.map((w) => w.id));
        if ([...before.keys()].some((id) => !now.has(id)))
          tellServerTask(null, "other");
        if (
          !isNetworkFailing() &&
          state.writes.some((w) => w.state === "pending")
        )
          void replayQueue();
        else void replayOtherOrganizations();
      })
      .catch(() => undefined);
  };
// NOTE: what became of a comment posted offline, told to every tab, since the tab that wrote it may
// not be the one that replayed or dropped it: its thread shows the server's comment, or nothing
// (Codex r51 on #438).
type PostedNews = {
  kind: "posted";
  owner: string;
  from: string;
  comment: Record<string, unknown> | null;
  // NOTE: fazer-ai/projects#781. The organization it was written in: no thread of another one takes it.
  organization?: string | null;
};

function isPostedNews(value: unknown): value is PostedNews {
  return isRecord(value) && value.kind === "posted";
}

function applyPosted(news: PostedNews) {
  if (offlineUser() !== news.owner) return;
  if (news.organization && news.organization !== pageOrganizationId()) return;
  if (news.comment)
    replacePostedComment(news.from, news.comment as unknown as Comment);
  else forgetPostedComment(news.from);
}

function organizationOf(owner: string): string | null {
  if (!isOtherOrganization(owner)) return pageOrganizationId();
  return (
    knownOrganizationIds().find(
      (id) => organizationOwner(personOf(owner), id) === owner,
    ) ?? null
  );
}

function settlePosted(
  owner: string,
  from: string,
  comment: Record<string, unknown> | null,
) {
  const news: PostedNews = {
    kind: "posted",
    owner: personOf(owner),
    from,
    comment,
    organization: organizationOf(owner),
  };
  applyPosted(news);
  try {
    channel?.postMessage(news);
  } catch {
    // NOTE: the other tabs settle on their next read from the server.
  }
}

// NOTE: fazer-ai/projects#1126. What was written offline names people without access too, and every tab
// is told once it is sent, since the one that wrote it may not be the one that replayed it.
type NamedNews = {
  kind: "named";
  owner: string;
  on: "comment" | "task";
  answer: { id: string; withoutAccess: unknown };
  // NOTE: a task's number belongs to its organization, and tabs of several share the channel.
  organization: string | null;
};

function isNamedNews(value: unknown): value is NamedNews {
  return isRecord(value) && value.kind === "named";
}

function applyNamed({ owner, on, answer, organization }: NamedNews) {
  if (organization !== pageOrganizationId()) return;
  if (on === "comment") noteCommentWithoutAccess(answer, owner);
  else noteTaskWithoutAccess(answer, owner);
}

function settleNamed(
  owner: string,
  on: NamedNews["on"],
  answer: Record<string, unknown>,
) {
  const { id, withoutAccess } = answer;
  if (typeof id !== "string") return;
  if (!Array.isArray(withoutAccess) || withoutAccess.length === 0) return;
  const news: NamedNews = {
    kind: "named",
    owner: personOf(owner),
    on,
    answer: { id, withoutAccess },
    organization: organizationOf(owner),
  };
  applyNamed(news);
  try {
    channel?.postMessage(news);
  } catch {
    // NOTE: the other tabs only miss the notice.
  }
}

function told(owner: string | null = null) {
  if (owner === null || !isOtherOrganization(owner)) emit();
  try {
    channel?.postMessage("changed");
  } catch {
    // NOTE: the other tabs reload on their next write or replay.
  }
}

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function byOrder(a: QueuedWrite, b: QueuedWrite) {
  return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// NOTE: the last read of the store failed: what this tab holds may miss a write another tab kept,
// so no write goes straight to the server past it (Codex r59 on #438).
let unreadable = false;

export function queueUnreadable(): boolean {
  return unreadable;
}

async function readQueue(owner: string): Promise<QueueState> {
  const [entries, ids, commentIds, versions] = await Promise.all([
    listQueueEntries(owner, ENTRY),
    listQueueEntries(owner, IDS),
    listQueueEntries(owner, COMMENT_IDS),
    listQueueEntries(owner, VERSIONS),
  ]);
  return {
    writes: entries
      .flatMap(([, body]) => parse<QueuedWrite>(body) ?? [])
      .sort(byOrder),
    ids: Object.fromEntries(
      ids.flatMap(([key, body]) => {
        const id = parse<string>(body);
        return id === null ? [] : [[key.slice(IDS.length), id]];
      }),
    ),
    commentIds: Object.fromEntries(
      commentIds.flatMap(([key, body]) => {
        const id = parse<string>(body);
        return id === null ? [] : [[key.slice(COMMENT_IDS.length), id]];
      }),
    ),
    versions: Object.fromEntries(
      versions.flatMap(([key, body]) => {
        const kept = parse<KeptVersion | string>(body);
        const version = typeof kept === "string" ? kept : kept?.updatedAt;
        return typeof version === "string"
          ? [[key.slice(VERSIONS.length), version]]
          : [];
      }),
    ),
    answered: Object.fromEntries(
      versions.flatMap(([key, body]) => {
        const kept = parse<KeptVersion | string>(body);
        return kept && typeof kept === "object" && kept.task
          ? [[key.slice(VERSIONS.length), kept.task]]
          : [];
      }),
    ),
    keptAt: Object.fromEntries(
      versions.map(([key, body]) => {
        const kept = parse<KeptVersion | string>(body);
        return [
          key.slice(VERSIONS.length),
          kept && typeof kept === "object" ? (kept.at ?? 0) : 0,
        ];
      }),
    ),
  };
}

// NOTE: what the store holds for whoever is signed in now; null when nobody is, or this browser
// cannot keep the queue.
async function load(): Promise<string | null> {
  const owner = offlineUser();
  if (owner === null || !canKeepQueue()) {
    if (loadedFor !== null || state !== EMPTY) {
      state = EMPTY;
      loadedFor = null;
      emit();
    }
    return null;
  }
  // NOTE: the sign-in it loads for: a logout and a sign-in back as the same person while it reads
  // drop what it read (Codex r85 on #438).
  const loadingIn = identity;
  try {
    const read = await readQueue(owner);
    if (offlineUser() !== owner || identity !== loadingIn) return null;
    state = read;
    // NOTE: a write this tab adds goes after every one loaded, from any tab (Codex r8 on #438).
    for (const write of state.writes) lastAt = Math.max(lastAt, write.at);
    unreadable = false;
  } catch {
    if (offlineUser() !== owner || identity !== loadingIn) return null;
    unreadable = true;
    // NOTE: nothing was ever loaded for this person: the store is not taken as loaded, so the next
    // read tries it again instead of answering from an empty queue (Codex r79 on #438).
    if (loadedFor !== owner) {
      state = EMPTY;
      emit();
      return owner;
    }
  }
  loadedFor = owner;
  emit();
  return owner;
}

type KeptVersion = {
  updatedAt: string;
  task?: Record<string, unknown>;
  at?: number;
};

function entryKey(write: QueuedWrite): string {
  return `${ENTRY}${String(write.at).padStart(15, "0")}/${write.id}`;
}

// NOTE: the store loaded for whoever is signed in, and only when that is who made the write: a
// write that waited behind another queue operation while someone else signed in is not kept for
// them (Codex r7 on #438).
async function loadFor(expected: string | null | undefined): Promise<boolean> {
  const now = await load();
  return now !== null && (expected === undefined || now === expected);
}

// NOTE: every write to the store names whose it is, and is refused once that person is not the one
// signed in: a sign-out in another tab never gets the old person's writes written back.
async function persist(owner: string, write: QueuedWrite): Promise<void> {
  if (!signedIn(owner)) throw new Error("signed out");
  await putQueueEntry(owner, entryKey(write), JSON.stringify(write));
}

async function forget(owner: string, write: QueuedWrite): Promise<void> {
  if (!signedIn(owner)) throw new Error("signed out");
  await removeQueueEntry(owner, entryKey(write));
}

// NOTE: logout, someone else signing in or a 401 drop the store (#433), and the queue with it.
// NOTE: bumped whenever whose store it is changes, a logout and a sign-in back as the same person
// included: an answer to a request sent before is not written (Codex r79 on #438).
let identity = 0;

export function offlineIdentity(): number {
  return identity;
}

onOfflineIdentity(() => {
  identity += 1;
  loadedFor = null;
  state = EMPTY;
  emit();
  void serial(() => load()).catch(() => undefined);
});

export function isTemporaryId(id: string): boolean {
  return id.startsWith(TEMP_PREFIX);
}

// NOTE: fazer-ai/projects#1352. How a create the queue took stands now: waiting to be sent, sent, or
// neither (refused, or discarded).
export function queuedCreateState(id: string): "waiting" | "sent" | null {
  if (!isTemporaryId(realIdOf(id))) return "sent";
  return state.writes.some(
    (write) =>
      write.kind === "create" &&
      write.state === "pending" &&
      write.taskId === id,
  )
    ? "waiting"
    : null;
}

export function realIdOf(id: string): string {
  return state.ids[id] ?? id;
}

// NOTE: a write made with no connection: nobody answered (`ApiError` 0), not a refusal.
// NOTE: the same task before and after its temporary id is replaced by the server's, so a panel
// open on it keeps what is being typed (Codex r10 on #438).
// NOTE: the other ids the same task goes by: its real one and the temporary ones it was created
// offline under, whichever of them is given (Codex r102 and r103 on #438).
export function otherIdsOf(id: string): string[] {
  const real = realIdOf(id);
  const temps = Object.keys(state.ids).filter(
    (temp) => state.ids[temp] === real,
  );
  return [real, ...temps].filter((other) => other !== id);
}

export function sameTaskId(a: string, b: string): boolean {
  return a === b || realIdOf(a) === realIdOf(b);
}

// NOTE: no answer, or one cut off on its way: Eden rejects with the fetch's own TypeError when the
// body fails after the headers arrived (docs/modals.md), and that write may have landed too (Codex
// r26 on #438).
export function isOfflineFailure(error: unknown): boolean {
  return (
    (error instanceof ApiError && error.status === 0) ||
    error instanceof TypeError
  );
}

// NOTE: the object a queued write answered with, so a caller can say it waits instead of "saved".
export function isQueuedResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[QUEUED] === true
  );
}

// NOTE: a copy made of a queued answer stays queued: the marker is not enumerable, so a spread or a
// rest drops it (Codex r81 on #438).
export function markQueuedResult<T extends Record<string, unknown>>(
  value: T,
): T {
  return marked(value);
}

function marked<T extends Record<string, unknown>>(value: T): T {
  Object.defineProperty(value, QUEUED, { value: true, enumerable: false });
  return value;
}

// NOTE: a task created offline is one task under two ids once its create answered: the temporary
// one its queued writes carry and the real one callers write to now (Codex r2 on #438).
function sameTask(a: string | null, b: string): boolean {
  return a !== null && realIdOf(a) === realIdOf(b);
}

// NOTE: the queue as it is kept now, other tabs' writes included (Codex r41 on #438).
export async function refreshQueue(): Promise<void> {
  await serial(() => load()).catch(() => undefined);
}

export function hasPendingWrites(taskId: string | null): boolean {
  if (taskId === null) return false;
  return state.writes.some(
    (write) => write.state === "pending" && sameTask(write.taskId, taskId),
  );
}

// NOTE: fazer-ai/projects#1341. An edit of the task the server refused, kept until the person decides on
// it (`dismissWrite`, `redoWrite`): the server's task is not the one they meant to leave.
export function hasRefusedEdits(taskId: string): boolean {
  return state.writes.some(
    (write) =>
      write.state === "failed" &&
      write.kind !== "comment" &&
      sameTask(write.taskId, taskId),
  );
}

// NOTE: a project's thread has comments waiting, which a new one goes behind (Codex r15 on #438).
export function hasPendingProjectComments(projectId: string): boolean {
  return state.writes.some(
    (write) =>
      write.state === "pending" &&
      write.kind === "comment" &&
      write.local.entityType === "PROJECT" &&
      String(write.local.entityId) === projectId,
  );
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useQueuedWrites(): readonly QueuedWrite[] {
  return useSyncExternalStore(
    subscribe,
    () => state.writes,
    () => state.writes,
  );
}

// NOTE: fazer-ai/projects#1361. How a task is numbered on screen: by the id the server gave it, and by
// nothing while it waits to reach the server, since nobody can open or search the temporary id.
export function taskNumber(id: string): string | null {
  const real = realIdOf(id);
  return isTemporaryId(real) ? null : `#${real}`;
}

// NOTE: fazer-ai/projects#463 (Codex r1 on #506). The id a task goes by now, kept up to date: a
// task created offline takes the server's id when the queue sends it.
export function useRealIdOf(id: string): string {
  return useSyncExternalStore(
    subscribe,
    () => realIdOf(id),
    () => realIdOf(id),
  );
}

// NOTE: fazer-ai/projects#1366. A temporary id nothing stands behind on this device: its create was
// discarded, or was made on another one. False until the queue is read.
export function useTemporaryTaskGone(id: string): boolean {
  const gone = () =>
    loadedFor !== null &&
    isTemporaryId(realIdOf(id)) &&
    !state.writes.some((w) => w.kind === "create" && w.taskId === id);
  return useSyncExternalStore(subscribe, gone, gone);
}

export function queuedWritesNow(): readonly QueuedWrite[] {
  return state.writes;
}

// NOTE: a task as the server answered it, after a replay or for "Keep the server's" (Codex r1 on
// #438): the task snapshots take it and the open views reread. Null when only a reread is due.
// `saved`: this tab's own write replayed and the server saved it; `refused`: a conflict's task, or
// the one kept for "Keep the server's"; `other`: another tab's outcome (Codex r26 on #438).
export type ServerTaskOrigin = "saved" | "refused" | "other";
type ServerTaskListener = (
  task: Record<string, unknown> | null,
  origin: ServerTaskOrigin,
  // NOTE: for a write of this tab that was saved, the fields it wrote (Codex r38 on #438).
  wrote?: readonly string[],
  // NOTE: with no task, the one whose write was refused or dropped: what it laid goes from the
  // screens (Codex r68 on #438).
  taskId?: string,
  // NOTE: when the attempt that brought the task was sent (`tick()` in `taskParts.ts`): a read of
  // the same version sent after it stays (fazer-ai/projects#499).
  startedAt?: number,
) => void;
const serverTaskListeners = new Set<ServerTaskListener>();

export function onServerTask(listener: ServerTaskListener): () => void {
  serverTaskListeners.add(listener);
  return () => serverTaskListeners.delete(listener);
}

function tellServerTask(
  task: Record<string, unknown> | null,
  origin: ServerTaskOrigin,
  wrote?: readonly string[],
  taskId?: string | null,
  startedAt?: number,
) {
  for (const listener of serverTaskListeners)
    listener(task, origin, wrote, taskId ?? undefined, startedAt);
}

type CommentTargetRef = { type: "TASK" | "PROJECT"; id: string };
const commentListeners = new Set<(target: CommentTargetRef) => void>();

export function onCommentReplayed(
  listener: (target: CommentTargetRef) => void,
): () => void {
  commentListeners.add(listener);
  return () => commentListeners.delete(listener);
}

function tellCommentReplayed(target: CommentTargetRef) {
  for (const listener of commentListeners) listener(target);
}

// NOTE: test-only: a thread asked to reread as a replay asks it.
export function tellCommentReplayedForTests(target: CommentTargetRef) {
  tellCommentReplayed(target);
}

// NOTE: this tab, for the writes it makes.
const TAB = freshId();

function freshId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function nowIso(at: number): string {
  return new Date(at).toISOString();
}

function lastPendingOn(taskId: string): QueuedWrite | undefined {
  return state.writes.findLast(
    (write) =>
      sameTask(write.taskId, taskId) &&
      write.kind !== "comment" &&
      write.state === "pending",
  );
}

// NOTE: the freshest copy kept, with the writes still waiting on it laid over, each with its own
// fields: a read newer than the writes' own copies shows what the person sees (Codex r34 on #438).
async function cachedTask(id: string): Promise<Record<string, unknown> | null> {
  const pending = lastPendingOn(id);
  const server = isTemporaryId(id) ? null : await keptTask(id);
  if (!pending) return server;
  if (!server) {
    // NOTE: a task created here: its create with every write waiting on it, field by field, since
    // another tab's write may carry a copy made before this one's (Codex r90 on #438).
    const create = state.writes.find(
      (w) =>
        w.kind === "create" && w.state === "pending" && sameTask(w.taskId, id),
    );
    return create
      ? byTaskLocal(
          create,
          state.writes.filter((w) => w.state === "pending"),
        )
      : { ...pending.local };
  }
  return withQueued({ ...server, id: String(server.id ?? id) });
}

// NOTE: the task as this tab's screens hold it (the snapshot a confirmed save left), which may be
// newer than every copy kept: a save answered just before the connection went has not been read
// into the store yet (Codex r53 and r54 on #438).
type KnownTask = (id: string) => Record<string, unknown> | undefined;
let knownTask: KnownTask | null = null;

export function setKnownTask(next: KnownTask | null) {
  knownTask = next;
}

async function keptTask(id: string): Promise<Record<string, unknown> | null> {
  const own = await readCachedJson<Record<string, unknown>>(
    "GET",
    `/api/v1/tasks/${id}`,
  );
  const listed = await listedTask(id);
  const known = knownTask?.(id);
  let freshest: Record<string, unknown> | null = null;
  for (const candidate of [own, listed, known])
    if (
      candidate &&
      (!freshest ||
        String(candidate.updatedAt ?? "") > String(freshest.updatedAt ?? ""))
    )
      freshest = candidate;
  return freshest ? { ...freshest } : null;
}

// NOTE: a task seen only in a list (My tasks, Today, a project's board) has no copy of its own until
// its panel opens: the freshest of the lists kept holds it (Codex r4 on #438).
const LIST_READS = ["GET /api/v1/views/", "POST /api/v1/tasks/search"];

async function listedTask(id: string): Promise<Record<string, unknown> | null> {
  const owner = offlineUser();
  if (owner === null) return null;
  let found: Record<string, unknown> | null = null;
  for (const prefix of LIST_READS) {
    const lists = await listQueueEntries(owner, prefix).catch(
      () => [] as [string, string][],
    );
    for (const [, body] of lists) {
      const task = findTask(parse<unknown>(body), id);
      if (
        task &&
        (!found || String(task.updatedAt ?? "") > String(found.updatedAt ?? ""))
      )
        found = task;
    }
  }
  return found ? { ...found } : null;
}

function findTask(json: unknown, id: string): Record<string, unknown> | null {
  if (Array.isArray(json)) {
    for (const item of json) {
      const hit = findTask(item, id);
      if (hit) return hit;
    }
    return null;
  }
  if (!isRecord(json)) return null;
  if (isTaskLike(json) && json.id === id) return json;
  for (const value of Object.values(json)) {
    const hit = findTask(value, id);
    if (hit) return hit;
  }
  return null;
}

async function cachedList<T>(
  path: string,
  owner = offlineUser(),
): Promise<T[]> {
  const answer = await readCachedJson<T[] | { data?: T[] }>(
    "GET",
    path,
    "",
    owner,
  );
  if (Array.isArray(answer)) return answer;
  return answer?.data ?? [];
}

type Me = { user?: Record<string, unknown> | null };

// NOTE: every people list kept on this device: the picker asks with `kind` and `limit`, so the copy
// is under those keys, not the bare path (Codex r3 on #438).
async function cachedPeople(owner = offlineUser()): Promise<{ id: string }[]> {
  if (owner === null) return [];
  const lists = await listQueueEntries(owner, "GET /api/v1/p").catch(
    () => [] as [string, string][],
  );
  return lists.flatMap(([key, body]) => {
    if (!/^GET \/api\/v1\/(projects\/\d+\/)?people[ ?]/.test(key)) return [];
    const answer = parse<{ id: string }[] | { data?: { id: string }[] }>(body);
    return Array.isArray(answer) ? answer : (answer?.data ?? []);
  });
}
type CachedStatus = {
  id: string;
  workflowId?: string;
  category?: string;
  sortOrder?: number;
  isDefault?: boolean;
};

// NOTE: where a new or reopened task goes (the default status) and where `complete` takes one (the
// first DONE by order), as the server picks them, in the workflow given (a task's is its status's,
// a project's is on its tree node); without one, the default workflow, whose statuses come first in
// the list the board keeps (`GET /statuses?all=true`).
async function cachedStatuses(workflowId?: string, owner = offlineUser()) {
  const all = await cachedList<CachedStatus>(
    "/api/v1/statuses?all=true",
    owner,
  );
  const workflow = workflowId ?? all[0]?.workflowId;
  const statuses = all.filter((s) => s.workflowId === workflow);
  const byOrder = [...statuses].sort(
    (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0),
  );
  return {
    all,
    initial:
      statuses.find((s) => s.isDefault) ??
      statuses.find((s) => s.category === "TODO") ??
      statuses[0] ??
      null,
    done: byOrder.find((s) => s.category === "DONE") ?? null,
  };
}

async function myZone(owner = offlineUser()): Promise<string | null> {
  const me = await readCachedJson<Me>("GET", "/api/v1/me", "", owner);
  const zone = me?.user?.timezone;
  return typeof zone === "string" ? zone : null;
}

// NOTE: the fields a PATCH changes, applied to a task as the API answers it. Statuses and labels
// come from their own cached lists, people from what the task, the person and the cache name.
async function applyPatch(
  task: Record<string, unknown>,
  patch: Record<string, unknown>,
  owner = offlineUser(),
): Promise<Record<string, unknown>> {
  const next = { ...task };
  for (const field of ["title", "description", "allDay"])
    if (field in patch) next[field] = patch[field];
  if ("priority" in patch) next.priority = patch.priority ?? 0;
  const zone =
    (typeof task.timezone === "string" ? task.timezone : null) ??
    (await myZone(owner)) ??
    "UTC";
  const dates = (["dueAt", "startAt"] as const).filter((f) => f in patch);
  for (const field of dates) next[field] = dateValue(patch[field], zone);
  // NOTE: a whole day goes as a date and an exact time as an instant; the flag follows, as the
  // server sets it (Codex r2 on #438).
  if (!("allDay" in patch)) {
    const sent = dates
      .map((f) => patch[f])
      .filter((v) => typeof v === "string");
    if (sent.some((v) => DAY.test(v as string))) next.allDay = true;
    else if (sent.length > 0) next.allDay = false;
  }
  if (typeof patch.statusId === "string") {
    const statuses = (await cachedStatuses(undefined, owner)).all;
    const status = statuses.find((s) => s.id === patch.statusId);
    next.statusId = patch.statusId;
    if (status) {
      next.status = status;
      const done = status.category === "DONE";
      next.isOpen = !done && status.category !== "CANCELED";
      next.doneAt = done ? (next.doneAt ?? new Date().toISOString()) : null;
    }
  }
  // NOTE: a set is replaced (`labelIds`) or edited (`addLabelIds`/`removeLabelIds`, which the panel
  // and a label column send) (Codex r5 on #438); people and labels come from what the task and the
  // cached lists name.
  const labelIds = editedSet(task.labels, patch, "labelIds", "LabelIds");
  if (labelIds) {
    const labels = await cachedList<{ id: string }>("/api/v1/labels", owner);
    const known = new Map(
      [...((task.labels as { id: string }[]) ?? []), ...labels].map((l) => [
        l.id,
        l,
      ]),
    );
    next.labels = labelIds.flatMap((id) => {
      const label = known.get(id);
      return label ? [label] : [];
    });
  }
  const assigneeIds = editedSet(
    task.assignees,
    patch,
    "assigneeIds",
    "AssigneeIds",
  );
  if (assigneeIds) {
    const people = await cachedPeople(owner);
    const known = new Map(
      [...people, ...((task.assignees as { id: string }[]) ?? [])].map((a) => [
        a.id,
        a,
      ]),
    );
    const me = await readCachedJson<Me>("GET", "/api/v1/me", "", owner);
    if (me?.user && typeof me.user.id === "string")
      known.set(me.user.id, me.user as { id: string });
    next.assignees = assigneeIds.flatMap((id) => {
      const person = known.get(id);
      return person ? [person] : [];
    });
  }
  return next;
}

function editedSet(
  current: unknown,
  patch: Record<string, unknown>,
  replace: string,
  suffix: string,
): string[] | null {
  if (Array.isArray(patch[replace]))
    return (patch[replace] as unknown[]).map(String);
  const add = patch[`add${suffix}`];
  const remove = patch[`remove${suffix}`];
  if (!Array.isArray(add) && !Array.isArray(remove)) return null;
  const ids = new Set(idsOf(current) ?? []);
  for (const id of Array.isArray(add) ? add : []) ids.add(String(id));
  for (const id of Array.isArray(remove) ? remove : []) ids.delete(String(id));
  return [...ids];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// NOTE: a whole day is noon of that day in the task's own zone, as the server stores it (noon UTC
// reads as the next day in Auckland, Codex r2 on #438); an exact instant goes as it was sent. Only
// what the screen shows until the server's own answer replaces it.
function dateValue(value: unknown, zone: string): unknown {
  if (typeof value !== "string" || !DAY.test(value)) return value;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, 12);
  return new Date(guess - offsetMs(zone, guess)).toISOString();
}

function offsetMs(zone: string, at: number): number {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(new Date(at))
        .map((p) => [p.type, p.value]),
    );
    const wall = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    return wall - Math.floor(at / 1000) * 1000;
  } catch {
    return 0;
  }
}

// NOTE: on disk first; null when it did not land (no store, a full disk, someone else signed in),
// and then the caller keeps what the person typed (Codex r1 on #438).
async function enqueue(
  madeIn: number,
  write: Omit<QueuedWrite, "id" | "at" | "state">,
): Promise<QueuedWrite | null> {
  const owner = loadedFor;
  if (owner === null || identity !== madeIn) return null;
  lastAt = Math.max(Date.now(), lastAt + 1);
  const entry: QueuedWrite = {
    ...write,
    id: freshId(),
    at: lastAt,
    state: "pending",
    tab: TAB,
  };
  try {
    await persist(owner, entry);
  } catch {
    return null;
  }
  // NOTE: a logout while it was kept: the store it went into is the old sign-in's (Codex r83 on
  // #438).
  if (identity !== madeIn) {
    await forget(owner, entry).catch(() => undefined);
    return null;
  }
  state = { ...state, writes: [...state.writes, entry] };
  told();
  // NOTE: a pass running now may already have seen the queue empty and be on its way out: it runs
  // once more (Codex r4 on #438).
  if (replaying) replayAgain = true;
  // NOTE: kept while the connection reads as healthy (an answer cut off after its headers): no
  // reconnect is coming to send it, so a pass is started here (Codex r27 on #438).
  else if (!isNetworkFailing())
    setTimeout(() => {
      if (!isNetworkFailing()) void replayQueue();
    }, 0);
  return entry;
}

// NOTE: fazer-ai/projects#1366. The refused create a task still stands on: it has no other copy, so
// what is changed on it goes with that create.
function refusedCreateOf(taskId: string): QueuedWrite | undefined {
  return state.writes.find(
    (w) =>
      w.kind === "create" && w.state === "failed" && sameTask(w.taskId, taskId),
  );
}

const ID_SETS = [
  ["labelIds", "LabelIds"],
  ["assigneeIds", "AssigneeIds"],
] as const;

// NOTE: one edit after another, as one edit: a later value wins, and a set's additions and removals
// add up, the later one's word on an id being the one that counts.
function mergedPatch(
  first: Record<string, unknown>,
  then: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...first, ...then };
  for (const [replace, suffix] of ID_SETS) {
    const [add, remove] = [`add${suffix}`, `remove${suffix}`];
    if (Array.isArray(then[replace])) {
      delete merged[add];
      delete merged[remove];
      continue;
    }
    if (Array.isArray(first[replace])) {
      merged[replace] =
        editedSet(first[replace], then, replace, suffix) ?? first[replace];
      delete merged[add];
      delete merged[remove];
      continue;
    }
    const added = idsOf(then[add]) ?? [];
    const removed = idsOf(then[remove]) ?? [];
    for (const [key, now, against] of [
      [add, added, removed],
      [remove, removed, added],
    ] as const) {
      const before = (idsOf(first[key]) ?? []).filter(
        (id) => !against.includes(id),
      );
      const all = [...new Set([...before, ...now])];
      if (all.length > 0) merged[key] = all;
      else delete merged[key];
    }
  }
  return merged;
}

// NOTE: what a task's create takes of an edit, and the rest.
function intoCreate(
  body: Record<string, unknown>,
  patch: Record<string, unknown>,
): { body: Record<string, unknown>; rest: Record<string, unknown> } {
  const next = { ...body };
  const rest = { ...patch };
  for (const field of ["title", ...CREATE_FIELDS])
    if (field in rest && field !== "allDay") {
      next[field] = rest[field];
      delete rest[field];
    }
  for (const [replace, suffix] of ID_SETS) {
    const ids = editedSet(next[replace] ?? [], patch, "", suffix);
    if (!ids) continue;
    next[replace] = ids;
    delete rest[`add${suffix}`];
    delete rest[`remove${suffix}`];
  }
  return { body: next, rest };
}

// NOTE: the refused create with an edit of its task in it.
async function withEdit(
  create: QueuedWrite,
  {
    ifUpdatedAt: _version,
    occurrence: _occurrence,
    ...patch
  }: Record<string, unknown>,
  owner = offlineUser(),
): Promise<QueuedWrite> {
  const local = await applyPatch(create.local, patch, owner);
  const unsure = create.sentAt !== undefined;
  // NOTE: fazer-ai/projects#1369. A repeating task made already done is born closed, with nothing recorded
  // and its date where it was. Its completion goes after the create, where the server records the
  // occurrence and moves the task to the next date.
  const completes =
    "statusId" in patch && local.doneAt !== null && !!create.body.recurrence;
  const { statusId, ...others } = patch;
  const { body, rest } = unsure
    ? { body: create.body, rest: patch }
    : intoCreate(create.body, completes ? others : patch);
  if (completes) rest.statusId = statusId;
  // NOTE: a new status takes the place of the one kept, also when it goes into the create.
  const { statusId: earlier, ...before } = create.edits?.patch ?? {};
  if (earlier !== undefined && !("statusId" in patch))
    before.statusId = earlier;
  const kept = mergedPatch(before, rest);
  if (Object.keys(kept).length === 0) {
    const { edits: _edits, ...plain } = create;
    return { ...plain, body, local };
  }
  // NOTE: fazer-ai/projects#1381. What is kept was made on the task as the create makes it: as it shows,
  // less what another kept edit had already changed, which would read as someone else's change once the
  // create is accepted.
  const taken = Object.fromEntries(
    Object.entries(patch).filter(([field]) => !(field in rest)),
  );
  const born = await applyPatch(
    { ...create.local, ...create.edits?.seen },
    taken,
    owner,
  );
  const seen: Record<string, unknown> = {};
  for (const field of Object.keys(kept).map(taskFieldOf))
    if (field !== null) seen[field] = born[field] ?? null;
  return { ...create, body, local, edits: { patch: kept, seen } };
}

// NOTE: under the replay's lock, on the queue as it is kept, as a redo: another tab may be sending the
// create again. Null when it is no longer refused, and the edit goes behind it as any other.
async function editRefusedCreate(
  taskId: string,
  patch: Record<string, unknown>,
  madeIn: number,
): Promise<Record<string, unknown> | null> {
  const owner = loadedFor;
  if (owner === null || identity !== madeIn) return null;
  let local: Record<string, unknown> | null = null;
  await exclusively(owner, () =>
    serial(async () => {
      if ((await load()) !== owner || unreadable || identity !== madeIn) return;
      const create = refusedCreateOf(taskId);
      if (!create) return;
      const next = await withEdit(create, patch);
      await persist(owner, next);
      if (identity !== madeIn) return;
      state = {
        ...state,
        writes: state.writes.map((w) => (w.id === create.id ? next : w)),
      };
      told();
      local = next.local;
    }),
  );
  return local;
}

export async function queuePatch(
  ...args: Parameters<typeof queueEdit>
): Promise<Record<string, unknown> | null> {
  const [taskId, patch, , , owner] = args;
  const madeIn = identity;
  if (!(await serial(() => loadFor(owner)))) return null;
  // NOTE: refused while the edit waited its turn, or sent again: each way is asked once more.
  for (let pass = 0; pass < 2; pass++) {
    if (refusedCreateOf(taskId)) {
      const local = await editRefusedCreate(taskId, patch, madeIn);
      if (local) return marked(local);
    }
    if (identity !== madeIn) return null;
    const queued = await queueEdit(...args);
    if (queued || !refusedCreateOf(taskId)) return queued;
  }
  return null;
}

// NOTE: a field PATCH with no connection, or behind writes to the same task still waiting. Answers
// the task as changed here, or null when this task was never read on this device (nothing to show
// it on, and nothing to compare against when it replays). `attempted`: the request already went out
// once under `key`, and it may have landed; the queued one carries a precondition the first did not,
// so it goes under a key of its own, and a 409 whose task already has these values is that first
// request having landed (Codex r1 on #438).
function queueEdit(
  taskId: string,
  patch: Record<string, unknown>,
  key: string,
  attempted = false,
  // NOTE: who made the write: the queue keeps it only for them (Codex r7 on #438).
  owner?: string | null,
  // NOTE: the version of the task this tab showed when the edit was made: another tab may have
  // kept a newer copy since, and an edit made on the older one must meet that change as a
  // conflict (Codex r13 on #438).
  madeOn?: string,
): Promise<Record<string, unknown> | null> {
  // NOTE: the sign-in it was made under: one after a logout, the same person's too, keeps nothing
  // of it (Codex r83 on #438).
  const madeIn = identity;
  return serial(async () => {
    if (!(await loadFor(owner))) return null;
    // NOTE: a create that replayed while the edit was being prepared gave the task its real id
    // (Codex r16 on #438).
    const madeOnTemp = isTemporaryId(taskId);
    taskId = realIdOf(taskId);
    const task = await cachedTask(taskId);
    if (!task) return null;
    const after = lastPendingOn(taskId)?.id ?? null;
    // NOTE: and the version the edit was made on is this device's own, of the task before it had
    // one on the server: the create's answer, kept as the task's copy, stands for it (Codex r93 on
    // #438).
    const fabricated = madeOnTemp && !isTemporaryId(taskId) && after === null;
    // NOTE: the version this edit was made on. Behind a write still waiting, the replay takes it
    // from that write's answer, so the person's own earlier change is not a conflict.
    // NOTE: a precondition the caller sent is kept: a newer copy on this device is not what the
    // edit was made on (Codex r10 on #438).
    const ifUpdatedAt =
      after !== null
        ? undefined
        : fabricated
          ? typeof task.updatedAt === "string"
            ? task.updatedAt
            : undefined
          : typeof patch.ifUpdatedAt === "string"
            ? patch.ifUpdatedAt
            : madeOn !== undefined
              ? madeOn
              : typeof task.updatedAt === "string"
                ? task.updatedAt
                : undefined;
    const local = await applyPatch(task, patch);
    const seen =
      after === null
        ? undefined
        : Object.fromEntries(
            [...new Set(Object.keys(patch).map(taskFieldOf))]
              .filter((field): field is string => field !== null)
              .map((field) => [field, task[field] ?? null]),
          );
    // NOTE: the person's zone, for the view rows its dates move (Codex r17 on #438).
    // NOTE: for every edit: a conflict's task, kept for "Keep the server's", may carry dates someone
    // else changed (Codex r46 on #438).
    const zone = (await readCachedJson<Me>("GET", "/api/v1/me"))?.user
      ?.timezone;
    const behind =
      after !== null &&
      madeOn !== undefined &&
      typeof task.updatedAt === "string" &&
      madeOn < task.updatedAt;
    const activeProject =
      typeof zone === "string" && typeof task.projectId === "string"
        ? await projectActive(task.projectId)
        : false;
    const entry = await enqueue(madeIn, {
      ...(typeof zone === "string" && { zone }),
      ...(behind && { behind }),
      ...(activeProject && { activeProject }),
      key: attempted ? freshId() : key,
      kind: "patch",
      method: "PATCH",
      path: `/api/v1/tasks/${taskId}`,
      body: { ...patch, ...(ifUpdatedAt !== undefined && { ifUpdatedAt }) },
      taskId,
      local,
      after,
      ...(seen && { seen }),
    });
    return entry ? marked(local) : null;
  });
}

// NOTE: fazer-ai/projects#1366. Completing or reopening a task whose create was refused is a change of its
// status like any other, and goes with the create. Null when the create is not refused.
async function statusIntoCreate(
  taskId: string,
  to: "done" | "initial",
  key: string,
  owner?: string | null,
): Promise<Record<string, unknown> | null> {
  if (!(await serial(() => loadFor(owner)))) return null;
  const create = refusedCreateOf(taskId);
  if (!create) return null;
  const status = (await cachedStatuses(workflowOfTask(create.local)))[to];
  return status
    ? queuePatch(taskId, { statusId: status.id }, key, false, owner)
    : null;
}

export async function queueComplete(
  ...args: Parameters<typeof queueCompletion>
): Promise<Record<string, unknown> | null> {
  const [taskId, , key, owner] = args;
  const task = await statusIntoCreate(taskId, "done", key, owner);
  return task ? marked({ task, rolled: null }) : queueCompletion(...args);
}

export async function queueReopen(
  ...args: Parameters<typeof queueReopening>
): Promise<Record<string, unknown> | null> {
  const [taskId, , key, owner] = args;
  return (
    (await statusIntoCreate(taskId, "initial", key, owner)) ??
    queueReopening(...args)
  );
}

function queueCompletion(
  taskId: string,
  body: Record<string, unknown>,
  key: string,
  // NOTE: who made the write: the queue keeps it only for them (Codex r7 on #438).
  owner?: string | null,
  // NOTE: the request already went out once under `key` with no answer (Codex r13 on #438), and
  // when it started (Codex r20 on #438).
  attempted = false,
  firstSentAt?: number,
): Promise<Record<string, unknown> | null> {
  // NOTE: the sign-in it was made under: one after a logout, the same person's too, keeps nothing
  // of it (Codex r83 on #438).
  const madeIn = identity;
  return serial(async () => {
    if (!(await loadFor(owner))) return null;
    // NOTE: a create another tab saved gave the task its real id, which this tab learns on loading
    // (Codex r42 on #438).
    taskId = realIdOf(taskId);
    const task = await cachedTask(taskId);
    if (!task) return null;
    // NOTE: a recurring task rolls on the server; here it shows as completed, in the status
    // `complete` takes it to, until the answer says where the next occurrence is.
    const { done } = await cachedStatuses(workflowOfTask(task));
    const local = {
      ...task,
      ...(done && { statusId: done.id, status: done }),
      isOpen: false,
      doneAt: new Date().toISOString(),
    };
    const zone = (await readCachedJson<Me>("GET", "/api/v1/me"))?.user
      ?.timezone;
    const entry = await enqueue(madeIn, {
      ...(attempted && { sentAt: firstSentAt ?? Date.now() }),
      // NOTE: the person's zone, for the group the answer's next occurrence goes to (Codex r33 on
      // #438).
      ...(typeof zone === "string" && { zone }),
      key,
      kind: "complete",
      method: "POST",
      path: `/api/v1/tasks/${taskId}/complete`,
      body,
      taskId,
      local,
      after: lastPendingOn(taskId)?.id ?? null,
    });
    // NOTE: the answer `complete` gives, `{ task, rolled }` (Codex r2 on #438).
    // NOTE: the task inside is marked too, so whatever keeps it knows it is not the server's (Codex
    // r53 on #438).
    return entry ? marked({ task: marked(local), rolled: null }) : null;
  });
}

function queueReopening(
  taskId: string,
  body: Record<string, unknown>,
  key: string,
  // NOTE: who made the write: the queue keeps it only for them (Codex r7 on #438).
  owner?: string | null,
  // NOTE: the request already went out once under `key` with no answer (Codex r13 on #438), and
  // when it started (Codex r20 on #438).
  attempted = false,
  firstSentAt?: number,
): Promise<Record<string, unknown> | null> {
  // NOTE: the sign-in it was made under: one after a logout, the same person's too, keeps nothing
  // of it (Codex r83 on #438).
  const madeIn = identity;
  return serial(async () => {
    if (!(await loadFor(owner))) return null;
    // NOTE: a create another tab saved gave the task its real id, which this tab learns on loading
    // (Codex r42 on #438).
    taskId = realIdOf(taskId);
    const task = await cachedTask(taskId);
    if (!task) return null;
    // NOTE: back in the default status, where `reopen` takes it.
    const { initial } = await cachedStatuses(workflowOfTask(task));
    const local = {
      ...task,
      ...(initial && { statusId: initial.id, status: initial }),
      isOpen: true,
      doneAt: null,
    };
    const zone = (await readCachedJson<Me>("GET", "/api/v1/me"))?.user
      ?.timezone;
    // NOTE: whether the views that leave archived projects out take it back in (Codex r82 on #438).
    const activeProject =
      typeof zone === "string" && typeof task.projectId === "string"
        ? await projectActive(task.projectId)
        : false;
    const entry = await enqueue(madeIn, {
      ...(attempted && { sentAt: firstSentAt ?? Date.now() }),
      ...(typeof zone === "string" && { zone }),
      ...(activeProject && { activeProject }),
      key,
      kind: "reopen",
      method: "POST",
      path: `/api/v1/tasks/${taskId}/reopen`,
      body,
      taskId,
      local,
      after: lastPendingOn(taskId)?.id ?? null,
    });
    return entry ? marked(local) : null;
  });
}

const RELATIVE_DAYS: Record<string, number> = {
  today: 0,
  hoje: 0,
  tomorrow: 1,
  amanhã: 1,
};

// NOTE: `today`/`tomorrow` (and `hoje`/`amanhã`) become the date they mean on the person's calendar
// when the task is created or its dates edited (Postpone sends `tomorrow`), before the first attempt, so a replay on a later day sends the day that
// was shown, under the same key (Codex r1 on #438). Without the person's zone kept on this device
// the words go as typed: the queue cannot take that create anyway.
export async function frozenDates(
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const words = (["dueAt", "startAt"] as const).filter(
    (field) =>
      typeof body[field] === "string" &&
      (body[field] as string).toLowerCase() in RELATIVE_DAYS,
  );
  if (words.length === 0) return body;
  const me = await readCachedJson<Me>("GET", "/api/v1/me");
  const zone = me?.user?.timezone;
  if (typeof zone !== "string") return body;
  const out: Record<string, unknown> = { ...body };
  for (const field of words) {
    const shift = RELATIVE_DAYS[(body[field] as string).toLowerCase()] ?? 0;
    out[field] = calendarDay(zone, shift);
  }
  return out;
}

// NOTE: today from the date's parts, not from how a locale formats it, which changes between
// browsers (Codex r104 on #438).
function calendarDay(zone: string, shift: number): string {
  const today = dayInZone(new Date(), zone);
  const day = new Date(`${today}T12:00:00.000Z`);
  day.setUTCDate(day.getUTCDate() + shift);
  return day.toISOString().slice(0, 10);
}

const CREATE_FIELDS = [
  "statusId",
  "labelIds",
  "assigneeIds",
  "priority",
  "description",
  "startAt",
  "dueAt",
  "allDay",
];

// NOTE: a task created with no connection gets a temporary id; every write queued on it after is
// sent with the id the server gives it. It shows with what was submitted (a status column's
// status, a label column's label, an assignee's column), on the cached lists.
export function queueCreate(
  body: Record<string, unknown>,
  key: string,
  // NOTE: who made the write: the queue keeps it only for them (Codex r7 on #438).
  owner?: string | null,
  // NOTE: the request already went out once under `key` with no answer (Codex r13 on #438), and
  // when it started (Codex r20 on #438).
  attempted = false,
  firstSentAt?: number,
): Promise<Record<string, unknown> | null> {
  // NOTE: the sign-in it was made under: one after a logout, the same person's too, keeps nothing
  // of it (Codex r83 on #438).
  const madeIn = identity;
  return serial(async () => {
    if (!(await loadFor(owner))) return null;
    const me = await readCachedJson<Me>("GET", "/api/v1/me");
    if (!me?.user) return null;
    const tree = await cachedTree();
    const projectId =
      typeof body.projectId === "string" ? body.projectId : personalOf(tree);
    const project = projectId ? findProject(tree, projectId) : null;
    const status = (
      await cachedStatuses(
        projectId ? workflowOfProject(tree, projectId) : undefined,
      )
    ).initial;
    // NOTE: a task shows with its status, or not at all: the panel reads `status.id` (Codex r45 on
    // #438).
    if (!status) return null;
    // NOTE: a task shows with its project, or not at all: rows and the panel read `project.id`
    // (Codex r6 on #438).
    if (!project) return null;
    const at = Date.now();
    const id = `${TEMP_PREFIX}${key}`;
    const base: Record<string, unknown> = {
      id,
      projectId,
      project,
      statusId: status?.id ?? null,
      status,
      title: body.title,
      description: null,
      descriptionFormat: "MARKDOWN",
      descriptionText: null,
      mentionUserIds: [],
      priority: 0,
      startAt: null,
      dueAt: null,
      allDay: false,
      // NOTE: the zone a whole day is read in: the one sent, or the person's, as the server
      // defaults it (Codex r2 on #438).
      timezone:
        (typeof body.timezone === "string" ? body.timezone : null) ??
        (typeof me.user.timezone === "string" ? me.user.timezone : "UTC"),
      doneAt: null,
      doneById: null,
      isOpen: true,
      sortOrder: 0,
      createdById: me.user.id,
      createdBy: me.user,
      createdVia: "WEB",
      assignees: [],
      labels: [],
      // NOTE: the Gantt reads a task's links (Codex r12 on #438).
      links: [],
      recurrence: null,
      createdAt: nowIso(at),
      updatedAt: nowIso(at),
    };
    const submitted = Object.fromEntries(
      CREATE_FIELDS.filter((field) => field in body).map((field) => [
        field,
        body[field],
      ]),
    );
    const local = await applyPatch(base, submitted);
    const entry = await enqueue(madeIn, {
      ...(attempted && { sentAt: firstSentAt ?? Date.now() }),
      key,
      kind: "create",
      // NOTE: the lists that leave archived projects out leave this task out too (Codex r33 on
      // #438).
      ...(!isArchivedIn(tree, project.id) && { activeProject: true }),
      method: "POST",
      path: "/api/v1/tasks",
      body,
      taskId: id,
      local,
      after: null,
      ...(typeof me.user.timezone === "string" && { zone: me.user.timezone }),
    });
    return entry ? marked(local) : null;
  });
}

// NOTE: the tree as the sidebar asks it, `?includeArchived=false` or `true`: every copy kept, under
// whatever query (Codex r6 on #438).
async function cachedTree(owner = offlineUser()): Promise<TreeNode[]> {
  if (owner === null) return [];
  const copies = await listQueueEntries(
    owner,
    "GET /api/v1/projects/tree",
  ).catch(() => [] as [string, string][]);
  return copies
    .filter(([key]) => /^GET \/api\/v1\/projects\/tree[ ?]/.test(key))
    .flatMap(([, body]) => nodesOf(parse<unknown>(body)));
}

type TreeNode = {
  id: string;
  title?: string;
  kind?: string;
  workflowId?: string;
  archivedAt?: string | null;
  children?: TreeNode[];
};

// NOTE: a project the kept tree shows and does not mark archived; one it does not show is not taken
// for active. Archiving reads the task's own project only (`activeProjectFilter`).
async function projectActive(
  projectId: string,
  owner = offlineUser(),
): Promise<boolean> {
  const node = (await cachedTree(owner)).find((n) => n.id === projectId);
  return node !== undefined && (node.archivedAt ?? null) === null;
}

function nodesOf(tree: unknown): TreeNode[] {
  const roots = Array.isArray(tree)
    ? tree
    : ((tree as { data?: unknown[] } | null)?.data ?? []);
  const out: TreeNode[] = [];
  const walk = (nodes: unknown[]) => {
    for (const node of nodes as TreeNode[]) {
      out.push(node);
      if (Array.isArray(node.children)) walk(node.children);
    }
  };
  walk(roots);
  return out;
}

function personalOf(tree: unknown): string | null {
  return nodesOf(tree).find((node) => node.kind === "PERSONAL")?.id ?? null;
}

function findProject(tree: unknown, id: string) {
  const node = nodesOf(tree).find((n) => n.id === id);
  return node ? { id: node.id, title: node.title, kind: node.kind } : null;
}

function workflowOfProject(tree: unknown, id: string): string | undefined {
  return nodesOf(tree).find((n) => n.id === id)?.workflowId;
}

function workflowOfTask(task: Record<string, unknown>): string | undefined {
  const status = task.status as { workflowId?: unknown } | undefined;
  return typeof status?.workflowId === "string" ? status.workflowId : undefined;
}

function isArchivedIn(tree: unknown, id: string): boolean {
  return (nodesOf(tree).find((n) => n.id === id)?.archivedAt ?? null) !== null;
}

export function queueComment(
  target: { type: "TASK" | "PROJECT"; id: string },
  body: string,
  key: string,
  // NOTE: who made the write: the queue keeps it only for them (Codex r7 on #438).
  owner?: string | null,
  // NOTE: the request already went out once under `key` with no answer (Codex r13 on #438), and
  // when it started (Codex r20 on #438).
  attempted = false,
  firstSentAt?: number,
): Promise<Record<string, unknown> | null> {
  // NOTE: the sign-in it was made under: one after a logout, the same person's too, keeps nothing
  // of it (Codex r83 on #438).
  const madeIn = identity;
  return serial(async () => {
    if (!(await loadFor(owner))) return null;
    const me = await readCachedJson<Me>("GET", "/api/v1/me");
    if (!me?.user) return null;
    const at = Date.now();
    const local: Record<string, unknown> = {
      id: `${TEMP_PREFIX}${key}`,
      entityType: target.type,
      entityId: target.id,
      authorId: me.user.id,
      author: me.user,
      authorVia: "WEB",
      body,
      parentId: null,
      mentionUserIds: [],
      mentionedHandles: [],
      // NOTE: a comment's reactions are always a list; the thread maps them (Codex r49 on #438).
      reactions: [],
      editedAt: null,
      editedBy: null,
      createdAt: nowIso(at),
      updatedAt: nowIso(at),
    };
    const entry = await enqueue(madeIn, {
      ...(attempted && { sentAt: firstSentAt ?? Date.now() }),
      key,
      kind: "comment",
      method: "POST",
      path:
        target.type === "TASK"
          ? `/api/v1/tasks/${target.id}/comments`
          : `/api/v1/projects/${target.id}/comments`,
      body: { body },
      taskId: target.type === "TASK" ? target.id : null,
      local,
      after: null,
    });
    return entry ? marked(local) : null;
  });
}

// NOTE: fazer-ai/projects#458. A reply, filed under its root: it goes to the comment answered, whose
// temporary id, when that comment is itself still waiting, the replay swaps for the server's.
export function queueReply(
  target: { type: "TASK" | "PROJECT"; id: string },
  answered: { id: string; rootId: string },
  body: string,
  key: string,
  owner?: string | null,
  attempted = false,
  firstSentAt?: number,
): Promise<Record<string, unknown> | null> {
  const madeIn = identity;
  return serial(async () => {
    if (!(await loadFor(owner))) return null;
    const me = await readCachedJson<Me>("GET", "/api/v1/me");
    if (!me?.user) return null;
    const at = Date.now();
    const local: Record<string, unknown> = {
      id: `${TEMP_PREFIX}${key}`,
      entityType: target.type,
      entityId: target.id,
      authorId: me.user.id,
      author: me.user,
      authorVia: "WEB",
      body,
      parentId: answered.rootId,
      mentionUserIds: [],
      mentionedHandles: [],
      reactions: [],
      editedAt: null,
      editedBy: null,
      createdAt: nowIso(at),
      updatedAt: nowIso(at),
    };
    const entry = await enqueue(madeIn, {
      ...(attempted && { sentAt: firstSentAt ?? Date.now() }),
      key,
      kind: "comment",
      method: "POST",
      path: `/api/v1/comments/${answered.id}/replies`,
      // NOTE: fazer-ai/projects#1317. As `postReply` sends it: a thread a merge moved meanwhile is
      // refused (409 `comment_moved`), and the reply stays here, refused, with the server's reason.
      body:
        target.type === "TASK" && !isTemporaryId(target.id)
          ? { body, taskId: target.id }
          : { body },
      taskId: target.type === "TASK" ? target.id : null,
      local,
      after: null,
    });
    return entry ? marked(local) : null;
  });
}

function realIdsOf(from: QueueState): Record<string, string> {
  return { ...from.ids, ...from.commentIds };
}

// NOTE: fazer-ai/projects#458. The id a comment written offline has on the server, once it has one.
export function realCommentIdOf(id: string): string {
  return state.commentIds[id] ?? id;
}

function withRealIds(text: string, ids: Record<string, string>): string {
  let out = text;
  for (const [temp, real] of Object.entries(ids))
    out = out.split(temp).join(real);
  return out;
}

let replaying: Promise<void> | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let retryMs = 0;

// NOTE: a 5xx or a 429 answered, so the connection counts as back and no reconnect will come to
// resume the pass: it is tried again after `Retry-After`, or after a delay that doubles up to five
// minutes (Codex r2 on #438).
function retryLater(response?: Response) {
  if (retry !== null) return;
  const after = Number(response?.headers.get("retry-after"));
  retryMs = Math.min(Math.max(retryMs * 2, 15_000), 300_000);
  retry = setTimeout(
    () => {
      retry = null;
      void replayQueue();
    },
    Number.isFinite(after) && after > 0 ? after * 1000 : retryMs,
  );
}

// NOTE: one tab replays a person's queue at a time (the Web Locks API where there is one), so two
// tabs never send the same write and read each other's "still running" as a refusal.
async function exclusively(owner: string, run: () => Promise<void>) {
  const locks = (
    typeof navigator === "undefined"
      ? undefined
      : (navigator as { locks?: LockManager }).locks
  ) as LockManager | undefined;
  if (!locks?.request) return run();
  await locks.request(`projects-offline-queue-${owner}`, run);
}

// NOTE: how long a send waits for a sign-in to end: past it the pass stops and is tried again later.
export const SIGN_IN_HOLD_MS = 20000;

// NOTE: how long a send holds the session lock: well under the wait a sign-in gives the lock before it
// goes without it, so no sign-in runs while a write is on its way (Codex r107 on #438). One cut there
// may have landed; it goes again under its key.
export const SEND_WAIT_MS = 10000;
let sendWaitMs = SEND_WAIT_MS;

export function setSendWaitForTests(ms: number | null): void {
  sendWaitMs = ms ?? SEND_WAIT_MS;
}

async function outsideSignIn<T>(run: () => Promise<T>): Promise<T | "stop"> {
  const locks = (
    typeof navigator === "undefined"
      ? undefined
      : (navigator as { locks?: LockManager }).locks
  ) as LockManager | undefined;
  if (!locks?.request) return run();
  try {
    return (await locks.request(
      SESSION_LOCK,
      { mode: "shared", signal: AbortSignal.timeout(SIGN_IN_HOLD_MS) },
      run,
    )) as T;
  } catch {
    retryLater();
    return "stop";
  }
}

// NOTE: oldest first, one at a time, so the writes to one task reach the server in the order they
// were made. A request nobody answers stops the pass (the next reconnect resumes it); a 5xx, a 429
// or an answer that cannot be read too, since the server may take it next time. A refusal (4xx)
// leaves the write failed, with its reason, and goes on. The pass belongs to the person signed in
// when it began: once someone else is (another tab can sign in), it stops before the next request
// and writes nothing about the answer it was waiting on (Codex r1 on #438).
let replayAgain = false;

export function replayQueue(): Promise<void> {
  // NOTE: a call during a pass runs another once it ends: the pass may be stopping on a failure
  // while this call comes from the connection being back (Codex r19 on #438).
  if (replaying) {
    replayAgain = true;
    return replaying;
  }
  // NOTE: checked before the pass is stored: a pass that ended at once would clear `replaying`
  // before it was set, and every later call would get that settled pass back (Codex r18 on #438).
  const owner = offlineUser();
  if (owner === null || !canKeepQueue()) return Promise.resolve();
  replayAgain = false;
  replaying = (async () => {
    try {
      await exclusively(owner, () => replayAs(owner));
    } finally {
      replaying = null;
      if (replayAgain) void replayQueue();
      else void replayOtherOrganizations();
    }
  })();
  return replaying;
}

async function replayAs(owner: string) {
  if ((await serial(() => load())) !== owner) return;
  // NOTE: a queue that could not be read may have been replayed by another tab: what this tab holds
  // is not sent (Codex r71 on #438), and the read is tried again later, since no reconnect may come
  // (Codex r78 on #438).
  if (unreadable) {
    retryLater();
    return;
  }
  if (retry !== null) {
    clearTimeout(retry);
    retry = null;
  }
  await drain(owner);
}

async function drain(owner: string, organization?: OrganizationRef) {
  for (;;) {
    if (!signedIn(owner)) return;
    const { writes } = stateOf(owner);
    // NOTE: never a write before the one it was made after, whatever order the entries loaded in.
    const write = writes.find(
      (w) =>
        w.state === "pending" &&
        !writes.some((p) => p.id === w.after && p.state === "pending"),
    );
    if (!write) {
      // NOTE: a write being added waits behind the last answer's bookkeeping: it is let in before
      // the pass decides the queue is empty (Codex r4 on #438).
      await serial(async () => undefined);
      if (stateOf(owner).writes.some((w) => w.state === "pending")) continue;
      return;
    }
    // NOTE: a write the store could not keep or drop (a transaction that aborted) is tried again
    // later: the connection may be healthy, so no reconnect comes to resume it (Codex r74 on #438).
    const outcome = await send(write, owner, organization).catch(() => {
      retryLater();
      return "stop" as const;
    });
    if (outcome === "stop") return;
    // NOTE: the server is answering again: the next delay starts over.
    retryMs = 0;
  }
}

type OrganizationRef = { id: string; slug: string };

// NOTE: fazer-ai/projects#781. What waits in the person's other organizations on this device goes from
// this page too, each queue with its own organization's slug and into its own store: a tab that moved
// to another organization offline does not hold back what was written in the one it left. By the
// queue's own code, on the state its owner names, and under the person's one lock, so a tab open at
// that organization never sends the same write. The page's screens are told nothing. After the page's
// own queue, on the same occasions.
let replayingOthers: Promise<void> | null = null;
let othersAgain = false;

export function replayOtherOrganizations(): Promise<void> {
  if (replayingOthers) {
    othersAgain = true;
    return replayingOthers;
  }
  const person = offlineUser();
  const here = pageOrganizationId();
  if (person === null || here === null || !canKeepQueue())
    return Promise.resolve();
  // NOTE: the reconnect starts it. Asked now, a read that answers would count as one, and a write of the
  // page that gets no answer would go again at once, over and over.
  if (isNetworkFailing()) return Promise.resolve();
  const ids = knownOrganizationIds().filter((id) => id !== here);
  if (ids.length === 0) return Promise.resolve();
  othersAgain = false;
  replayingOthers = replayOthers(person, ids)
    .catch(() => undefined)
    .finally(() => {
      replayingOthers = null;
      if (othersAgain) void replayOtherOrganizations();
    });
  return replayingOthers;
}

async function replayOthers(person: string, ids: string[]) {
  const waiting: string[] = [];
  for (const id of ids) {
    const entries = await listQueueEntries(
      organizationOwner(person, id),
      ENTRY,
    ).catch((error: unknown) => {
      // NOTE: as for the page's own queue: one that could not be read is tried again later.
      if (!(error instanceof StoreNotThereError)) retryLater();
      return [];
    });
    if (
      entries.some(([, body]) => parse<QueuedWrite>(body)?.state === "pending")
    )
      waiting.push(id);
  }
  if (waiting.length === 0) return;
  const slugs = await organizationSlugsNow();
  for (const id of waiting) {
    const slug = slugs?.get(id);
    // NOTE: the person is not in it any more, or it is suspended: what waits there stays as it is.
    if (!slug) continue;
    const owner = organizationOwner(person, id);
    await exclusively(person, async () => {
      if (!signedIn(owner)) return;
      const signedUnder = identity;
      const read = await readQueue(owner);
      if (identity !== signedUnder) return;
      others.set(owner, read);
      await drain(owner, { id, slug });
    })
      .catch(() => retryLater())
      .finally(() => others.delete(owner));
    if (isNetworkFailing()) return;
  }
}

// NOTE: the organizations the person is in now, by id, asked of the server: the slugs this device knows
// may be old ones, and its copy may be from before they left. Null when the server did not say.
async function organizationSlugsNow(): Promise<Map<string, string> | null> {
  let response: Response;
  try {
    response = await appRequest("/api/auth/me", {
      method: "GET",
      signal: AbortSignal.timeout(sendWaitMs),
    });
  } catch {
    return null;
  }
  if (response.headers.has(OFFLINE_CACHED_HEADER)) return null;
  if (response.status >= 500 || response.status === 429) retryLater(response);
  if (!response.ok) return null;
  const answer = (await response.json().catch(() => null)) as unknown;
  // NOTE: an answer about someone else, or nobody, has already changed whose queue this is
  // (`setOfflineUser`), and the pass stops on that.
  if (!isRecord(answer) || !Array.isArray(answer.organizations)) return null;
  return new Map(
    answer.organizations.flatMap((item: unknown) =>
      isRecord(item) &&
      typeof item.id === "string" &&
      typeof item.slug === "string" &&
      item.suspended !== true
        ? [[item.id, item.slug] as const]
        : [],
    ),
  );
}

// NOTE: fazer-ai/projects#781. Another organization's store may be dropped while its write is out (a tab
// open there learned the person was removed), and made again empty by that tab: nothing of the write
// goes back into it.
async function mustStillWait(owner: string, write: QueuedWrite) {
  if (!isOtherOrganization(owner)) return;
  if ((await listQueueEntries(owner, entryKey(write))).length === 0)
    throw new Error("the write is gone");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// NOTE: the task field a PATCH field sets, or null for one that sets none (`occurrence`).
export function taskFieldOf(field: string): string | null {
  if (/^(add|remove)?LabelIds$|^labelIds$/.test(field)) return "labels";
  if (/^(add|remove)?AssigneeIds$|^assigneeIds$/.test(field))
    return "assignees";
  if (field === "occurrence" || field === "ifUpdatedAt") return null;
  return field;
}

// NOTE: whether the task an unconditional write answered still holds what an edit behind it was made
// on: otherwise someone changed it in between, and the edit is a conflict (Codex r8 on #438).
function stillSeen(
  task: Record<string, unknown>,
  seen: Record<string, unknown>,
): boolean {
  return Object.entries(seen).every(([field, was]) => {
    const now = task[field] ?? null;
    if (field === "labels" || field === "assignees")
      return (idsOf(now) ?? []).join(",") === (idsOf(was) ?? []).join(",");
    if (field === "dueAt" || field === "startAt")
      return (
        (now === null && was === null) ||
        (typeof now === "string" &&
          typeof was === "string" &&
          Date.parse(now) === Date.parse(was))
      );
    if (field === "status") return true;
    return now === (was ?? null);
  });
}

// NOTE: why a write cannot go yet, if it cannot: the write it was made after was refused, or that
// one landed with no version for an edit made on it.
function blockedBy(owner: string, write: QueuedWrite): QueuedFailure | null {
  const state = stateOf(owner);
  if (write.after !== null) {
    const before = state.writes.find((w) => w.id === write.after);
    if (before?.state === "failed")
      return { status: DEPENDENCY_FAILED, message: null };
    if (write.kind === "patch" && !before && !state.versions[write.after])
      return { status: VERSION_UNKNOWN, message: null };
  }
  if (withRealIds(write.path, realIdsOf(state)).includes(TEMP_PREFIX))
    return { status: DEPENDENCY_FAILED, message: null };
  return null;
}

// NOTE: the task a success answers with: the task itself, or a complete's `{ task }`. A 2xx that
// is not one (a proxy's page, an empty body) is not an acknowledgment (Codex r1 on #438).
function answeredTask(
  write: QueuedWrite,
  answer: unknown,
): Record<string, unknown> | null | undefined {
  if (!isRecord(answer) || serverErrorString(answer) !== null) return undefined;
  const task = write.kind === "complete" ? answer.task : answer;
  if (!isRecord(task) || typeof task.id !== "string") return undefined;
  return write.kind === "comment" ? null : task;
}

// NOTE: fazer-ai/projects#1317. A reply goes out naming the task it was written on, so a merge between
// its writing and its send is refused (409 `comment_moved`) instead of posting it on the task the
// thread went to. A task still waiting for its server id is named by that id once it has it, and a
// reply an earlier version queued with its text alone takes the task it was queued on before its
// first send, and one that version already sent is not sent again (`REPLY_UNCHECKED`). Set before the first
// send and kept in the body, which every retry sends as it is: a body already sent is never changed,
// since its key's ledger refuses another. Undefined when the write needs none, null when the task
// never got its id.
function expectedTaskOf(
  owner: string,
  write: QueuedWrite,
): string | null | undefined {
  if (
    write.kind !== "comment" ||
    !write.path.endsWith("/replies") ||
    write.taskId === null ||
    write.body.taskId !== undefined
  )
    return undefined;
  if (!isTemporaryId(write.taskId)) return write.taskId;
  return stateOf(owner).ids[write.taskId] ?? null;
}

async function send(
  write: QueuedWrite,
  owner: string,
  organization?: OrganizationRef,
): Promise<"next" | "stop"> {
  const sentUnder = identity;
  const gone = () => !signedIn(owner) || identity !== sentUnder;
  // NOTE: what the answer leaves goes in only while the same sign-in holds (Codex r79 on #438).
  const settle = (step: () => Promise<void>) =>
    serial(async () => {
      if (gone()) return;
      await mustStillWait(owner, write);
      await step();
    });
  const blocked = blockedBy(owner, write);
  if (blocked) {
    await settle(() => fail(owner, write, blocked));
    return "next";
  }
  const body = { ...write.body };
  if (write.kind === "patch" && write.after !== null) {
    const landedOn = stateOf(owner).answered[write.after];
    if (
      landedOn &&
      (write.behind || (write.seen && !stillSeen(landedOn, write.seen)))
    ) {
      await settle(() =>
        fail(owner, write, { status: 409, message: null, current: landedOn }),
      );
      return "next";
    }
    body.ifUpdatedAt = stateOf(owner).versions[write.after];
  }
  if (gone()) return "stop";
  if (write.kind !== "patch") {
    if (
      write.sentAt !== undefined &&
      Date.now() - write.sentAt > KEY_HORIZON_MS
    ) {
      await settle(() =>
        fail(owner, write, { status: MAY_HAVE_LANDED, message: null }),
      );
      return "next";
    }
    if (
      write.sentAt !== undefined &&
      expectedTaskOf(owner, write) !== undefined
    ) {
      await settle(() =>
        fail(owner, write, { status: REPLY_UNCHECKED, message: null }),
      );
      return "next";
    }
    if (write.sentAt === undefined) {
      const seenOn = expectedTaskOf(owner, write);
      if (seenOn === null) {
        await settle(() =>
          fail(owner, write, { status: DEPENDENCY_FAILED, message: null }),
        );
        return "next";
      }
      if (seenOn !== undefined) body.taskId = seenOn;
      const sent: QueuedWrite = {
        ...write,
        sentAt: Date.now(),
        ...(seenOn !== undefined && {
          body: { ...write.body, taskId: seenOn },
        }),
      };
      await serial(async () => {
        await mustStillWait(owner, write);
        await persist(owner, sent);
        const state = stateOf(owner);
        setStateOf(owner, {
          ...state,
          writes: state.writes.map((w) => (w.id === write.id ? sent : w)),
        });
      });
    }
  }
  // NOTE: when this attempt went, so what it answers is dated against reads kept meanwhile (Codex
  // r52 on #438).
  const attemptAt = Date.now();
  const attemptTick = tick();
  // NOTE: sent with no sign-in under way, in any tab: one whose answer set another person's cookie
  // before it named them here would get this write sent under their session (Codex r106 on #438).
  const sentOrStop = await outsideSignIn(async () => {
    // NOTE: checked again after the first send was kept: someone else signed in meanwhile would get
    // this write sent under their session (Codex r80 on #438).
    if (gone()) return "stop" as const;
    try {
      const path = withRealIds(write.path, realIdsOf(stateOf(owner)));
      const init: RequestInit = {
        method: write.method,
        headers: {
          "content-type": "application/json",
          "idempotency-key": write.key,
        },
        // NOTE: the body as it was first sent, never remapped after: a lost answer is replayed under
        // its key, and the ledger refuses the same key with another body; text typed in one may hold
        // a task id (Codex r15 on #438). The one task id a body holds is set before that first send
        // (`expectedTaskOf`).
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(sendWaitMs),
      };
      return await (organization
        ? appRequest(path, init, organization)
        : appRequest(path, init));
    } catch {
      return "stop" as const;
    }
  });
  if (sentOrStop === "stop") return "stop";
  const response = sentOrStop;
  if (gone()) return "stop";
  // NOTE: fazer-ai/projects#781. The organization's door is shut (left, suspended, or its slug moved since
  // it was asked): nothing was said of the write, which stays as it is.
  if (organization && response.headers.has(ORGANIZATION_ERROR_HEADER))
    return "stop";
  if (response.status >= 500 || response.status === 429) {
    retryLater(response);
    return "stop";
  }
  const answer = (await response.json().catch(() => null)) as unknown;
  if (gone()) return "stop";
  // NOTE: an answer the key's ledger gave back as it was recorded is the task as it was at the first
  // send, and is dated by it; a request run now is dated by this attempt, so a read kept before it
  // does not count as newer (Codex r82 and r84 on #438).
  const replayed = response.headers.get("idempotent-replayed") === "true";
  const answeredAt = replayed
    ? Math.min(write.sentAt ?? attemptAt, attemptAt)
    : attemptAt;
  // NOTE: fazer-ai/projects#476. Only a comment's answer comes back as recorded: a task route
  // rebuilds the task on a replay (`reauthorize` in `taskWrite`), so the task it answers is as of
  // this attempt, and its copy is dated by it. What the write did (a task made, reopened) still
  // dates from the first send, which a list read since already counts.
  if (!response.ok) {
    const current =
      response.status === 409 && isRecord(answer) && isRecord(answer.current)
        ? answer.current
        : undefined;
    if (write.kind === "patch" && current && hasPatch(current, body)) {
      await settle(() =>
        succeed(
          owner,
          write,
          current,
          attemptAt,
          attemptAt,
          undefined,
          attemptTick,
        ),
      );
      return "next";
    }
    // NOTE: a 409 with no task is the ledger saying this key's first request is still running (the
    // connection dropped while the server worked): it is tried again under the same key, never a
    // refusal, or a redo under a new key could land beside it (Codex r3 on #438). A 409 that names
    // its rule in `code` is a refusal the same request would meet again (`comment_moved`, a linked
    // create whose task was `merged` since, fazer-ai/projects#1242): it fails, for the person to
    // dismiss, and the writes behind it go on. The ledger's own 409 carries no `code`.
    if (
      response.status === 409 &&
      !current &&
      !(isRecord(answer) && typeof answer.code === "string")
    ) {
      retryLater(response);
      return "stop";
    }
    await settle(() =>
      fail(owner, write, {
        status: response.status,
        message: serverErrorString(answer),
        current,
        ...(isRecord(answer) &&
          typeof answer.code === "string" && { code: answer.code }),
        at: attemptAt,
        ...(response.headers.get(KEY_UNUSED_HEADER) === "true" && {
          unused: true as const,
        }),
      }),
    );
    return "next";
  }
  const task = answeredTask(write, answer);
  if (task === undefined) {
    retryLater(response);
    return "stop";
  }
  if (write.kind === "create" && task && write.taskId) {
    const temp = write.taskId;
    const real = task.id as string;
    await serial(async () => {
      if (!signedIn(owner)) throw new Error("signed out");
      await mustStillWait(owner, write);
      await putQueueEntry(owner, `${IDS}${temp}`, JSON.stringify(real));
      const state = stateOf(owner);
      setStateOf(owner, { ...state, ids: { ...state.ids, [temp]: real } });
    });
  }
  if (
    write.kind === "comment" &&
    isRecord(answer) &&
    typeof answer.id === "string"
  ) {
    // NOTE: fazer-ai/projects#458. A reply queued to this comment goes to the server's id.
    const temp = String(write.local.id);
    const real = answer.id;
    await serial(async () => {
      if (!signedIn(owner)) throw new Error("signed out");
      await mustStillWait(owner, write);
      await putQueueEntry(owner, `${COMMENT_IDS}${temp}`, JSON.stringify(real));
      const state = stateOf(owner);
      setStateOf(owner, {
        ...state,
        commentIds: { ...state.commentIds, [temp]: real },
      });
    });
  }
  if (isRecord(answer))
    settleNamed(owner, write.kind === "comment" ? "comment" : "task", answer);
  if (write.kind === "comment" && isRecord(answer)) {
    // NOTE: fenced from its first send: a retry the ledger answers with the comment saved then may
    // meet a thread read since, the comment deleted meanwhile (Codex r77 on #438).
    await keepCommentInThread(
      owner,
      write,
      answer,
      answeredAt,
      writeConfirmation(response),
    ).catch(() => undefined);
    // NOTE: the comment the threads show with its temporary id is the server's from now on, so a
    // reread answered from the copy, which has the server's, does not show it twice (Codex r49 on
    // #438).
    settlePosted(owner, String(write.local.id), answer);
  }
  await settle(() =>
    succeed(
      owner,
      write,
      task,
      answeredAt,
      attemptAt,
      writeConfirmation(response),
      attemptTick,
    ),
  );
  return "next";
}

// NOTE: the thread's page size, `COMMENTS_PAGE_SIZE` in tasks.ts, which imports this module.
const THREAD_PAGE = 200;

// NOTE: a replayed comment goes into the kept last page of its task's thread, and the kept task
// counts it, before the queue entry that showed it goes: offline, or after a reload, the thread
// still has it (Codex r25 on #438).
async function keepCommentInThread(
  owner: string,
  write: QueuedWrite,
  comment: Record<string, unknown>,
  sentAt?: number,
  // NOTE: the confirmation of the write the comment answers (fazer-ai/projects#478).
  carries?: string,
): Promise<void> {
  if (write.local.entityType === "PROJECT") return;
  const entityId = String(write.local.entityId);
  const taskId = stateOf(owner).ids[entityId] ?? entityId;
  const path = `/api/v1/tasks/${taskId}/comments`;
  // NOTE: the comments a kept page says the thread has, roots and replies: its total counts roots
  // only, each root its replies (fazer-ai/projects#491). A page short of every root makes it a floor.
  // NOTE: a deleted root's placeholder is on the page and in its total, but no comment the task
  // counts (Codex r1 on #512).
  const everyComment = (total: number, data: Record<string, unknown>[]) =>
    data.reduce(
      (n, root) =>
        n + (Number(root.repliesCount) || 0) - (root.deleted === true ? 1 : 0),
      total,
    );
  // NOTE: the thread's count with the comment in it: the kept task counts at least that many, and
  // a count that already has it is not raised again (Codex r44 and r46 on #438).
  let threadTotal: number | null = null;
  // NOTE: when the kept thread whose count that is was read, and whether the comment was new to it:
  // a task read after that thread already left out what was deleted since, and takes the comment
  // as one more instead (Codex r3 and r5 on #512).
  let threadReadAt: number | undefined;
  let newToThread = false;
  const readThread = (keptSentAt: number | undefined) => {
    if (keptSentAt !== undefined)
      threadReadAt = Math.max(threadReadAt ?? keptSentAt, keptSentAt);
  };
  // NOTE: fazer-ai/projects#458. A reply goes under its root, on whichever kept page holds it; the
  // pages count roots, so their totals do not change.
  if (comment.parentId) {
    const rootId = String(comment.parentId);
    await updateKeptAnswers(
      owner,
      [`GET ${path}`],
      (read, json, keptSentAt) => {
        if (read.path !== path || !isRecord(json) || !Array.isArray(json.data))
          return null;
        if (
          keptSentAt !== undefined &&
          sentAt !== undefined &&
          keptSentAt > sentAt
        )
          return null;
        const data = json.data as Record<string, unknown>[];
        const root = data.find((c) => c.id === rootId);
        if (!root) return null;
        const replies = Array.isArray(root.replies)
          ? (root.replies as { id?: unknown }[])
          : [];
        const total = Number(json.total) || data.length;
        readThread(keptSentAt);
        if (replies.some((r) => r.id === comment.id)) {
          threadTotal = Math.max(threadTotal ?? 0, everyComment(total, data));
          return null;
        }
        newToThread = true;
        const next = data.map((c) =>
          c === root
            ? {
                ...root,
                replies: [...replies, comment],
                repliesCount: (Number(root.repliesCount) || 0) + 1,
              }
            : c,
        );
        threadTotal = Math.max(threadTotal ?? 0, everyComment(total, next));
        return { ...json, data: next };
      },
      sentAt,
      carries,
    );
  } else await keepRootInThread();
  const held: number | null = threadTotal;
  if (held === null) return;
  await updateKeptAnswers(
    owner,
    [`GET /api/v1/tasks/${taskId} `],
    (_r, json, keptSentAt) => {
      if (!isRecord(json) || typeof json.commentsCount !== "number")
        return null;
      // NOTE: only a task read before the comment went: one read since may count it already, its
      // answer lost (Codex r6 on #512), and takes the thread's count as a floor as before.
      if (
        keptSentAt !== undefined &&
        threadReadAt !== undefined &&
        keptSentAt > threadReadAt &&
        (sentAt === undefined || keptSentAt <= sentAt)
      )
        return newToThread
          ? { ...json, commentsCount: json.commentsCount + 1 }
          : null;
      return json.commentsCount < held
        ? { ...json, commentsCount: held }
        : null;
    },
    sentAt,
    carries,
  );

  async function keepRootInThread() {
    const asRoot = { ...comment, replies: [], repliesCount: 0, deleted: false };
    let added = false;
    let kept = false;
    await updateKeptAnswers(
      owner,
      [`GET ${path}`],
      (read, json, keptSentAt) => {
        if (read.path !== path || !isRecord(json) || !Array.isArray(json.data))
          return null;
        kept = true;
        // NOTE: a thread read after the comment went already says whether it is there (deleted
        // meanwhile, or counted): the answer changes neither it nor the task's count (Codex r75 on
        // #438).
        if (
          keptSentAt !== undefined &&
          sentAt !== undefined &&
          keptSentAt > sentAt
        )
          return null;
        const data = json.data as Record<string, unknown>[];
        readThread(keptSentAt);
        if (data.some((c) => c.id === comment.id)) {
          threadTotal = Math.max(
            threadTotal ?? 0,
            everyComment(Number(json.total) || data.length, data),
          );
          return null;
        }
        const total = Number(json.total) || 0;
        if ((Number(json.offset) || 0) + data.length < total) return null;
        added = true;
        newToThread = true;
        threadTotal = Math.max(threadTotal ?? 0, everyComment(total + 1, data));
        return { ...json, data: [...data, asRoot], total: total + 1 };
      },
      sentAt,
      carries,
    );
    // NOTE: a task kept with no comments has no thread kept (the panel skips reading one it counts
    // empty): its first page is this comment, as the panel reads it (Codex r29 on #438).
    if (!added && !kept) {
      const task = await readCachedJson<{ commentsCount?: unknown }>(
        "GET",
        `/api/v1/tasks/${taskId}`,
        "",
        owner,
      );
      if (task?.commentsCount !== 0) return;
      await keepAnswer(
        owner,
        `${path}?limit=${THREAD_PAGE}&offset=0`,
        { data: [asRoot], total: 1, limit: THREAD_PAGE, offset: 0 },
        // NOTE: only where no page was kept meanwhile.
        (kept) => kept === undefined,
        undefined,
        carries,
      );
      added = true;
      threadTotal = 1;
    }
  }
}

// NOTE: a 409 on an edit whose task already holds every value the edit sets: the same edit landed
// before, its answer lost, and this is its replay under the conditional key.
function hasPatch(
  current: Record<string, unknown>,
  body: Record<string, unknown>,
): boolean {
  return Object.entries(body).every(
    ([field, value]) =>
      field === "ifUpdatedAt" || sameField(current, field, value),
  );
}

function idsOf(list: unknown): string[] | null {
  if (!Array.isArray(list)) return null;
  return list.map((item) => String(isRecord(item) ? item.id : item)).sort();
}

// NOTE: the calendar day of an instant in the task's own zone: a whole day is noon there, which in
// a zone ahead of UTC is the day before in UTC (Codex r13 on #438). From the date's parts, as
// `calendarDay` (Codex r104 on #438).
function dayIn(iso: string, zone: unknown): string {
  try {
    return dayInZone(iso, typeof zone === "string" ? zone : "UTC");
  } catch {
    return iso.slice(0, 10);
  }
}

function sameField(
  current: Record<string, unknown>,
  field: string,
  value: unknown,
): boolean {
  switch (field) {
    case "title":
    case "allDay":
    case "statusId":
    case "timezone":
      return current[field] === value;
    case "description":
      return (current.description ?? null) === (value ?? null);
    case "priority":
      return (current.priority ?? 0) === (value ?? 0);
    case "dueAt":
    case "startAt": {
      const now = current[field];
      if (value === null) return now === null || now === undefined;
      if (typeof value !== "string" || typeof now !== "string") return false;
      // NOTE: a whole day landed only on a whole-day task, and a time only on a timed one: the same
      // date with a time someone set is not the edit (Codex r9 on #438).
      if (/^\d{4}-\d{2}-\d{2}$/.test(value))
        return (
          current.allDay === true && dayIn(now, current.timezone) === value
        );
      return current.allDay !== true && Date.parse(now) === Date.parse(value);
    }
    case "labelIds":
    case "assigneeIds": {
      const now = idsOf(current[field === "labelIds" ? "labels" : "assignees"]);
      const sent = idsOf(value);
      return now !== null && sent !== null && now.join(",") === sent.join(",");
    }
    case "addLabelIds":
    case "removeLabelIds":
    case "addAssigneeIds":
    case "removeAssigneeIds": {
      // NOTE: an edit of a set landed when the task already holds (or no longer holds) each id
      // (Codex r5 on #438).
      const now = idsOf(
        current[field.endsWith("LabelIds") ? "labels" : "assignees"],
      );
      const sent = idsOf(value);
      if (now === null || sent === null) return false;
      const adding = field.startsWith("add");
      return sent.every((id) => now.includes(id) === adding);
    }
    // NOTE: request-only: it binds the edit to an occurrence and is not a field of the task.
    case "occurrence":
      return true;
    default:
      return false;
  }
}

async function fail(owner: string, write: QueuedWrite, failure: QueuedFailure) {
  let next: QueuedWrite = { ...write, state: "failed", failure };
  const folded = new Set<string>();
  if (write.kind === "create") {
    // NOTE: fazer-ai/projects#1366. An earlier attempt with no answer may have landed, and a refusal
    // that comes before the key is looked up (a session that ended, a project no longer seen, a body
    // the schema of a newer version refuses) does not say it did not. Only a 422 the server marks as
    // answered after the lookup does (`KEY_UNUSED_HEADER`): the create is made anew.
    if (failure.unused) next.sentAt = undefined;
    const { edits } = next;
    if (edits && next.sentAt === undefined)
      next = await withEdit(
        { ...next, edits: { patch: {}, seen: edits.seen } },
        edits.patch,
        owner,
      );
    // NOTE: and what waited behind it goes with it, so sending it again sends all of it: the edits, and a
    // completion or a reopen, which on this task are changes of its status.
    const behind = new Set([write.id]);
    for (const edit of stateOf(owner).writes.filter(
      (w) =>
        w.id !== write.id &&
        w.state === "pending" &&
        w.kind !== "comment" &&
        w.taskId === write.taskId,
    )) {
      if (!edit.after || !behind.has(edit.after)) break;
      let patch = edit.body;
      if (edit.kind !== "patch") {
        // NOTE: with no list of statuses kept on this device there is no status to name.
        const { statusId } = edit.local;
        if (statusId === next.local.statusId) break;
        patch = { statusId };
      }
      next = await withEdit(next, patch, owner);
      behind.add(edit.id);
      folded.add(edit.id);
    }
  }
  await persist(owner, next);
  for (const edit of stateOf(owner).writes)
    if (folded.has(edit.id)) await forget(owner, edit);
  const state = stateOf(owner);
  setStateOf(owner, {
    ...state,
    writes: state.writes
      .filter((w) => !folded.has(w.id))
      .map((w) => (w.id === write.id ? next : w)),
  });
  told(owner);
  if (isOtherOrganization(owner)) return;
  // NOTE: the screens read the refused value back: the task the 409 carried, or a reread (Codex r5
  // on #438).
  if (write.kind !== "comment")
    tellServerTask(failure.current ?? null, "refused", undefined, write.taskId);
}

// NOTE: fazer-ai/projects#1369. The completion of a repeating task made by this create names the
// occurrence the create gave it, never the one the answer shows: a create sent again after a lost
// answer reads the task as it is by then, which may be on its next date.
async function completingBorn(
  create: QueuedWrite,
  patch: Record<string, unknown>,
  task: Record<string, unknown> | null,
  owner: string,
): Promise<Record<string, unknown>> {
  if (
    !create.body.recurrence ||
    !("statusId" in patch) ||
    create.local.doneAt === null
  )
    return patch;
  const zone =
    (typeof task?.timezone === "string" ? task.timezone : null) ??
    (await myZone(owner)) ??
    "UTC";
  const born = create.body.dueAt ?? create.body.startAt ?? task?.dueAt;
  return typeof born === "string"
    ? { ...patch, occurrence: dateValue(born, zone) }
    : patch;
}

async function succeed(
  owner: string,
  write: QueuedWrite,
  task: Record<string, unknown> | null,
  sentAt?: number,
  // NOTE: when the task answered is as of, which for a replay is this attempt, not the first send
  // (fazer-ai/projects#476).
  taskAt: number | undefined = sentAt,
  // NOTE: the confirmation of the write, carried by the copies its answer rewrites
  // (fazer-ai/projects#478).
  carries?: string,
  // NOTE: when this attempt was sent, on the snapshots' clock (fazer-ai/projects#499).
  startedAt?: number,
) {
  // NOTE: the task as the server acknowledged it becomes its copy before the write goes, so an edit
  // made offline later starts from this version, not the one from before the replay (Codex r4 on
  // #438).
  // NOTE: never over a newer copy a read kept while the replay was out (Codex r43 on #438).
  if (task && typeof task.id === "string")
    await keepTask(owner, task, taskAt, carries);
  if (write.kind === "create" && task && typeof task.id === "string") {
    await keepInLists(owner, task, write.zone, false, sentAt, carries).catch(
      () => undefined,
    );
    // NOTE: and the kept Today and Upcoming its dates put it in, which it showed in while it
    // waited (Codex r82 on #438).
    await refreshInLists(owner, task, write.zone, sentAt, carries).catch(
      () => undefined,
    );
  } else if (task && typeof task.id === "string") {
    await refreshInLists(owner, task, write.zone, sentAt, carries).catch(
      () => undefined,
    );
    // NOTE: a reopened task goes back into the kept open lists that left it out (Codex r43 on
    // #438).
    if (write.kind === "reopen" && task.isOpen === true)
      await keepInLists(owner, task, write.zone, true, sentAt, carries).catch(
        () => undefined,
      );
  }
  if (task && typeof task.id === "string")
    await keepInLinks(owner, task, sentAt, carries).catch(() => undefined);
  // NOTE: kept whether or not this tab knows of an edit behind it: another tab may be adding one
  // right now, and would otherwise find no version and fail it (Codex r14 on #438).
  if (task && typeof task.updatedAt === "string") {
    if (!signedIn(owner)) throw new Error("signed out");
    // NOTE: the task kept for every write, a PATCH's too: its answer may be a replay's (the
    // task as it is now, someone's change included), so an edit behind it is checked against it
    // (Codex r18 on #438).
    const at = Date.now();
    const kept: KeptVersion = { updatedAt: task.updatedAt, task, at };
    await putQueueEntry(owner, `${VERSIONS}${write.id}`, JSON.stringify(kept));
    const state = stateOf(owner);
    setStateOf(owner, {
      ...state,
      versions: { ...state.versions, [write.id]: task.updatedAt },
      answered: { ...state.answered, [write.id]: task },
      keptAt: { ...state.keptAt, [write.id]: at },
    });
  }
  // NOTE: fazer-ai/projects#1366. What the create could not take goes as an edit made behind it, kept
  // before the create goes, under an id of its own so a pass cut in between does not keep it twice.
  const edits: QueuedWrite | null = write.edits
    ? {
        id: `${write.id}-edits`,
        key: freshId(),
        kind: "patch",
        method: "PATCH",
        path: `/api/v1/tasks/${write.taskId}`,
        body: await completingBorn(write, write.edits.patch, task, owner),
        taskId: write.taskId,
        at: write.at,
        state: "pending",
        local: write.local,
        after: write.id,
        seen: write.edits.seen,
        ...(write.tab && { tab: write.tab }),
        ...(write.zone && { zone: write.zone }),
        ...(write.activeProject && { activeProject: true }),
      }
    : null;
  // NOTE: and what was changed after it, made behind the create, goes behind that edit: its answer is the
  // version they were made on. The edit itself may be on disk already, when a pass was cut before the
  // create went: this answer is a replay's, and it is written again.
  const moved = new Map<string, QueuedWrite>();
  if (edits)
    for (const w of stateOf(owner).writes)
      if (w.after === write.id && w.id !== edits.id)
        moved.set(w.id, { ...w, after: edits.id });
  if (edits) await persist(owner, edits);
  for (const w of moved.values()) await persist(owner, w);
  await forget(owner, write);
  const state = stateOf(owner);
  setStateOf(owner, {
    ...state,
    writes: state.writes
      .filter((w) => w.id !== edits?.id)
      .flatMap((w) =>
        w.id === write.id ? (edits ? [edits] : []) : [moved.get(w.id) ?? w],
      ),
  });
  await pruneVersions(owner);
  told(owner);
  if (isOtherOrganization(owner)) return;
  if (write.kind !== "comment")
    tellServerTask(
      task,
      write.tab === TAB ? "saved" : "other",
      write.kind === "patch"
        ? Object.keys(write.body)
        : write.kind === "create"
          ? undefined
          : ["statusId", "status", "isOpen", "doneAt"],
      undefined,
      startedAt,
    );
  // NOTE: the thread rereads, so the comment shown with its temporary id becomes the server's
  // (Codex r3 on #438).
  else
    tellCommentReplayed({
      type: write.local.entityType === "PROJECT" ? "PROJECT" : "TASK",
      id: realIdOf(String(write.local.entityId)),
    });
}

// NOTE: a version is kept while an edit made on it is still in the queue.
async function pruneVersions(owner: string) {
  const before = stateOf(owner);
  const now = Date.now();
  const stale = Object.keys(before.versions).filter(
    (id) =>
      !before.writes.some((w) => w.after === id) &&
      now - (before.keptAt[id] ?? 0) > VERSION_GRACE_MS,
  );
  if (stale.length === 0) return;
  for (const id of stale)
    await removeQueueEntry(owner, `${VERSIONS}${id}`).catch(() => undefined);
  const state = stateOf(owner);
  const versions = { ...state.versions };
  const answered = { ...state.answered };
  const keptAt = { ...state.keptAt };
  for (const id of stale) {
    delete versions[id];
    delete answered[id];
    delete keptAt[id];
  }
  setStateOf(owner, { ...state, versions, answered, keptAt });
}

// NOTE: "Keep the server's": the write goes, and what showed it goes with it: the screens take the
// task as the server has it (Codex r1 on #438).
export async function dismissWrite(key: string): Promise<void> {
  const owner = offlineUser();
  if (owner === null) return;
  // NOTE: under the replay's lock, on the queue as it is kept: another tab may have sent it again
  // under another key, and that retry is not dropped with it (Codex r92 on #438).
  await exclusively(owner, () =>
    serial(async () => {
      if ((await load()) !== owner) return;
      if (unreadable) throw new Error("the offline queue could not be read");
      const write = state.writes.find((w) => w.key === key);
      if (!write) return;
      // NOTE: the server's task the person chose becomes the copy first, so a reread offline or a
      // reload shows it, not what the edit had (Codex r16 on #438).
      const current = write.failure?.current;
      if (current && typeof current.id === "string") {
        // NOTE: not over a newer copy read since the conflict (Codex r44 on #438).
        await keepTask(owner, current, write.failure?.at);
        // NOTE: and its rows in the kept lists (Codex r25 on #438).
        await refreshInLists(
          owner,
          current,
          write.zone,
          write.failure?.at,
        ).catch(() => undefined);
      }
      // NOTE: one the store still holds is not dropped: the next load would bring it back, so the
      // person is told and may try again (Codex r60 on #438).
      await forget(owner, write);
      state = {
        ...state,
        writes: state.writes.filter((w) => w.id !== write.id),
      };
      await pruneVersions(owner);
      told();
      if (write.kind === "comment")
        settlePosted(owner, String(write.local.id), null);
      tellServerTask(
        write.failure?.current ?? null,
        "refused",
        undefined,
        write.taskId,
      );
    }),
  );
}

// NOTE: sends a refused edit again, now on the version the server has: the person saw both values
// and chose theirs. That version is the 409's `current`, or, for an edit that never went (its
// predecessor refused, no version known), the task read now. Under a new key, since the body is a
// new request.
export async function redoWrite(
  key: string,
  newKey: string,
  // NOTE: fazer-ai/projects#1498. The links a refused create goes out without.
  without?: ReadonlySet<string>,
): Promise<void> {
  const write = state.writes.find((w) => w.key === key);
  if (write?.state !== "failed") return;
  const body = { ...write.body };
  if (write.kind === "patch") {
    const version =
      write.failure?.current?.updatedAt ??
      (await currentVersion(withRealIds(write.path, realIdsOf(state))));
    if (typeof version !== "string") return;
    body.ifUpdatedAt = version;
  }
  const owner = offlineUser();
  if (owner === null) return;
  // NOTE: under the replay's lock, on the queue as it is kept: another tab may have sent it again
  // already, and its entry is gone, or pending under another key (Codex r91 on #438).
  await exclusively(owner, () =>
    serial(async () => {
      if ((await load()) !== owner || unreadable) return;
      const now = state.writes.find((w) => w.id === write.id);
      if (now?.state !== "failed" || now.key !== key) return;
      // NOTE: fazer-ai/projects#1366. A create that may have landed goes out as it first did: under
      // another key it would make the task twice. Past the key's horizon the person was told to check.
      // One refused because its linked task was merged made nothing, and without the link it is
      // another request, which the first key would not take (fazer-ai/projects#1498).
      const again =
        !without &&
        now.kind === "create" &&
        now.sentAt !== undefined &&
        now.failure?.status !== MAY_HAVE_LANDED;
      const next: QueuedWrite = {
        ...now,
        key: again ? now.key : newKey,
        // NOTE: a create's as it is kept, with what was changed on the task since.
        body:
          now.kind !== "create"
            ? body
            : without
              ? withoutLinks(now.body, without)
              : now.body,
        after: null,
        state: "pending",
        failure: undefined,
        sentAt: again ? now.sentAt : undefined,
        // NOTE: sent again from here, on what this tab shows.
        tab: TAB,
      };
      await persist(owner, next);
      state = {
        ...state,
        writes: state.writes.map((w) => (w.id === write.id ? next : w)),
      };
      told();
    }),
  );
  return replayQueue();
}

// NOTE: fazer-ai/projects#1498. A create refused with `merged` goes out again without the link to the
// merged task, and with any other. The refusal does not say which link it was: with one it is that one,
// and with more each task is read. Fails, sending nothing, when one cannot be read.
export async function createWithoutMergedLink(
  key: string,
  newKey: string,
): Promise<void> {
  const write = state.writes.find((w) => w.key === key);
  if (write?.kind !== "create" || write.failure?.code !== "merged") return;
  const ids = [...new Set(linksOf(write.body).map((link) => link.taskId))];
  const merged =
    ids.length === 1
      ? ids
      : (
          await Promise.all(
            ids.map(async (id) => ((await isMerged(id)) ? [id] : [])),
          )
        ).flat();
  return redoWrite(key, newKey, new Set(merged));
}

function linksOf(body: Record<string, unknown>): { taskId: string }[] {
  return Array.isArray(body.links) ? (body.links as { taskId: string }[]) : [];
}

function withoutLinks(
  body: Record<string, unknown>,
  without: ReadonlySet<string>,
): Record<string, unknown> {
  const { links: _, ...rest } = body;
  const links = linksOf(body).filter((link) => !without.has(link.taskId));
  return links.length === 0 ? rest : { ...rest, links };
}

async function isMerged(id: string): Promise<boolean> {
  const response = await appRequest(`/api/v1/tasks/${id}`, { method: "GET" });
  // NOTE: a task gone or out of sight is not merged: its link stays, and the server says why not.
  if (response.status === 404) return false;
  // A kept copy may be from before the merge: only the server's own answer counts.
  if (!response.ok || response.headers.has(OFFLINE_CACHED_HEADER))
    throw new Error(`task ${id}: ${response.status}`);
  const task = (await response.json()) as unknown;
  return isRecord(task) && task.merged === true;
}

async function currentVersion(path: string): Promise<unknown> {
  if (path.includes(TEMP_PREFIX)) return null;
  try {
    const response = await appRequest(path, { method: "GET" });
    if (!response.ok) return null;
    const task = (await response.json()) as unknown;
    return isRecord(task) ? task.updatedAt : null;
  } catch {
    return null;
  }
}

onReconnect(() => void replayQueue());

// NOTE: a read of a task created offline never reaches the server with its temporary id: once the
// task is saved it goes to the real id; until then the queue answers it, the task as made here and
// its parts empty, so the panel opens on it (Codex r1 on #438).
async function localRoute(read: OverlaidRead) {
  const match = /^\/api\/v1\/tasks\/(offline-[^/]+)(\/.*)?$/.exec(read.path);
  if (!match?.[1]) {
    // NOTE: any read waits for the queue to be loaded for whoever is signed in, once, so the writes
    // waiting are laid over its answer from the first read after a reload (Codex r69 on #438).
    if (canKeepQueue() && loadedFor !== offlineUser())
      await serial(() => load()).catch(() => undefined);
    return null;
  }
  await chain;
  if (loadedFor !== offlineUser()) await serial(() => load());
  if (loadedFor === null) return null;
  const temp = match[1];
  const rest = match[2] ?? "";
  const real = state.ids[temp];
  if (real) return { path: `/api/v1/tasks/${real}${rest}` };
  if (read.method !== "GET") return null;
  if (rest === "") {
    // NOTE: fazer-ai/projects#1366. A refused create still holds its task, with what was changed on
    // it, until it is sent again or discarded.
    const local = (lastPendingOn(temp) ?? refusedCreateOf(temp))?.local;
    return local
      ? { status: 200, json: local }
      : { status: 404, json: { error: "Not Found" } };
  }
  return { status: 200, json: { data: [], total: 0, offset: 0, limit: 0 } };
}

// NOTE: what the screens read while writes wait: a task the API answers carries the changes queued on
// it, and the lists that hold a task created here show it, so nothing typed offline vanishes on a
// reread. Only the pending ones, since a refused write shows the server's value, with its marker, and a
// refused create, which has none (fazer-ai/projects#1488): its task stays where it was, marked as not
// saved, until it is sent again or discarded. One the server had made before it refused to be asked again
// has the server's task to show, like any other.
function overlay(read: OverlaidRead, json: unknown): unknown {
  // NOTE: the queue of whoever is signed in now: another tab may have signed someone else in
  // (Codex r2 on #438).
  if (loadedFor === null || loadedFor !== offlineUser()) return json;
  const pending = state.writes.filter(
    (w) =>
      w.state === "pending" ||
      (w.kind === "create" && !state.ids[w.taskId ?? ""]),
  );
  if (pending.length === 0) return json;
  const byTask = new Map<string, QueuedOn>();
  // NOTE: the zone a task's queued dates are placed in, for the view rows (Codex r17 on #438).
  const zones = new Map<string, string>();
  for (const write of pending)
    if (write.taskId !== null && write.kind !== "comment") {
      const real = state.ids[write.taskId];
      for (const id of real ? [write.taskId, real] : [write.taskId]) {
        const before = byTask.get(id);
        const fields = new Set(fieldsOf(write));
        // NOTE: each write's own fields, in order: two tabs' writes may each carry a copy made
        // before the other's edit (Codex r28 on #438).
        byTask.set(id, {
          local: { ...before?.local, ...pickFields(write.local, fields) },
          fields: new Set([...(before?.fields ?? []), ...fields]),
        });
      }
      if (write.zone) {
        zones.set(write.taskId, write.zone);
        if (real) zones.set(real, write.zone);
      }
    }
  // NOTE: a task with comments waiting counts them, so a thread the panel would skip as empty is
  // read, and the comment shows (Codex r7 on #438).
  const waiting = new Map<string, number>();
  for (const write of pending)
    if (write.kind === "comment" && write.taskId !== null) {
      const id = realIdOf(write.taskId);
      waiting.set(id, (waiting.get(id) ?? 0) + 1);
    }
  const replaced = notMineOut(
    read,
    countComments(replaceTasks(json, byTask, zones), waiting),
    byTask,
  );
  const placedByDay =
    read.path === "/api/v1/views/upcoming" ||
    read.path === "/api/v1/views/mine/upcoming"
      ? rebucketUpcoming(
          withoutQueuedClosed(replaced, byTask),
          byTask,
          zones,
          incomingRows(read, replaced, pending, byTask),
        )
      : read.path === "/api/v1/views/today" ||
          read.path === "/api/v1/views/mine/today"
        ? rebucketToday(
            replaced,
            byTask,
            zones,
            incomingRows(read, replaced, pending, byTask),
          )
        : closedOutQueued(read, replaced, byTask);
  let shown = regroupedCounts(
    json,
    addCreated(read, addComments(read.path, placedByDay, pending), pending),
  );
  // NOTE: what this overlay puts on screen in place of a copy read before a write this tab saw
  // confirmed leaves out the tasks deleted since, so none comes back (Codex r92 on #438).
  if (shown !== json)
    for (const id of read.gone ?? []) shown = withoutMine(shown, id);
  return sectionShift(json, shown);
}

// NOTE: what a task's waiting writes show, and only the fields they change: a fresh read keeps the
// server's value of every other field (Codex r21 on #438).
type QueuedOn = { local: Record<string, unknown>; fields: Set<string> };

const STATUS_FIELDS = ["statusId", "status", "isOpen", "doneAt"];

function fieldsOf(write: QueuedWrite): string[] {
  if (write.kind === "create") return TASK_FIELDS;
  if (write.kind === "complete" || write.kind === "reopen")
    return STATUS_FIELDS;
  return writtenFields(Object.keys(write.body));
}

// NOTE: the task fields a write of these keys sets, with what goes along: a date's `allDay`, a
// status's category and completion (Codex r72 on #438).
export function writtenFields(keys: readonly string[]): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    const field = taskFieldOf(key);
    if (field === null) continue;
    out.add(field);
    if (field === "dueAt" || field === "startAt") out.add("allDay");
    if (field === "statusId") for (const f of STATUS_FIELDS) out.add(f);
  }
  return [...out];
}

// NOTE: the date that puts a row in its group, as the views say it (`views.service.ts`): in Today the
// due date when it is before tomorrow, else the start; in the next seven days the earliest date in
// the window; none without a due date; the due date later (Codex r22 on #438).
function dateReason(
  row: Record<string, unknown>,
  zone: string,
  due: string,
): "due" | "start" | null {
  const task = row as unknown as Task;
  const dayOf = (iso: string | null) =>
    iso === null ? null : taskDay(iso, task, zone);
  const tomorrow = calendarDay(zone, 1);
  const dueDay = dayOf(task.dueAt);
  if (due === "today")
    return dueDay !== null && dueDay < tomorrow ? "due" : "start";
  if (due === "next7") {
    const end = calendarDay(zone, 8);
    const first = (
      [
        ["due", task.dueAt],
        ["start", task.startAt],
      ] as const
    )
      .filter((entry): entry is ["due" | "start", string] => entry[1] !== null)
      .map(([reason, iso]) => ({
        reason,
        day: dayOf(iso),
        at: Date.parse(iso),
      }))
      .filter(({ day }) => day !== null && day >= tomorrow && day < end)
      .sort((a, b) => a.at - b.at)[0];
    return first?.reason ?? "due";
  }
  if (task.dueAt === null) return null;
  return "due";
}

function pickFields(task: Record<string, unknown>, fields: Set<string>) {
  const out: Record<string, unknown> = {};
  for (const field of fields) if (field in task) out[field] = task[field];
  return out;
}

// NOTE: the Upcoming view lists its tasks by day; a date queued offline moves a task to the day it
// now falls on, or out of the window (Codex r21 on #438).
function rebucketUpcoming(
  json: unknown,
  byTask: Map<string, QueuedOn>,
  zones: Map<string, string>,
  incoming: Record<string, unknown>[] = [],
): unknown {
  if (!isRecord(json) || !Array.isArray(json.days)) return json;
  const days = json.days as {
    date: string;
    tasks: Record<string, unknown>[];
  }[];
  if (
    partOfMore(
      json,
      days.reduce((sum, day) => sum + (day.tasks ?? []).length, 0),
    )
  )
    return json;
  const dates = days.map((day) => day.date);
  const moved = new Map<string, string | null>();
  const taken = new Map<string, Record<string, unknown>>();
  // NOTE: a task this answer does not hold comes in on the day its queued dates put it (Codex r30
  // on #438).
  for (const task of incoming) {
    const id = String(task.id);
    const zone = zones.get(id);
    const fields = byTask.get(id)?.fields;
    if (!zone || !isRecord(task.status)) continue;
    // NOTE: a reopen brings a task in as its dates do (Codex r82 on #438).
    if (!placesRow(fields)) continue;
    try {
      const implied = impliedGroups(
        task as unknown as Task,
        calendarDay(zone, 0),
        zone,
        dates,
      );
      if (!implied.day) continue;
      moved.set(id, implied.day);
      taken.set(id, { ...task, reason: dateReason(task, zone, "next7") });
    } catch {
      // NOTE: a task that cannot be read stays out.
    }
  }
  for (const day of days)
    for (const task of day.tasks ?? []) {
      const id = String(task.id);
      const zone = zones.get(id);
      const fields = byTask.get(id)?.fields;
      if (!zone || !(fields?.has("dueAt") || fields?.has("startAt"))) continue;
      try {
        const implied = impliedGroups(
          task as unknown as Task,
          calendarDay(zone, 0),
          zone,
          dates,
        );
        if (implied.day !== day.date) moved.set(id, implied.day ?? null);
        if ("reason" in task) task.reason = dateReason(task, zone, "next7");
      } catch {
        // NOTE: a row that cannot be read stays where it was.
      }
    }
  if (moved.size === 0) return json;
  const kept = days.map((day) => ({
    ...day,
    tasks: (day.tasks ?? []).filter((task) => {
      if (!moved.has(String(task.id))) return true;
      taken.set(String(task.id), task);
      return false;
    }),
  }));
  let net = 0;
  const came = new Set(incoming.map((task) => String(task.id)));
  for (const [id, date] of moved) {
    const target = kept.find((day) => day.date === date);
    const task = taken.get(id);
    if (target && task) {
      target.tasks = [...target.tasks, task];
      if (came.has(id)) net += 1;
    } else if (!came.has(id)) net -= 1;
  }
  return shiftedTotal({ ...json, days: kept }, net);
}

// NOTE: Today's sections hold a task by its dates: queued dates move a row to Overdue, Today or In
// progress, or out of the page, and the sections' counts follow (Codex r28 on #438).
const TODAY_SECTIONS = ["overdue", "today", "inProgress"] as const;
type TodaySection = (typeof TODAY_SECTIONS)[number];

function rebucketToday(
  json: unknown,
  byTask: Map<string, QueuedOn>,
  zones: Map<string, string>,
  // NOTE: tasks with writes waiting that this answer does not hold, which their writes may bring in
  // (Codex r30 on #438).
  incoming: Record<string, unknown>[] = [],
): unknown {
  if (!isRecord(json) || !TODAY_SECTIONS.every((s) => Array.isArray(json[s])))
    return json;
  if (
    partOfMore(
      json,
      TODAY_SECTIONS.reduce(
        (sum, section) => sum + (json[section] as unknown[]).length,
        0,
      ),
    )
  )
    return json;
  const moved = new Map<string, TodaySection | null>();
  const rows = new Map<string, Record<string, unknown>>();
  // NOTE: a row that stays in Today with a different date behind it (due moved, start still today)
  // says the new reason in place (Codex r73 on #438).
  const reasoned = new Map<string, Record<string, unknown>>();
  const sources: [TodaySection | null, Record<string, unknown>[]][] = [
    ...TODAY_SECTIONS.map(
      (from) => [from, json[from] as Record<string, unknown>[]] as const,
    ),
    [null, incoming],
  ] as [TodaySection | null, Record<string, unknown>[]][];
  for (const [from, list] of sources)
    for (const task of list) {
      const id = String(task.id);
      const zone = zones.get(id);
      if (!zone || !placesRow(byTask.get(id)?.fields)) continue;
      if (!isRecord(task.status)) continue;
      try {
        const today = calendarDay(zone, 0);
        const implied = impliedGroups(task as unknown as Task, today, zone, [
          today,
        ]);
        // NOTE: Today lists open tasks only (Codex r30 on #438).
        const to: TodaySection | null =
          task.isOpen === false
            ? null
            : implied.bucket === "today"
              ? implied.overdue
                ? "overdue"
                : "today"
              : (implied.bucket ?? null);
        if (to === from) {
          if (to === "today" && "reason" in task) {
            const reason = dateReason(task, zone, "today");
            if (reason !== task.reason) reasoned.set(id, { ...task, reason });
          }
          continue;
        }
        moved.set(id, to);
        rows.set(id, {
          ...task,
          ...((from === null || "reason" in task) && {
            reason:
              to === "today"
                ? dateReason(task, zone, "today")
                : to === "overdue"
                  ? "due"
                  : "status",
          }),
        });
      } catch {
        // NOTE: a row that cannot be read stays where it was.
      }
    }
  if (moved.size === 0 && reasoned.size === 0) return json;
  const out: Record<string, unknown> = { ...json };
  const counts = isRecord(json.counts) ? { ...json.counts } : null;
  const shift = (section: TodaySection, by: number) => {
    if (counts && typeof counts[section] === "number")
      counts[section] = (counts[section] as number) + by;
    if (
      counts &&
      section !== "inProgress" &&
      typeof counts.todayTotal === "number"
    )
      counts.todayTotal = (counts.todayTotal as number) + by;
  };
  for (const section of TODAY_SECTIONS) {
    const list = json[section] as Record<string, unknown>[];
    const kept = list
      .filter((task) => !moved.has(String(task.id)))
      .map((task) => reasoned.get(String(task.id)) ?? task);
    for (let i = kept.length; i < list.length; i++) shift(section, -1);
    out[section] = kept;
  }
  let net = 0;
  for (const [id, to] of moved) {
    const row = rows.get(id);
    const wasHeld = !incoming.some((task) => String(task.id) === id);
    if (to === null) {
      if (wasHeld) net -= 1;
      continue;
    }
    if (!row) continue;
    out[to] = [...(out[to] as Record<string, unknown>[]), row];
    shift(to, 1);
    if (!wasHeld) net += 1;
  }
  if (counts) out.counts = counts;
  return shiftedTotal(out, net);
}

// NOTE: one page of a view that has more: whether a task is in the view, and what its sections count,
// is not this page's to say, so the queue leaves such a page as the server sent it until the view
// is read again (Codex r37 on #438).
function partOfMore(json: Record<string, unknown>, rows: number): boolean {
  if (typeof json.total !== "number") return false;
  return Number(json.offset ?? 0) > 0 || json.total > rows;
}

// NOTE: a page whose rows the queue added or took out keeps the server's total apart
// (`OFFLINE_ADDED`, which may go below zero), so its paging still reads the server's pages, and the
// total shown counts what is on screen (Codex r36 on #438).
function shiftedTotal(
  out: Record<string, unknown>,
  net: number,
): Record<string, unknown> {
  if (net === 0) return out;
  return {
    ...out,
    ...(typeof out.total === "number" && { total: out.total + net }),
    [OFFLINE_ADDED]: (Number(out[OFFLINE_ADDED]) || 0) + net,
  };
}

export function offlineShift(page: unknown): number {
  return isRecord(page) ? Number(page[OFFLINE_ADDED]) || 0 : 0;
}

// NOTE: the fields whose change moves a row between a view's groups: its dates, and its status for
// Today's In progress (Codex r30 on #438).
function placesRow(fields: Set<string> | undefined): boolean {
  return (
    fields?.has("dueAt") === true ||
    fields?.has("startAt") === true ||
    fields?.has("statusId") === true ||
    // NOTE: and its assignees, which make it mine (Codex r95 on #438).
    fields?.has("assignees") === true
  );
}

// NOTE: the tasks with writes waiting on them that a Today or Upcoming answer does not hold, as their
// writes show them, when its filter holds them: a task postponed out of Today goes to its day in
// Upcoming (Codex r30 on #438).
function incomingRows(
  read: OverlaidRead,
  json: unknown,
  pending: QueuedWrite[],
  byTask: Map<string, QueuedOn>,
): Record<string, unknown>[] {
  if (!isRecord(json)) return [];
  const held = heldIds(json);
  const out: Record<string, unknown>[] = [];
  for (const [id, on] of byTask) {
    if (held.has(id) || !placesRow(on.fields)) continue;
    // NOTE: a task created here comes in as its create and the writes behind it show it: these
    // views hold no `data` for `addCreated` to add it to (Codex r81 on #438).
    if (isTemporaryId(id)) {
      const create = pending.find(
        (w) => w.kind === "create" && w.taskId === id,
      );
      if (!create?.activeProject) continue;
      const task = byTaskLocal(create, pending);
      if (mayComeIn(read, task)) out.push(task);
      continue;
    }
    const last = pending.findLast(
      (w) =>
        // NOTE: a reopen too: a task completed is in none of these views until it is (Codex r82 on
        // #438).
        (w.kind === "patch" || w.kind === "reopen") &&
        w.taskId !== null &&
        sameTaskId(w.taskId, id),
    );
    if (!last?.activeProject) continue;
    const task: Record<string, unknown> = {
      ...last.local,
      ...queuedFields(on),
      id,
    };
    if (mayComeIn(read, task)) out.push(task);
  }
  return out;
}

// NOTE: a kept list read with the open pill holds open tasks only: one the server closed leaves it,
// and its total counts it out (Codex r42 on #438).
function closedOut(
  read: OverlaidRead,
  json: unknown,
  task: Record<string, unknown>,
): unknown {
  if (task.isOpen !== false || !isRecord(json) || !Array.isArray(json.data))
    return json;
  const data = json.data as { id?: unknown }[];
  if (!data.some((row) => row.id === task.id) || !readsOpenOnly(read))
    return json;
  return shiftedTotal(
    { ...json, data: data.filter((row) => row.id !== task.id) },
    -1,
  );
}

function readsOpenOnly(read: OverlaidRead): boolean {
  const filter =
    read.method === "POST"
      ? parse<Record<string, unknown>>(read.body)?.filter
      : (() => {
          const raw = new URLSearchParams(read.search).get("filter");
          return raw === null ? undefined : parse<unknown>(raw);
        })();
  return (
    filter != null && partsOf(filter).some((part) => canonical(part) === OPEN)
  );
}

// NOTE: and a list read with the open pill, its total with it, as a replay's answer does (Codex r89
// on #438).
function closedOutQueued(
  read: OverlaidRead,
  json: unknown,
  byTask: Map<string, QueuedOn>,
): unknown {
  let out = json;
  for (const [id, on] of byTask)
    if (on.fields.has("isOpen") && on.local.isOpen === false)
      out = closedOut(read, out, { id, isOpen: false });
  return out;
}

// NOTE: a task closed by a write still waiting leaves Upcoming's days as one the server closed does
// (Codex r81 on #438).
function withoutQueuedClosed(
  json: unknown,
  byTask: Map<string, QueuedOn>,
): unknown {
  let out = json;
  for (const [id, on] of byTask)
    if (on.fields.has("isOpen") && on.local.isOpen === false)
      out = withoutClosed(out, { id, isOpen: false });
  return out;
}

// NOTE: Upcoming lists open tasks only: one the server closed leaves its day (Codex r35 on #438).
function withoutClosed(json: unknown, task: Record<string, unknown>): unknown {
  if (task.isOpen !== false || !isRecord(json) || !Array.isArray(json.days))
    return json;
  const days = json.days as { tasks?: { id?: unknown }[] }[];
  const held = days.some((day) =>
    (day.tasks ?? []).some((t) => t.id === task.id),
  );
  if (!held) return json;
  return shiftedTotal(
    {
      ...json,
      days: days.map((day) => ({
        ...day,
        tasks: (day.tasks ?? []).filter((t) => t.id !== task.id),
      })),
    },
    -1,
  );
}

async function keepTask(
  owner: string,
  task: Record<string, unknown>,
  sentAt?: number,
  carries?: string,
) {
  await keepAnswer(
    owner,
    `/api/v1/tasks/${task.id}`,
    task,
    (kept, keptSentAt) => {
      const version = (kept as { updatedAt?: unknown } | undefined)?.updatedAt;
      return (
        !isNewer(version, task.updatedAt) &&
        !readAfter(version, task.updatedAt, keptSentAt, sentAt)
      );
    },
    sentAt,
    carries,
  ).catch(() => undefined);
}

// NOTE: the same version, read by a request sent after the one that answered `answer`: the read
// carries what the version does not (a comment's count) and is the newer (Codex r55 on #438).
function readAfter(
  kept: unknown,
  answer: unknown,
  keptSentAt: number | undefined,
  sentAt: number | undefined,
): boolean {
  return (
    kept === answer &&
    keptSentAt !== undefined &&
    sentAt !== undefined &&
    keptSentAt > sentAt
  );
}

function isNewer(kept: unknown, answer: unknown): boolean {
  return (
    typeof kept === "string" && typeof answer === "string" && kept > answer
  );
}

function heldIds(json: unknown): Set<string> {
  const held = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) for (const item of value) walk(item);
    else if (isRecord(value)) {
      if (isTaskLike(value)) held.add(String(value.id));
      else for (const inner of Object.values(value)) walk(inner);
    }
  };
  walk(json);
  return held;
}

// NOTE: whether a Today or Upcoming read, on its first page with no filter but the views' own, would
// hold a task of an active project: mine (`mineFilter`), open, and for Today not waiting on a
// review, which its sections leave out and Upcoming keeps (Codex r32 on #438).
function mayComeIn(read: OverlaidRead, task: Record<string, unknown>) {
  if (read.method !== "GET") return false;
  const today =
    read.path === "/api/v1/views/today" ||
    read.path === "/api/v1/views/mine/today";
  const query = new URLSearchParams(read.search);
  if (Number(query.get("offset") ?? 0) !== 0 || query.has("q")) return false;
  const filter = query.get("filter");
  const parsed = filter === null ? undefined : parse<FilterNode>(filter);
  if (parsed === null) return false;
  return (
    Array.isArray(task.assignees) &&
    (!today || task.review == null) &&
    task.isOpen === true &&
    isTaskLike(task) &&
    holds(
      partsOf(parsed).filter(
        (part) => !(today ? IN_TODAY : IN_UPCOMING).has(canonical(part)),
      ),
      task,
      false,
      true,
    )
  );
}

function isTaskLike(value: Record<string, unknown>): boolean {
  return (
    typeof value.id === "string" &&
    "statusId" in value &&
    "title" in value &&
    "isOpen" in value
  );
}

function countComments(json: unknown, waiting: Map<string, number>): unknown {
  if (waiting.size === 0) return json;
  if (Array.isArray(json))
    return json.map((item) => countComments(item, waiting));
  if (!isRecord(json)) return json;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(json)) out[k] = countComments(v, waiting);
  const extra = isTaskLike(json) ? waiting.get(json.id as string) : undefined;
  if (extra !== undefined && typeof json.commentsCount === "number")
    out.commentsCount = json.commentsCount + extra;
  return out;
}

function replaceTasks(
  json: unknown,
  byTask: Map<string, QueuedOn>,
  zones: Map<string, string>,
): unknown {
  if (byTask.size === 0) return json;
  if (Array.isArray(json))
    return json.map((item) => replaceTasks(item, byTask, zones));
  if (json === null || typeof json !== "object") return json;
  const value = json as Record<string, unknown>;
  if (isTaskLike(value) && byTask.has(value.id as string)) {
    const merged = {
      ...value,
      ...queuedFields(byTask.get(value.id as string)),
    };
    // NOTE: a view's row carries the group its dates put it in: queued dates move it there.
    const zone = zones.get(value.id as string);
    return zone && "due" in value ? regrouped(merged, zone) : merged;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value))
    out[k] = replaceTasks(v, byTask, zones);
  return out;
}

// NOTE: a view row's due group, overdue flag, Today bucket and day, from its dates on the person's
// calendar, the fields the row already carries only.
function regrouped(row: Record<string, unknown>, zone: string) {
  if (!isRecord(row.status)) return row;
  try {
    const days = Array.from({ length: 8 }, (_, i) => calendarDay(zone, i));
    const implied = impliedGroups(
      row as unknown as Task,
      days[0] as string,
      zone,
      days,
    );
    return {
      ...row,
      due: implied.due,
      ...("reason" in row && { reason: dateReason(row, zone, implied.due) }),
      ...("overdue" in row && { overdue: implied.overdue }),
      ...("bucket" in row && implied.bucket && { bucket: implied.bucket }),
      ...("day" in row && implied.day && { day: implied.day }),
    };
  } catch {
    return row;
  }
}

const TASK_FIELDS = [
  "title",
  "description",
  "priority",
  "dueAt",
  "startAt",
  "allDay",
  "statusId",
  "status",
  "isOpen",
  "doneAt",
  "labels",
  "assignees",
];

// NOTE: a task the server answered, with what is still queued on it on top, for what the screens
// show; its `updatedAt` stays the server's, which is what an edit is made on (Codex r19 on #438).
export function withQueued<T extends { id: string }>(task: T): T {
  const on = state.writes.filter(
    (w) =>
      w.state === "pending" &&
      w.kind !== "comment" &&
      w.taskId !== null &&
      sameTask(w.taskId, task.id),
  );
  if (on.length === 0) return task;
  // NOTE: each write's own fields, in order (Codex r28 on #438).
  const shown: Record<string, unknown> = { ...task };
  for (const write of on)
    Object.assign(shown, pickFields(write.local, new Set(fieldsOf(write))));
  return shown as unknown as T;
}

function queuedFields(on: QueuedOn | undefined) {
  return on ? pickFields(on.local, on.fields) : {};
}

function addComments(
  path: string,
  json: unknown,
  pending: QueuedWrite[],
): unknown {
  const match = /^\/api\/v1\/(tasks|projects)\/([^/]+)\/comments$/.exec(path);
  if (!match || json === null || typeof json !== "object") return json;
  const type = match[1] === "tasks" ? "TASK" : "PROJECT";
  const comments = pending
    .filter(
      (w) =>
        w.kind === "comment" &&
        w.local.entityType === type &&
        (String(w.local.entityId) === match[2] ||
          realIdOf(String(w.local.entityId)) === match[2]),
    )
    .map((w) => w.local);
  if (comments.length === 0) return json;
  const page = json as { data?: unknown[]; total?: number; offset?: number };
  if (!Array.isArray(page.data)) return json;
  const roots = comments.filter((c) => c.parentId === null || !c.parentId);
  const replies = comments.filter((c) => !!c.parentId);
  // NOTE: after the server's last comment, on the last page only, and outside its pagination: the
  // total and the offsets stay the server's, so paging a long thread reads the pages it kept
  // (Codex r2 on #438).
  const total = page.total ?? page.data.length;
  const last = (page.offset ?? 0) + page.data.length >= total;
  const data = [
    ...page.data,
    ...(last
      ? roots.map((c) => ({
          ...c,
          replies: [],
          repliesCount: 0,
          deleted: false,
        }))
      : []),
  ];
  if (replies.length === 0 && !last) return json;
  // NOTE: fazer-ai/projects#458. A reply waiting goes under its root, on whichever page holds it.
  return {
    ...page,
    data: data.map((root) => {
      if (!isRecord(root)) return root;
      const mine = replies.filter(
        (r) =>
          realCommentIdOf(String(r.parentId)) ===
          realCommentIdOf(String(root.id)),
      );
      if (mine.length === 0) return root;
      const held = Array.isArray(root.replies) ? root.replies : [];
      return {
        ...root,
        replies: [...held, ...mine],
        repliesCount: (Number(root.repliesCount) || 0) + mine.length,
      };
    }),
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function partsOf(filter: unknown): unknown[] {
  if (filter === undefined || filter === null) return [];
  return isRecord(filter) && Array.isArray(filter.and)
    ? filter.and.flatMap(partsOf)
    : [filter];
}

const OPEN = canonical(openFilter());
const ACTIVE_PROJECT = canonical(activeProjectFilter());
const MINE = canonical(mineFilter());

// NOTE: each view's own filter, which its screen sends with the read (`TODAY_BASE`): `mayComeIn` and
// the answer's own sections and days are what judge a task by it (fazer-ai/projects#1499).
const IN_TODAY = new Set(partsOf(todayFilter()).map(canonical));
const IN_UPCOMING = new Set(partsOf(upcomingFilter()).map(canonical));

// NOTE: as `mineFilter` reads it, for whoever the queue is: assigned to me, or made by me with
// nobody assigned (Codex r31 on #438).
function isMine(task: Record<string, unknown>): boolean {
  const me = loadedFor ?? String(task.createdById);
  const assignees = (task.assignees as { id?: unknown }[] | undefined) ?? [];
  // NOTE: made by me or by an agent of mine (`tasks.filter.ts`, fazer-ai/projects#80; Codex r32 on
  // #438).
  const creator = isRecord(task.createdBy) ? task.createdBy : null;
  const owner = creator && isRecord(creator.owner) ? creator.owner : null;
  return assignees.length === 0
    ? String(task.createdById) === me ||
        (owner !== null && String(owner.id) === me)
    : assignees.some((a) => String(a.id) === me);
}

// NOTE: whether a list read would hold a task created here: My tasks' All, and a project's own list
// (its search by that project alone), each on their first page and with no filter but the open and
// mine pills. Any other filter, text or page leaves the task out rather than guess (Codex r1 on
// #438).
function holds(
  parts: unknown[],
  task: Record<string, unknown>,
  project: boolean,
  // NOTE: whether the task's own project is active, as the kept tree shows it: a task does not say
  // (Codex r33 on #438).
  activeProject: boolean,
): boolean {
  let projects = 0;
  for (const part of parts) {
    const json = canonical(part);
    if (json === OPEN) {
      if (task.isOpen !== true) return false;
    } else if (json === ACTIVE_PROJECT) {
      // NOTE: My tasks' All always carries it; a task is created only in a project the tree shows,
      // which is not archived (Codex r2 on #438).
      if (!activeProject) return false;
    } else if (json === MINE) {
      if (!isMine(task)) return false;
    } else if (
      project &&
      isRecord(part) &&
      part.field === "project" &&
      part.op === "eq" &&
      part.includeChildren === undefined &&
      String(part.value) === String(task.projectId)
    ) {
      projects += 1;
    } else return false;
  }
  return project ? projects === 1 : isMine(task);
}

// NOTE: a list read only for one project's tasks, which the task is no longer in: it leaves that
// list (Codex r62 on #438). Only the project is judged; any other part says nothing either way.
function projectExcludes(
  read: OverlaidRead,
  task: Record<string, unknown>,
): boolean {
  const filter =
    read.method === "POST" && read.path === "/api/v1/tasks/search"
      ? parse<Record<string, unknown>>(read.body)?.filter
      : read.method === "GET" && read.path === "/api/v1/views/mine"
        ? (() => {
            const raw = new URLSearchParams(read.search).get("filter");
            return raw === null ? undefined : parse<unknown>(raw);
          })()
        : undefined;
  if (filter == null || typeof task.projectId !== "string") return false;
  return partsOf(filter).some(
    (part) =>
      isRecord(part) &&
      part.field === "project" &&
      part.op === "eq" &&
      part.includeChildren === undefined &&
      String(part.value) !== task.projectId,
  );
}

const PERSONAL_READS = new Set([
  "/api/v1/views/mine",
  "/api/v1/views/mine/today",
  "/api/v1/views/mine/upcoming",
  "/api/v1/views/today",
  "/api/v1/views/upcoming",
]);

// NOTE: a task an edit waiting gave to someone else leaves my lists as a replay's answer has it
// leave them (Codex r91 on #438).
function notMineOut(
  read: OverlaidRead,
  json: unknown,
  byTask: Map<string, QueuedOn>,
): unknown {
  if (!PERSONAL_READS.has(read.path)) return json;
  const rows = new Map<string, Record<string, unknown>>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) for (const item of value) walk(item);
    else if (isRecord(value)) {
      if (isTaskLike(value)) rows.set(String(value.id), value);
      else for (const inner of Object.values(value)) walk(inner);
    }
  };
  walk(json);
  let out = json;
  for (const [id, on] of byTask) {
    const row = rows.get(id);
    if (on.fields.has("assignees") && row && knowsWhose(row) && !isMine(row))
      out = withoutMine(out, row.id);
  }
  return out;
}

// NOTE: a task no longer mine (reassigned) leaves my lists, Today's and Upcoming's included, with
// their counts; Today's sections of reviews are not by assignment and stay (Codex r63 on #438).
function withoutMine(json: unknown, id: unknown): unknown {
  if (!isRecord(json)) return json;
  if (Array.isArray(json.data)) return withoutRow(json, id);
  if (Array.isArray(json.days)) {
    const days = json.days as { tasks?: { id?: unknown }[] }[];
    if (!days.some((day) => (day.tasks ?? []).some((t) => t.id === id)))
      return json;
    return shiftedTotal(
      {
        ...json,
        days: days.map((day) => ({
          ...day,
          tasks: (day.tasks ?? []).filter((t) => t.id !== id),
        })),
      },
      -1,
    );
  }
  if (!TODAY_SECTIONS.every((section) => Array.isArray(json[section])))
    return json;
  const out: Record<string, unknown> = { ...json };
  const counts: Record<string, unknown> = isRecord(json.counts)
    ? { ...json.counts }
    : {};
  let changed = false;
  for (const section of TODAY_SECTIONS) {
    const rows = json[section] as { id?: unknown }[];
    if (!rows.some((row) => row.id === id)) continue;
    changed = true;
    out[section] = rows.filter((row) => row.id !== id);
    if (typeof counts[section] === "number")
      counts[section] = (counts[section] as number) - 1;
    if (section !== "inProgress" && typeof counts.todayTotal === "number")
      counts.todayTotal = (counts.todayTotal as number) - 1;
  }
  if (!changed) return json;
  if (isRecord(json.counts)) out.counts = counts;
  // NOTE: and its total, so the page still reads as whole (Codex r64 on #438).
  return shiftedTotal(out, -1);
}

// NOTE: whether the task says whose it is: its assignees, or with none, its creator.
function knowsWhose(task: Record<string, unknown>): boolean {
  if (!Array.isArray(task.assignees)) return false;
  return task.assignees.length > 0 || task.createdById != null;
}

function withoutRow(json: unknown, id: unknown): unknown {
  if (!isRecord(json) || !Array.isArray(json.data)) return json;
  const data = json.data as { id?: unknown }[];
  if (!data.some((row) => row.id === id)) return json;
  return shiftedTotal(
    { ...json, data: data.filter((row) => row.id !== id) },
    -1,
  );
}

function readHolds(
  read: OverlaidRead,
  task: Record<string, unknown>,
  activeProject: boolean,
) {
  if (read.method === "GET" && read.path === "/api/v1/views/mine") {
    const query = new URLSearchParams(read.search);
    if (Number(query.get("offset") ?? 0) !== 0 || query.has("q")) return false;
    const filter = query.get("filter");
    const parsed = filter === null ? undefined : parse<FilterNode>(filter);
    if (parsed === null) return false;
    return holds(partsOf(parsed), task, false, activeProject);
  }
  if (read.method === "POST" && read.path === "/api/v1/tasks/search") {
    const body = parse<Record<string, unknown>>(read.body);
    if (!body || Number(body.offset ?? 0) !== 0) return false;
    return holds(partsOf(body.filter), task, true, activeProject);
  }
  return false;
}

function addCreated(
  read: OverlaidRead,
  json: unknown,
  pending: QueuedWrite[],
): unknown {
  if (!isRecord(json) || !Array.isArray(json.data)) return json;
  const created = pending
    .filter((w) => w.kind === "create")
    .map((w) => ({
      task: byTaskLocal(w, pending),
      zone: w.zone,
      active: w.activeProject === true,
    }))
    .filter(({ task, active }) => readHolds(read, task, active));
  const ids = new Set((json.data as { id?: string }[]).map((t) => t.id));
  // NOTE: and a task of the server's a write waiting puts back in it: reopened, or given to me. Only
  // into a list read whole, since one with more pages may hold it on another (Codex r96 on #438).
  if (!partOfMore(json, json.data.length))
    for (const task of rejoined(pending))
      if (
        !ids.has(task.task.id as string) &&
        readHolds(read, task.task, task.active)
      )
        created.push(task);
  if (created.length === 0) return json;
  const extra = created.filter(({ task }) => !ids.has(task.id as string));
  if (extra.length === 0) return json;
  // NOTE: the rows added here are counted apart (`OFFLINE_ADDED`), so reading the next page starts
  // where the server's first one ended (Codex r11 on #438).
  const rows = extra.map(({ task, zone }) => placed(task, zone));
  return {
    ...json,
    data: [...rows, ...json.data],
    total: (Number(json.total) || 0) + extra.length,
    [OFFLINE_ADDED]: (Number(json[OFFLINE_ADDED]) || 0) + extra.length,
  };
}

function rejoined(pending: QueuedWrite[]) {
  const writes = new Map<string, QueuedWrite[]>();
  for (const write of pending) {
    if (write.kind === "comment" || write.kind === "create") continue;
    if (write.taskId === null || isTemporaryId(write.taskId)) continue;
    const id = realIdOf(write.taskId);
    writes.set(id, [...(writes.get(id) ?? []), write]);
  }
  const out: {
    task: Record<string, unknown>;
    zone: string | undefined;
    active: boolean;
  }[] = [];
  for (const [id, on] of writes) {
    if (
      !on.some((w) => w.kind === "reopen" || fieldsOf(w).includes("assignees"))
    )
      continue;
    const [first, ...rest] = on;
    if (!first) continue;
    const task: Record<string, unknown> = { ...first.local };
    for (const write of rest)
      Object.assign(task, pickFields(write.local, new Set(fieldsOf(write))));
    const last = on.at(-1);
    if (task.isOpen !== true || !isTaskLike({ ...task, id })) continue;
    out.push({
      task: { ...task, id },
      zone: last?.zone,
      active: on.some((w) => w.activeProject === true),
    });
  }
  return out;
}

// NOTE: My tasks' due groups count what the queue shows: a row it added, and a row whose queued
// dates moved it to another group, each counted where it now is. What the queue changed is kept
// apart (`OFFLINE_GROUPS`), so a list read in pages counts it from every page (Codex r39 and r40 on
// #438).
export const OFFLINE_GROUPS = "offlineGroups";

function regroupedCounts(before: unknown, after: unknown): unknown {
  if (!isRecord(after) || !isRecord(after.groups) || !Array.isArray(after.data))
    return after;
  const tally = (json: unknown) => {
    const out = new Map<string, number>();
    if (isRecord(json) && Array.isArray(json.data))
      for (const row of json.data as Record<string, unknown>[])
        if (typeof row?.due === "string")
          out.set(row.due, (out.get(row.due) ?? 0) + 1);
    return out;
  };
  const was = tally(before);
  const now = tally(after);
  const groups = { ...(after.groups as Record<string, number>) };
  const kept = isRecord(after[OFFLINE_GROUPS])
    ? { ...(after[OFFLINE_GROUPS] as Record<string, number>) }
    : {};
  let changed = false;
  for (const group of new Set([...was.keys(), ...now.keys()])) {
    const delta = (now.get(group) ?? 0) - (was.get(group) ?? 0);
    if (delta === 0 || typeof groups[group] !== "number") continue;
    groups[group] = (groups[group] as number) + delta;
    kept[group] = (kept[group] ?? 0) + delta;
    changed = true;
  }
  return changed ? { ...after, groups, [OFFLINE_GROUPS]: kept } : after;
}

export function offlineGroups(page: unknown): Record<string, number> {
  return isRecord(page) && isRecord(page[OFFLINE_GROUPS])
    ? (page[OFFLINE_GROUPS] as Record<string, number>)
    : {};
}

// NOTE: Today's section counts the same way: what the queue changed of them is kept apart, so a
// view read in pages counts it from every page, not only from the last one's counts (Codex r93 on
// #438).
export const OFFLINE_SECTIONS = "offlineSections";

function sectionShift(before: unknown, after: unknown): unknown {
  if (
    !isRecord(before) ||
    !isRecord(after) ||
    !isRecord(before.counts) ||
    !isRecord(after.counts)
  )
    return after;
  const kept: Record<string, number> = isRecord(after[OFFLINE_SECTIONS])
    ? { ...(after[OFFLINE_SECTIONS] as Record<string, number>) }
    : {};
  let changed = false;
  for (const [section, now] of Object.entries(after.counts)) {
    const was = before.counts[section];
    if (typeof now !== "number" || typeof was !== "number" || now === was)
      continue;
    kept[section] = (kept[section] ?? 0) + (now - was);
    changed = true;
  }
  return changed ? { ...after, [OFFLINE_SECTIONS]: kept } : after;
}

export function offlineSections(page: unknown): Record<string, number> {
  return isRecord(page) && isRecord(page[OFFLINE_SECTIONS])
    ? (page[OFFLINE_SECTIONS] as Record<string, number>)
    : {};
}

export const OFFLINE_ADDED = "offlineAdded";

// NOTE: a list's total: the server's, from its latest page, plus the tasks created offline the
// first page carries (Codex r17 on #438).
export function listTotal(
  pages: readonly { data: unknown[]; total?: number }[],
  latest: { data: unknown[]; total?: number },
): number {
  // NOTE: the queue's changes on every page read, not only the first: a completion takes a row out
  // of whichever page held it (Codex r43 on #438).
  return (
    serverPage(latest).total +
    pages.reduce(
      (sum, page) =>
        sum + (Number((page as Record<string, unknown>)[OFFLINE_ADDED]) || 0),
      0,
    )
  );
}

// NOTE: a page's own rows and total, as the server sent them, without the tasks created offline
// the queue put at its top.
export function serverPage(page: { data: unknown[]; total?: number }): {
  count: number;
  total: number;
} {
  const added = Number((page as Record<string, unknown>)[OFFLINE_ADDED]) || 0;
  return {
    count: page.data.length - added,
    total: (page.total ?? 0) - added,
  };
}

// NOTE: the group a created task's dates put it in, on the calendar of the person who made it.
function placed(task: Record<string, unknown>, zone: string | undefined) {
  if (!zone || !isRecord(task.status)) return { due: "noDate", ...task };
  try {
    const shown = task as unknown as Task;
    const { due, overdue, bucket } = impliedGroups(
      shown,
      calendarDay(zone, 0),
      zone,
      [],
    );
    return { ...task, due, overdue, ...(bucket && { bucket }) };
  } catch {
    return { due: "noDate", ...task };
  }
}

// NOTE: a created task the server saved goes into the kept lists that would hold it, so they show it
// offline before their next read; the queue entry that showed it is gone (Codex r20 on #438).
async function keepInLists(
  owner: string,
  task: Record<string, unknown>,
  zone: string | undefined,
  // NOTE: a task that may be on another page of a longer list: only a list read whole takes it.
  mayBeElsewhere = false,
  // NOTE: when the request the task answers was sent.
  sentAt?: number,
  carries?: string,
): Promise<void> {
  if (await isSuperseded(owner, task, sentAt)) return;
  const active =
    typeof task.projectId === "string" &&
    (await projectActive(task.projectId, owner));
  return updateKeptAnswers(
    owner,
    ["GET /api/v1/views/mine", "POST /api/v1/tasks/search"],
    (read, json, keptSentAt) => {
      if (!isRecord(json) || !Array.isArray(json.data)) return null;
      if (!readHolds(read, task, active)) return null;
      if (mayBeElsewhere && partOfMore(json, json.data.length)) return null;
      // NOTE: a list read after the request went is the newer copy (docs/pwa.md): it already says
      // whether the task is in it, counted on another page or left out (completed meanwhile), and is
      // not changed by this answer (Codex r61 and r66 on #438).
      if (
        keptSentAt !== undefined &&
        sentAt !== undefined &&
        keptSentAt > sentAt
      )
        return null;
      if ((json.data as { id?: unknown }[]).some((t) => t.id === task.id))
        return null;
      // NOTE: counted apart from the server's rows, so the next page is still read where the
      // kept one ended (Codex r24 on #438).
      const row = placed(task, zone);
      return regroupedCounts(json, {
        ...json,
        data: [row, ...json.data],
        total: (Number(json.total) || 0) + 1,
        [OFFLINE_ADDED]: (Number(json[OFFLINE_ADDED]) || 0) + 1,
      });
    },
    sentAt,
    carries,
  );
}

// NOTE: fazer-ai/projects#1362. A task created linked goes into the kept links of the tasks on the
// other side, which showed it while it waited, and an edit of it changes its row there, so the
// connection falling again before they are read does not take either from them.
async function keepInLinks(
  owner: string,
  task: Record<string, unknown>,
  sentAt?: number,
  carries?: string,
): Promise<void> {
  if (!Array.isArray(task.links) || task.links.length === 0) return;
  if (await isSuperseded(owner, task, sentAt)) return;
  const answered = task as unknown as LinkedTaskAnswer;
  const others = new Set(answered.links.map((link) => link.task.id));
  for (const other of others)
    await updateKeptAnswers(
      owner,
      // NOTE: the task's own copy too, which answers for links never read on their own
      // (`inferredLinks`) and carries their count.
      [`GET /api/v1/tasks/${other}/links `, `GET /api/v1/tasks/${other} `],
      (read, json, keptSentAt) => {
        const field = read.path.endsWith("/links") ? "data" : "links";
        const list = isRecord(json) ? json[field] : undefined;
        if (!isRecord(json) || !Array.isArray(list)) return null;
        // NOTE: a list read after the request went already says whether the link is there.
        if (
          keptSentAt !== undefined &&
          sentAt !== undefined &&
          keptSentAt > sentAt
        )
          return null;
        const next = withAnsweredTask(list, other, answered);
        if (next === list) return null;
        return {
          ...json,
          [field]: next,
          ...(field === "links" && { linksCount: next.length }),
        };
      },
      sentAt,
      carries,
    );
}

// NOTE: a replayed edit's task replaces its rows in the kept lists, so they do not fall back to the
// old values once the write that laid over them is gone, offline or after a reload (Codex r23 on
// #438).
// NOTE: the task's own copy says whether a replay's answer is still the latest: one kept newer (a
// change after it, read meanwhile) leaves the lists' membership alone (Codex r58 and r59 on #438),
// and so does a refusal of the task read since the request went, deleted or out of reach (Codex
// r61); for a create or a reopen too (Codex r63 on #438).
async function isSuperseded(
  owner: string,
  task: Record<string, unknown>,
  sentAt: number | undefined,
): Promise<boolean> {
  const own = await readCachedJson<{ updatedAt?: unknown }>(
    "GET",
    `/api/v1/tasks/${task.id}`,
    "",
    owner,
  ).catch(() => null);
  const refused = await refusedReadAt(owner, `/api/v1/tasks/${task.id}`);
  return (
    isNewer(own?.updatedAt, task.updatedAt) ||
    (refused !== undefined && (sentAt === undefined || refused >= sentAt))
  );
}

async function refreshInLists(
  owner: string,
  task: Record<string, unknown>,
  zone: string | undefined,
  // NOTE: when the request the task answers was sent.
  sentAt?: number,
  carries?: string,
): Promise<void> {
  const active =
    zone !== undefined && typeof task.projectId === "string"
      ? await projectActive(task.projectId, owner)
      : false;
  const fields = new Set([...TASK_FIELDS, "updatedAt"]);
  const superseded = await isSuperseded(owner, task, sentAt);
  return updateKeptAnswers(
    owner,
    ["GET /api/v1/views/", "POST /api/v1/tasks/search"],
    (read, json, keptSentAt) => {
      let changed = false;
      const walk = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(walk);
        if (!isRecord(value)) return value;
        // NOTE: never over a newer row a read kept while the replay was out (Codex r43 on #438), the
        // same version read after the request went included (Codex r55 on #438).
        if (
          isTaskLike(value) &&
          value.id === task.id &&
          !isNewer(value.updatedAt, task.updatedAt) &&
          !readAfter(value.updatedAt, task.updatedAt, keptSentAt, sentAt)
        ) {
          changed = true;
          // NOTE: every field of the server's task the row holds (its project, recurrence, counts),
          // besides the ones every row shows; what only the list adds (its grouping) stays (Codex r53
          // on #438).
          const merged: Record<string, unknown> = { ...value };
          for (const [field, held] of Object.entries(task))
            if (field in value || fields.has(field)) merged[field] = held;
          return zone && "due" in value ? regrouped(merged, zone) : merged;
        }
        const out: Record<string, unknown> = {};
        for (const [key, inner] of Object.entries(value))
          out[key] = walk(inner);
        return out;
      };
      const walked = walk(json);
      const next = superseded
        ? walked
        : PERSONAL_READS.has(read.path) && knowsWhose(task) && !isMine(task)
          ? withoutMine(walked, task.id)
          : projectExcludes(read, task)
            ? withoutRow(walked, task.id)
            : closedOut(read, walked, task);
      const today =
        read.path === "/api/v1/views/today" ||
        read.path === "/api/v1/views/mine/today";
      const upcoming =
        read.path === "/api/v1/views/upcoming" ||
        read.path === "/api/v1/views/mine/upcoming";
      // NOTE: a kept Today or Upcoming that did not hold the task takes it in when its dates or
      // status now put it there (Codex r31 on #438).
      // NOTE: not a task the answer holds already, a newer row of it included (Codex r45 on #438).
      const incoming =
        !changed &&
        !superseded &&
        // NOTE: nor into a view read after the request went, which already left it out (Codex r70
        // on #438).
        !(
          keptSentAt !== undefined &&
          sentAt !== undefined &&
          keptSentAt > sentAt
        ) &&
        !heldIds(json).has(String(task.id)) &&
        zone &&
        active &&
        (today || upcoming) &&
        mayComeIn(read, task)
          ? [task]
          : [];
      if (!changed && incoming.length === 0) return null;
      // NOTE: and in a kept Upcoming, the task goes to the day its dates now put it on (Codex r24 on
      // #438).
      const id = String(task.id);
      if (!zone) return regroupedCounts(json, next);
      const byTask = new Map([
        [
          id,
          { local: task, fields: new Set(["dueAt", "startAt", "statusId"]) },
        ],
      ]);
      const zones = new Map([[id, zone]]);
      // NOTE: and in a kept Today, to the section its dates now put it in (Codex r29 on #438).
      const placed = today
        ? rebucketToday(next, byTask, zones, incoming)
        : upcoming
          ? rebucketUpcoming(withoutClosed(next, task), byTask, zones, incoming)
          : regroupedCounts(json, next);
      return !changed && placed === next ? null : sectionShift(json, placed);
    },
    sentAt,
    carries,
  );
}

// NOTE: the create's task with each later write's own fields on top, in order: another tab's edit
// may have been made from the same create, without the first one's change (Codex r56 on #438).
function byTaskLocal(create: QueuedWrite, pending: QueuedWrite[]) {
  const shown: Record<string, unknown> = { ...create.local };
  for (const write of pending)
    if (
      write !== create &&
      write.taskId === create.taskId &&
      write.kind !== "comment"
    )
      Object.assign(shown, pickFields(write.local, new Set(fieldsOf(write))));
  return shown;
}

// NOTE: a thread with comments waiting and no copy (the panel skipped reading it while it counted
// none) is an empty page the overlay adds them to (Codex r8 on #438).
function offlineFallback(read: OverlaidRead): unknown {
  if (read.method !== "GET" || loadedFor !== offlineUser()) return undefined;
  const match = /^\/api\/v1\/(tasks|projects)\/([^/]+)\/comments$/.exec(
    read.path,
  );
  if (!match) return undefined;
  // NOTE: only the thread's first read: an older page the copy lacks is history the queue does not
  // hold, and stays a failure (Codex r76 on #438).
  if (Number(new URLSearchParams(read.search).get("offset") ?? 0) > 0)
    return undefined;
  const type = match[1] === "tasks" ? "TASK" : "PROJECT";
  const waiting = state.writes.some(
    (w) =>
      w.state === "pending" &&
      w.kind === "comment" &&
      w.local.entityType === type &&
      realIdOf(String(w.local.entityId)) === realIdOf(String(match[2])),
  );
  return waiting ? { data: [], total: 0, offset: 0, limit: 0 } : undefined;
}

setAnswerOverlay(overlay);
setLocalRoute(localRoute);
setOfflineFallback(offlineFallback);

// NOTE: a page opened with writes left from before (closed offline, reopened online) sends them.
function loadAndReplay(): void {
  void serial(() => load())
    .then(() => {
      // NOTE: a store that could not be read at startup is read again later, not taken as empty
      // (Codex r79 on #438).
      if (unreadable) retryLater();
      else if (
        !isNetworkFailing() &&
        state.writes.some((w) => w.state === "pending")
      )
        void replayQueue();
      else if (!isNetworkFailing()) void replayOtherOrganizations();
    })
    .catch(() => undefined);
}
loadAndReplay();
// NOTE: fazer-ai/projects#649. The page's organization became known after startup (its store could
// not open before): its queue is read and replayed as at startup (Codex r19 on #771).
onPageOrganizationKnown(loadAndReplay);

// NOTE: a task created offline that the server already gave an id, without replaying a create.
export function resolveTemporaryIdForTests(temp: string, real: string): void {
  state = { ...state, ids: { ...state.ids, [temp]: real } };
  emit();
}

// NOTE: a comment written offline that the server already gave an id, without replaying it.
export function resolveTemporaryCommentIdForTests(
  temp: string,
  real: string,
): void {
  state = { ...state, commentIds: { ...state.commentIds, [temp]: real } };
}

export function resetOfflineQueueForTests(): void {
  if (retry !== null) clearTimeout(retry);
  retry = null;
  retryMs = 0;
  unreadable = false;
  state = EMPTY;
  loadedFor = null;
  replaying = null;
  replayingOthers = null;
  others.clear();
  chain = Promise.resolve();
  emit();
}
