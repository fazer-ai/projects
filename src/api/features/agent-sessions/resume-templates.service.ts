import type { TransactionClient } from "@/api/lib/tx";
import {
  AGENT_SESSION_CLIENT_PATTERN,
  OTHER_AGENT_CLIENT,
  RESUME_TEMPLATE_MAX,
  resumeTemplateProblem,
} from "@/shared/agent-sessions";

// NOTE: fazer-ai/projects#1033. The command a person copies (or the `projects` CLI runs, #1035) to
// reopen a session, one per client, plus `*` for every client without a default of its own. Only
// what the person changed is stored: no row is the platform's default, which the page and the CLI
// compute (`defaultResumeTemplate`), since only they know which platform they run on.

export const MAX_RESUME_TEMPLATES = 20;

export class ResumeTemplateRuleError extends Error {
  constructor(
    readonly code:
      | "resume_template_client"
      | "resume_template_length"
      | "resume_template_id"
      | "resume_template_position"
      | "resume_template_limit",
  ) {
    super(code);
    this.name = "ResumeTemplateRuleError";
  }
}

const CLIENT = new RegExp(AGENT_SESSION_CLIENT_PATTERN);

export async function resumeTemplatesOf(
  client: TransactionClient,
  userId: bigint,
): Promise<Record<string, string>> {
  const rows = await client.resumeCommandTemplate.findMany({
    where: { userId },
    orderBy: { client: "asc" },
    select: { client: true, template: true },
  });
  return Object.fromEntries(rows.map((row) => [row.client, row.template]));
}

// NOTE: partial, as every preference PATCH: a client left out keeps its template, `null` goes back
// to the default. A template must name `{id}`, the one thing that makes it reopen a session, with
// each placeholder a whole word and the command starting with the person's own text
// (`resumeTemplateProblem`). Every rule is checked before anything is written.
export async function updateResumeTemplates(
  client: TransactionClient,
  userId: bigint,
  patch: Readonly<Record<string, string | null>>,
): Promise<Record<string, string>> {
  const entries = Object.entries(patch);
  for (const [name, template] of entries) {
    if (name !== OTHER_AGENT_CLIENT && !CLIENT.test(name)) {
      throw new ResumeTemplateRuleError("resume_template_client");
    }
    if (template === null) continue;
    const trimmed = template.trim();
    if (trimmed.length === 0 || trimmed.length > RESUME_TEMPLATE_MAX) {
      throw new ResumeTemplateRuleError("resume_template_length");
    }
    // NOTE: `{id}` present, every placeholder a whole word, and never the first one: the shared
    // rule `renderResumeCommand` checks again before it fills anything in.
    const problem = resumeTemplateProblem(trimmed);
    if (problem) throw new ResumeTemplateRuleError(problem);
  }
  // NOTE: one change of a person's templates at a time: two requests adding different clients would
  // each read 19 and both pass the limit. The person's row is the lock (Codex r1 on #1037).
  await client.$queryRaw`SELECT 1 FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
  const after = { ...(await resumeTemplatesOf(client, userId)) };
  for (const [name, template] of entries) {
    if (template === null) delete after[name];
    else after[name] = template.trim();
  }
  if (Object.keys(after).length > MAX_RESUME_TEMPLATES) {
    throw new ResumeTemplateRuleError("resume_template_limit");
  }
  const reset = entries
    .filter(([, template]) => template === null)
    .map(([name]) => name);
  if (reset.length > 0) {
    await client.resumeCommandTemplate.deleteMany({
      where: { userId, client: { in: reset } },
    });
  }
  for (const [name, template] of entries) {
    if (template !== null) {
      await client.resumeCommandTemplate.upsert({
        where: { userId_client: { userId, client: name } },
        create: { userId, client: name, template: template.trim() },
        update: { template: template.trim() },
      });
    }
  }
  return resumeTemplatesOf(client, userId);
}
