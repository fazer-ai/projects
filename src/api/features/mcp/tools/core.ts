import { Type } from "@sinclair/typebox";
import { EntityType, UserKind } from "@/../generated/prisma/enums";
import {
  CHANGES_DEFAULT_LIMIT,
  CHANGES_MAX_LIMIT,
  CHANGES_VISIBILITY_DELAY_MS,
  listChanges,
} from "@/api/features/core/activity/activity.service";
import { serializeApiKey } from "@/api/features/core/api-keys/api-keys.http";
import { avatarUrlOf } from "@/api/features/core/principals/avatar";
import {
  serializePeopleOfProject,
  serializePeoplePage,
  whoamiOf,
} from "@/api/features/core/principals/principals.http";
import {
  listAgentsForOversight,
  MAX_PAGINATION_OFFSET,
  PEOPLE_DEFAULT_LIMIT,
  PEOPLE_MAX_LIMIT,
  searchPeople,
} from "@/api/features/core/principals/principals.service";
import { IdArg, requireProjectToolId } from "@/api/features/mcp/tools/args";
import { defineTool, McpToolError } from "@/api/features/mcp/tools/define";
import { searchPeopleOfProject } from "@/api/features/tasks/projects/access.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { TaskNotFoundError } from "@/api/features/tasks/tasks/tasks.service";
import { translate } from "@/api/lib/i18n";
import { ID_PATTERN, MAX_BIGINT_ID, parseCursor } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import { ADMIN_AGENTS_PAGE_SIZE, PAGE_SIZE_MAX } from "@/shared/page-limits";

// NOTE: The tools over `core` (issues #2 and #3): each one is the REST route of the same name
// reached through another door, so the payloads come from the same serializers and a parity test
// compares the two byte for byte.

const WHOAMI = defineTool({
  name: "whoami",
  description:
    "Who this API key acts as: the user (human or agent, with handle and timezone; an agent with `owner`, the person it works for), `via` (MCP), the scopes the key holds (read, write, admin), `today`, the calendar date in the user's timezone, `todayWeekday`, that date's weekday (ISO, lowercase English: 'monday' to 'sunday'), `organization`, where this credential acts (`slug`, `name`, `role`, the role there of the person you work for, and `agentInstructions`, the rules it wrote for every agent working in it, null when it has none: follow them), and `locale`, the language that person uses the app in (`en`, `pt-BR` or null when none was saved yet). Call this first: relative dates such as 'today' or 'amanhã' in other tools resolve against that date and timezone, name the weekday from `todayWeekday` rather than from your own clock, and the scopes say which tools will refuse you.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async (_args, { principal }) => whoamiOf(principal),
});

const projectNotFound = () => new TaskNotFoundError("project");

const PEOPLE_SEARCH = defineTool({
  name: "people_search",
  description: `Find the members of the organization and their agents, by a case-insensitive substring of name, email or handle; without \`q\` lists everyone. \`kind\` (HUMAN or AGENT) keeps one of the two. Deactivated users are never returned. Use it to turn a name into the \`handle\` other tools take (assignees, mentions). Paginated: \`limit\` (default ${PEOPLE_DEFAULT_LIMIT}, at most ${PEOPLE_MAX_LIMIT}) and \`offset\`; \`total\` counts every match. With \`projectId\`, each row also carries \`hasAccess\`: whether that person sees the project and its tasks. Someone without access can still be assigned or mentioned, but hears nothing of it; a project you cannot see is not_found.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    projectId: Type.Optional(IdArg("A project you can see.")),
    q: Type.Optional(Type.String({ maxLength: 200 })),
    kind: Type.Optional(literalUnion(Object.values(UserKind))),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: PEOPLE_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async ({ projectId, ...search }, { principal }) => {
    if (projectId === undefined)
      return serializePeoplePage(
        await searchPeople({ ...search, orgId: principal.orgId }),
      );
    const page = await searchPeopleOfProject(
      viewerOf(principal),
      await requireProjectToolId(principal.orgId, projectId, projectNotFound),
      search,
    );
    if (!page) throw projectNotFound();
    return serializePeopleOfProject(page);
  },
});

const CHANGES_SINCE = defineTool({
  name: "changes_since",
  description: `What changed since a cursor: activities (who did what to which entity, through which channel, with before and after) in id order, oldest first. Start with \`since: 0\`, store \`nextCursor\` and pass it back next time; an empty page echoes your cursor, so storing it never rewinds. A row appears about ${CHANGES_VISIBILITY_DELAY_MS / 1000} seconds after it is written, on purpose. Optional \`entityType\` filter and \`limit\` (default ${CHANGES_DEFAULT_LIMIT}, at most ${CHANGES_MAX_LIMIT}).`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    // NOTE: A number or a string, because `since: 0` is what anyone types first and a stored
    // cursor is a string (ids pass 2^53, where a JSON number stops being exact).
    since: Type.Optional(
      Type.Union([
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        Type.String({ pattern: ID_PATTERN }),
      ]),
    ),
    entityType: Type.Optional(literalUnion(Object.values(EntityType))),
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: CHANGES_MAX_LIMIT }),
    ),
  }),
  handler: async (args, { principal }) => {
    const since = parseCursor(String(args.since ?? 0));
    if (since === null) {
      throw new McpToolError(
        "unprocessable",
        translate(
          "errors.cursorOutOfRange",
          `since must be a cursor between 0 and ${MAX_BIGINT_ID}`,
        ),
      );
    }
    return listChanges({
      since,
      limit: args.limit ?? CHANGES_DEFAULT_LIMIT,
      entityType: args.entityType,
      // NOTE: The same reader filter as GET /changes, applied by the service: an activity on
      // something this principal cannot open is left out here exactly as it is there.
      viewer: principal,
    });
  },
});

// NOTE: The organization admin's oversight through MCP (fazer-ai/projects#80, #646): every agent
// whose owner is a member of the key's organization, with its owner and its keys there. Only a key
// with the `admin` scope sees it in `tools/list` at all.
const ADMIN_AGENTS_LIST = defineTool({
  name: "admin_agents_list",
  description: `Admin only. Every agent of every member of the organization, deactivated ones included, each with its owner and all of its API keys in the organization (scopes, expiry, revocation, last use; never a token). For auditing who holds which credential. By page number, an agent a row with all of its keys: { data, total, page, pageSize, totalPages, liveAdminKeys, liveAt, nextAdminExpiry }. pageSize is ${ADMIN_AGENTS_PAGE_SIZE} by default and at most ${PAGE_SIZE_MAX} (a larger one is unprocessable, and the message names the ceiling), and a page past the last one answers the last page. liveAdminKeys counts the organization's live keys with the admin scope, whatever the page, at liveAt, the instant they were counted; nextAdminExpiry is the earliest expiry among them (null for none).`,
  mode: "read",
  scope: "admin",
  input: Type.Object(
    {
      page: Type.Optional(
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      ),
      pageSize: Type.Optional(
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      ),
    },
    { additionalProperties: false },
  ),
  handler: async (args, context) => {
    const { items, ...page } = await listAgentsForOversight(
      context.principal.orgId,
      { page: args.page, pageSize: args.pageSize },
    );
    return {
      data: items.map((agent) => ({
        id: agent.id.toString(),
        handle: agent.handle,
        name: agent.name,
        avatarUrl: avatarUrlOf(agent),
        isDefault: agent.isDefaultAgent,
        deactivatedAt: agent.deactivatedAt,
        owner: agent.owner && {
          id: agent.owner.id.toString(),
          handle: agent.owner.handle,
          name: agent.owner.name,
          role: agent.owner.role,
        },
        apiKeys: agent.apiKeys.map(serializeApiKey),
      })),
      ...page,
      liveAt: page.liveAt.toISOString(),
      nextAdminExpiry: page.nextAdminExpiry?.toISOString() ?? null,
    };
  },
});

export const IDENTITY_TOOLS = [WHOAMI, PEOPLE_SEARCH];

export const FEED_AND_KEY_TOOLS = [CHANGES_SINCE, ADMIN_AGENTS_LIST];
