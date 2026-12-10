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
  return unwrap(
    await api.api.v1.me["resume-command-templates"].patch(
      { templates },
      idempotencyHeaders(),
    ),
  ).templates;
}
