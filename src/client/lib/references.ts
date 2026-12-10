import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";
import { onOfflineIdentity } from "@/client/lib/offlineCache";
import { unwrap } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#571. The titles behind `#123` and pasted app links, read through
// `GET /api/v1/references` with the reader's access. Every reference drawn in the same tick goes in
// one request (up to the route's 100 ids of a kind per request), whichever text it is in, and an
// answer is kept a minute, so a list of comments reads each id once. A reference the reader cannot
// see is `null`, the same as one that does not exist.

type ReferencesAnswer = Awaited<ReturnType<typeof fetchReferences>>;
export type TaskReference = ReferencesAnswer["tasks"][number];
export type ProjectReference = ReferencesAnswer["projects"][number];
export type ReferenceKind = "task" | "project";

const MAX_IDS_PER_REQUEST = 100;
const FRESH_MS = 60_000;

type Entry =
  | { state: "pending" }
  | {
      state: "ready";
      value: TaskReference | ProjectReference | null;
      at: number;
    };

const entries = {
  task: new Map<string, Entry>(),
  project: new Map<string, Entry>(),
};
const listeners = new Set<() => void>();
const queued = { task: new Set<string>(), project: new Set<string>() };
let flushScheduled = false;
// NOTE: an answer to a request sent before whoever is signed in changed is dropped, so one person's
// titles never reach the next person's screen.
let generation = 0;

onOfflineIdentity(() => {
  generation += 1;
  entries.task.clear();
  entries.project.clear();
  queued.task.clear();
  queued.project.clear();
  notify();
});

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// NOTE: bumped whenever whoever is signed in changes (another tab included). Anything that holds what
// one reader may see (this cache, the editor's `#` list) is keyed on it, so it is asked again for the
// next reader instead of shown to them (Codex r1 on #572).
export function useReaderGeneration(): number {
  return useSyncExternalStore(subscribe, () => generation);
}

async function fetchReferences(tasks: string[], projects: string[]) {
  return unwrap(
    await api.api.v1.references.get({
      query: {
        ...(tasks.length > 0 ? { tasks: tasks.join(",") } : {}),
        ...(projects.length > 0 ? { projects: projects.join(",") } : {}),
      },
    }),
  ).data;
}

function settle(kind: ReferenceKind, ids: string[], found: { id: string }[]) {
  const byId = new Map(found.map((row) => [row.id, row]));
  const at = Date.now();
  for (const id of ids)
    entries[kind].set(id, {
      state: "ready",
      value: (byId.get(id) as TaskReference | ProjectReference) ?? null,
      at,
    });
}

function flush() {
  flushScheduled = false;
  const sent = generation;
  const tasks = [...queued.task];
  const projects = [...queued.project];
  queued.task.clear();
  queued.project.clear();
  for (
    let start = 0;
    start < Math.max(tasks.length, projects.length);
    start += MAX_IDS_PER_REQUEST
  ) {
    const taskIds = tasks.slice(start, start + MAX_IDS_PER_REQUEST);
    const projectIds = projects.slice(start, start + MAX_IDS_PER_REQUEST);
    fetchReferences(taskIds, projectIds)
      .then((answer) => {
        if (sent !== generation) return;
        settle("task", taskIds, answer.tasks);
        settle("project", projectIds, answer.projects);
        notify();
      })
      .catch(() => {
        if (sent !== generation) return;
        // NOTE: a failed read leaves the text as written, and the reference is asked again the next
        // time it is drawn after a minute, not in a loop of failures.
        settle("task", taskIds, []);
        settle("project", projectIds, []);
        notify();
      });
  }
}

function request(kind: ReferenceKind, id: string) {
  const entry = entries[kind].get(id);
  if (entry?.state === "pending") return;
  if (entry?.state === "ready" && Date.now() - entry.at < FRESH_MS) return;
  entries[kind].set(id, { state: "pending" });
  queued[kind].add(id);
  if (!flushScheduled) {
    flushScheduled = true;
    queueMicrotask(flush);
  }
}

// NOTE: `undefined` while the answer is on its way, `null` for a reference the reader cannot see.
export function useReference(
  kind: "task",
  id: string,
): TaskReference | null | undefined;
export function useReference(
  kind: "project",
  id: string,
): ProjectReference | null | undefined;
export function useReference(
  kind: ReferenceKind,
  id: string,
): TaskReference | ProjectReference | null | undefined {
  const entry = useSyncExternalStore(subscribe, () => entries[kind].get(id));
  const reader = useReaderGeneration();
  // NOTE: asked on mount even when known, so an answer older than a minute (a title renamed
  // elsewhere) is read again the next time the text is drawn; and again for the next reader, after a
  // change of who is signed in emptied the cache, even when this one was still pending (its answer
  // was dropped, and the snapshot stayed `undefined` throughout).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reader` is what asks again after the cache was emptied
  useEffect(() => {
    request(kind, id);
  }, [reader, kind, id]);
  return entry?.state === "ready" ? entry.value : undefined;
}

// NOTE: the editor's `#` list asks for an id typed in full the same way the view does.
export async function lookupTaskReference(
  id: string,
): Promise<TaskReference | null> {
  const entry = entries.task.get(id);
  if (entry?.state === "ready" && Date.now() - entry.at < FRESH_MS)
    return entry.value as TaskReference | null;
  const answer = await fetchReferences([id], []);
  return answer.tasks[0] ?? null;
}

export function resetReferencesForTests() {
  generation += 1;
  entries.task.clear();
  entries.project.clear();
  queued.task.clear();
  queued.project.clear();
  flushScheduled = false;
}
