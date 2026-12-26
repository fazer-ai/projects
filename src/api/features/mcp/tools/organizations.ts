import { Type } from "@sinclair/typebox";
import {
  cancelOrganizationDeletion,
  getOrganizationDeletion,
  OrganizationDeletionError,
  scheduleOrganizationDeletion,
} from "@/api/features/deletion/organization-deletion.service";
import { IdArg, requireToolId } from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import {
  getAgentInstructions,
  setAgentInstructions,
} from "@/api/features/organizations/agent-instructions.service";
import {
  getOrganization,
  listMembers,
} from "@/api/features/organizations/organizations.service";
import { inBackground } from "@/api/lib/background";
import { ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 8.2). The organization the credential
// acts in and its members, read through the same service as `GET /v1/organization` and
// `GET /v1/organization/members`. Changing either is a person's, in the browser.
// NOTE: fazer-ai/projects#1345. The rules for agents are written with `admin` and `confirm: true`: the
// text goes into the context of every member's agents.
// NOTE: fazer-ai/projects#885 (docs/deletion.md). The one write is the scheduled deletion, which is
// not a takeover the way changing members would be: it only runs 30 days later, every owner is told
// by e-mail at once, and any owner cancels it with a button. It needs `admin`, an owner as the key's
// person, the organization's address typed again and `confirm: true`.

const ORGANIZATION_GET = defineTool({
  name: "organization_get",
  description:
    "The organization this credential acts in: `{ id, slug, name, role }`, where `role` (owner, admin, member) is your owner's there. The slug is the first segment of the app's addresses (`/<slug>/t/12`).",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => getOrganization(principal),
});

const ORGANIZATION_MEMBERS_LIST = defineTool({
  name: "organization_members_list",
  description:
    "Every member of this organization with their role (owner, admin, member) and their active agents, owners first. `email` is filled only when your owner is an owner or admin here. To find someone by name, people_search.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => ({
    data: await listMembers(principal),
  }),
});

const ORGANIZATION_AGENT_INSTRUCTIONS_GET = defineTool({
  name: "organization_agent_instructions_get",
  description:
    "The rules this organization wrote for every agent working in it: `{ text, maxLength, updatedAt, updatedBy }`. `text` is markdown, empty when there are none; `updatedBy` is who changed it last. The same text comes in this server's instructions and in whoami's `organization.agentInstructions`.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => getAgentInstructions(principal),
});

const ORGANIZATION_AGENT_INSTRUCTIONS_SET = defineTool({
  name: "organization_agent_instructions_set",
  description: `Replace the rules this organization gives to every agent of every member. Only when your owner is an owner or admin here and asked for it. \`text\` is the whole new text, in markdown, at most ${ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH} characters (a longer one is unprocessable); empty removes the rules. To change part of it, read it first with organization_agent_instructions_get, send all of it back and its \`updatedAt\` as \`ifUpdatedAt\`, so you never erase what someone wrote meanwhile. Agents get it in their next session. Needs confirm: true. Returns \`before\` and \`after\`.`,
  mode: "write",
  scope: "admin",
  requiresConfirm: {
    undo: "Call it again with the text in `before` to put the old rules back.",
  },
  input: Type.Object({
    text: Type.String({
      description: `The whole text, in markdown, at most ${ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH} characters. Empty removes the rules.`,
    }),
    ifUpdatedAt: Type.Optional(
      Type.Union([Type.String({ maxLength: 64 }), Type.Null()], {
        description:
          "The updatedAt you read, null included: when the text changed since, nothing is written and the refusal is conflict, with current (the text as it is now).",
      }),
    ),
  }),
  handler: async (args, context) =>
    setAgentInstructions(
      context.principal,
      args.text,
      args.ifUpdatedAt,
      writeClient(context),
    ),
});

const ORGANIZATION_DELETION_GET = defineTool({
  name: "organization_deletion_get",
  description:
    "This organization's scheduled deletion: { available, canManage, communityGrant, deletion }, where deletion is null or { id, requestedAt, dueAt, via, requestedBy }. A scheduled organization keeps working until dueAt; then every project, task, comment and file of it is deleted for good. Same answer as GET /api/v1/organization/deletion.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => getOrganizationDeletion(principal),
});

const ORGANIZATION_DELETION_SCHEDULE = defineTool({
  name: "organization_deletion_schedule",
  description:
    "Schedule the deletion of this organization for 30 days from now. Only when your owner is an owner here and asked for it: every owner is e-mailed, and every member, the owners included, is asked to export their own Pessoal (an Inbox notification and an e-mail, docs/portability.md 3.7), every member sees the date, and on that date every project, task, comment and file of the organization is deleted for good. confirmSlug is the organization's address (organization_get's slug). Needs confirm: true. Returns { deletion }.",
  mode: "write",
  scope: "admin",
  requiresConfirm: {
    undo: "organization_deletion_cancel undoes it until the due date; after that nothing does.",
  },
  input: Type.Object({
    confirmSlug: Type.String({
      minLength: 1,
      maxLength: 64,
      description: "The organization's address, typed again.",
    }),
  }),
  handler: async (args, context) => {
    const scheduled = await scheduleOrganizationDeletion(
      context.principal,
      { confirm: args.confirmSlug },
      writeClient(context),
    );
    context.afterCommit.push(() => inBackground(scheduled.notify));
    return { deletion: scheduled.deletion };
  },
});

const ORGANIZATION_DELETION_CANCEL = defineTool({
  name: "organization_deletion_cancel",
  description:
    "Cancel this organization's scheduled deletion; the organization stays exactly as it is and every owner is e-mailed. Your owner must be an owner here. Pass `requestId`, the `deletion.id` organization_deletion_get returned, so only that request is cancelled (not_found when it was settled meanwhile, even with a newer one open). Returns { canceled: true }.",
  mode: "write",
  scope: "admin",
  input: Type.Object({
    requestId: Type.Optional(
      IdArg("The request to cancel, as organization_deletion_get returned it."),
    ),
  }),
  handler: async (args, context) => {
    const requestId =
      args.requestId === undefined
        ? undefined
        : requireToolId(
            args.requestId,
            () => new OrganizationDeletionError("not_scheduled"),
          );
    const canceled = await cancelOrganizationDeletion(
      context.principal,
      writeClient(context),
      undefined,
      requestId,
    );
    context.afterCommit.push(() => inBackground(canceled.notify));
    return { canceled: true };
  },
});

export const ORGANIZATION_TOOLS = [
  ORGANIZATION_GET,
  ORGANIZATION_MEMBERS_LIST,
  ORGANIZATION_AGENT_INSTRUCTIONS_GET,
  ORGANIZATION_AGENT_INSTRUCTIONS_SET,
  ORGANIZATION_DELETION_GET,
  ORGANIZATION_DELETION_SCHEDULE,
  ORGANIZATION_DELETION_CANCEL,
];
