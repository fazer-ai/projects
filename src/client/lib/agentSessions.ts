import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";
import { idempotencyHeaders, newKey, unwrap } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md). A task's agent sessions and the person's
// resume command templates.

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;
type DataOf<F extends (...args: never[]) => Promise<{ data: unknown }>> = Ok<
  Awaited<ReturnType<F>>["data"]
>;

export type AgentSession = DataOf<
  ReturnType<typeof api.api.v1.tasks>["agent-sessions"]["get"]
>["data"][number];

// NOTE: one page of the task's sessions of the person, newest first, and how many there are in all.
export async function fetchAgentSessions(
  taskId: string,
  page: { limit: number; offset: number },
): Promise<{ data: AgentSession[]; total: number; anyRecorded: boolean }> {
  const answer = unwrap(
    await api.api.v1.tasks({ id: taskId })["agent-sessions"].get({
      query: page,
    }),
  );
  return {
    data: answer.data,
    total: answer.total,
    anyRecorded: answer.anyRecorded,
  };
}

// NOTE: `key` is the confirmation's, the same on every retry of it.
export async function removeAgentSession(
  id: string,
  key: string = newKey(),
): Promise<void> {
  unwrap(
    await api.api.v1["agent-sessions"]({ id }).delete(
      {},
      idempotencyHeaders(key),
    ),
  );
}

export async function fetchResumeTemplates(): Promise<Record<string, string>> {
  return unwrap(await api.api.v1.me["resume-command-templates"].get())
    .templates;
}

export async function patchResumeTemplates(
  templates: Record<string, string | null>,
): Promise<Record<string, string>> {
  const saved = unwrap(
    await api.api.v1.me["resume-command-templates"].patch(
      { templates },
      idempotencyHeaders(),
    ),
  ).templates;
  forgetSharedTemplates();
  return saved;
}

// NOTE: fazer-ai/projects#1237. The person's templates as every task row reads them: one read per
// person, started as soon as a row shows a session, never on the click. A clipboard write after a
// network wait has lost the click's user activation in Safari, so the row copies only what is
// already here. A save in Settings → Agents drops it, since nothing says the account that saved is
// the one the cache was read for, and the rows read it again for whoever is signed in. Every read
// carries the generation it started in, so one that a save or another account overtook is dropped.
interface SharedTemplates {
  generation: number;
  userId: string | null;
  templates?: Record<string, string>;
  failed: boolean;
  loading: Promise<void> | null;
}

let generation = 0;
let shared: SharedTemplates = {
  generation,
  userId: null,
  failed: false,
  loading: null,
};
const listeners = new Set<() => void>();

function forgetSharedTemplates(): void {
  generation += 1;
  shared = { generation, userId: null, failed: false, loading: null };
  emit();
}

function emit(): void {
  for (const listener of listeners) listener();
}

function loadSharedTemplates(userId: string): Promise<void> {
  if (shared.userId !== userId) {
    generation += 1;
    shared = { generation, userId, failed: false, loading: null };
  }
  if (shared.loading) return shared.loading;
  const started = generation;
  const loading = fetchResumeTemplates().then(
    (templates) => {
      if (started !== generation) return;
      shared = { generation, userId, templates, failed: false, loading: null };
      emit();
    },
    () => {
      if (started !== generation) return;
      shared = { ...shared, failed: true, loading: null };
      emit();
    },
  );
  shared = { ...shared, failed: false, loading };
  emit();
  return loading;
}

export interface RowTemplates {
  templates: Record<string, string> | undefined;
  failed: boolean;
  // NOTE: reads them again after a failure, and resolves once that read is over.
  retry: () => Promise<void>;
}

export function useRowResumeTemplates(
  userId: string | null | undefined,
  enabled: boolean,
): RowTemplates {
  const snapshot = useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => shared,
    () => shared,
  );
  const mine = userId != null && snapshot.userId === userId;
  const settled = mine && (snapshot.templates !== undefined || snapshot.failed);
  // NOTE: a save that overtook a read in flight drops it, so the generation is what starts the next.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the generation reruns this on purpose.
  useEffect(() => {
    if (!enabled || userId == null || settled) return;
    void loadSharedTemplates(userId);
  }, [enabled, userId, settled, snapshot.generation]);
  return {
    templates: mine ? snapshot.templates : undefined,
    failed: mine && snapshot.failed,
    retry: () =>
      userId == null ? Promise.resolve() : loadSharedTemplates(userId),
  };
}

// NOTE: for tests, which share the module between cases.
export function resetRowResumeTemplatesForTests(): void {
  forgetSharedTemplates();
}
