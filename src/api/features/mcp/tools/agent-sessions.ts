import { Type } from "@sinclair/typebox";
import {
  AGENT_SESSIONS_DEFAULT_LIMIT,
  AGENT_SESSIONS_MAX_LIMIT,
  AgentSessionNotFoundError,
  AgentSessionRuleError,
  agentSessionContext,
  agentSessionNews,
  agentSessionsOfTask,
  announceSessions,
  bareToolName,
  type LinkableTool,
  linkAgentSession,
  removeAgentSession,
  touchAgentSession,
  visibleTaskIds,
} from "@/api/features/agent-sessions/agent-sessions.service";
import {
  MAX_PAGINATION_OFFSET,
  visibilityUserIdOf,
} from "@/api/features/core/principals/principals.service";
import {
  IdArg,
  requireTaskToolId,
  requireToolId,
} from "@/api/features/mcp/tools/args";
import {
  defineTool,
  MCP_TOOL_MAX_LIST,
  type McpTool,
  McpToolError,
  writeClient,
} from "@/api/features/mcp/tools/define";
import { TaskIdArg } from "@/api/features/mcp/tools/tasks";
import {
  actorOf,
  authorizeTasks,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import { idsOfNumbers, NO_SUCH_ID } from "@/api/lib/entity-numbers";
import { translate } from "@/api/lib/i18n";
import { background } from "@/api/lib/shutdown";
import config from "@/config";
import { AGENT_SETUP_CLIENTS } from "@/shared/agent-plugin";
import {
  AGENT_SESSION_CLIENT_MAX,
  AGENT_SESSION_CWD_MAX,
  AGENT_SESSION_ID_MAX,
  AGENT_SESSION_URL_MAX,
} from "@/shared/agent-sessions";
import { agentSetupFor } from "@/shared/agent-setup";
import { parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md). The first two tools are for the hooks the
// clients' plugins install (#1034), never for a model: `PostToolUse` on this server's tools calls
// `agent_session_touch`, and `SessionStart` after a compaction calls `agent_session_context`. Both
// answer what a hook reads and never refuse what a hook could not fill. The others are for agents.

export const AGENT_SESSION_TOOL_NAMES = new Set([
  "agent_session_touch",
  "agent_session_context",
  "agent_session_news",
  "agent_session_link",
  "task_agent_sessions",
  "agent_session_remove",
]);

const taskNotFound = () => new TaskNotFoundError("task");

// NOTE: how a tool of the registry names a task, read from its published arguments. The registry is
// imported when the first touch runs, not with this file: `mcp.tools.ts` imports this file to list
// these tools, and reading it here at load time would meet it half built.
let linkable: Map<string, LinkableTool> | null = null;

export function linkableToolsOf(
  tools: readonly McpTool[],
): Map<string, LinkableTool> {
  const map = new Map<string, LinkableTool>();
  for (const tool of tools) {
    if (AGENT_SESSION_TOOL_NAMES.has(tool.name)) continue;
    const properties = tool.input.properties ?? {};
    const shape: LinkableTool = {
      mode: tool.mode,
      // NOTE: a scope that depends on the arguments is read as the mode's: the reported arguments
      // are the hook's, never validated here.
      scope: typeof tool.scope === "string" ? tool.scope : tool.mode,
      taskId: "taskId" in properties,
      taskIds: "taskIds" in properties,
      createdTask: tool.name === "task_create",
    };
    if (shape.taskId || shape.taskIds || shape.createdTask) {
      map.set(tool.name, shape);
    }
  }
  return map;
}

async function lookupTool(name: string): Promise<LinkableTool | null> {
  if (!linkable) {
    const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");
    linkable = linkableToolsOf(MCP_TOOLS);
  }
  return linkable.get(name) ?? null;
}

const AGENT_SESSION_TOUCH = defineTool({
  name: "agent_session_touch",
  description:
    "For the hooks of an agent client, not for a model. PostToolUse: links the client's session to the task the tool call just named (from its arguments, or from task_create's answer), seen only by your person. UserPromptSubmit: title (session_title) is the name the person gave the session (/rename), shown on every task the session touched. Arguments are the hook's own fields: client (claude-code, codex), session (session_id), cwd, tool (tool_name), input (tool_input), response (tool_response), title and transcript (transcript_path, whose folder names the directory a Claude Code session was opened in, which is the one stored), as JSON text or objects. A tool that names no task links none, but on the tasks the session already touched its title still renames the session, and its transcript still corrects the directory where none was confirmed yet (a confirmed one never changes). Without a valid client and session it records nothing. Answers {}.",
  // NOTE: registered as a read on purpose. Its write is a bookkeeping upsert that is the same done
  // once or twice (INSERT ... ON CONFLICT), so the idempotency ledger would only double the cost of
  // a call made after every tool call of a hooked session. No scope: it runs after a call the key
  // was already allowed to make, a read-only key's sessions and a write-only key's are just as worth
  // finding, and it answers nothing but `{}` (Codex r1 on #1037).
  mode: "read",
  writesAsRead: true,
  acceptsUnknownArguments: true,
  scope: () => null,
  // NOTE: every argument is whatever the hook filled in, so none is typed or bounded here (the MCP
  // body has its own bound): a malformed one, too long or of the wrong type, records nothing instead
  // of failing the hook (`invalid_arguments` would show up as a failed hook in the terminal).
  input: Type.Object({
    client: Type.Optional(Type.Unknown()),
    session: Type.Optional(Type.Unknown()),
    cwd: Type.Optional(Type.Unknown()),
    tool: Type.Optional(Type.Unknown()),
    input: Type.Optional(Type.Unknown()),
    response: Type.Optional(Type.Unknown()),
    title: Type.Optional(Type.Unknown()),
    transcript: Type.Optional(Type.Unknown()),
  }),
  handler: async (args, { principal }) => {
    const tool =
      typeof args.tool === "string" && args.tool.length <= 200
        ? await lookupTool(bareToolName(args.tool.trim()))
        : null;
    // NOTE: a call with no tool still carries the session's title (the UserPromptSubmit hook,
    // fazer-ai/projects#1042); the service links tasks only when the tool is one it knows.
    await touchAgentSession(
      principal,
      {
        client: args.client as string | undefined,
        session: args.session as string | undefined,
        cwd: args.cwd as string | undefined,
        tool: tool ? (args.tool as string) : undefined,
        input: args.input,
        response: args.response,
        title: args.title,
        transcript: args.transcript,
      },
      () => tool,
      MCP_TOOL_MAX_LIST,
    );
    return {};
  },
});

const AGENT_SESSION_NEWS = defineTool({
  name: "agent_session_news",
  description:
    "For the hooks of an agent client, not for a model: what other people changed, since this session last read them, on the tasks it touched, their direct neighbors by link and the parents above them, as the hook output both Claude Code and Codex read into the model's context ({ hookSpecificOutput: { hookEventName, additionalContext } }), or {} when nothing changed. Each change is told once. Arguments: client (claude-code, codex), session (session_id), event (UserPromptSubmit or PostToolUse, the hook's own event), and on PostToolUse tool, input and response, whose tasks the session just read and are left out.",
  mode: "read",
  writesAsRead: true,
  acceptsUnknownArguments: true,
  // NOTE: as `agent_session_context`'s: a write-only key's plugin installs this hook too, and it
  // answers {} rather than a failed hook.
  scope: () => null,
  input: Type.Object({
    client: Type.Optional(Type.Unknown()),
    session: Type.Optional(Type.Unknown()),
    event: Type.Optional(Type.Unknown()),
    tool: Type.Optional(Type.Unknown()),
    input: Type.Optional(Type.Unknown()),
    response: Type.Optional(Type.Unknown()),
  }),
  handler: async (args, { principal }) => {
    if (!principal.scopes.includes("read")) return {};
    const tool =
      typeof args.tool === "string" && args.tool.length <= 200
        ? await lookupTool(bareToolName(args.tool.trim()))
        : null;
    return agentSessionNews(
      principal,
      {
        session: args.session,
        client: args.client,
        event: args.event,
        tool: tool ? args.tool : undefined,
        input: args.input,
        response: args.response,
      },
      () => tool,
      MCP_TOOL_MAX_LIST,
    );
  },
});

const AGENT_SESSION_CONTEXT = defineTool({
  name: "agent_session_context",
  description:
    "For the SessionStart hook of an agent client after a compaction, not for a model: the numbers of the tasks this session worked on, newest first, as the hook output both Claude Code and Codex read into the model's context ({ hookSpecificOutput: { hookEventName, additionalContext } }), or {} when there are none. Arguments: session (session_id) and client (claude-code, codex), the name the touch hook sends; without a client it answers {}, since two clients may share a session id.",
  mode: "read",
  // NOTE: no fixed scope: a write-only key's plugin installs this hook too, and a `forbidden` would
  // show up as a failed hook after every compaction. The handler answers `{}` to a key without
  // `read`, before reading anything (Codex r7 on #1037).
  scope: () => null,
  // NOTE: as the touch's, whatever the hook filled in.
  input: Type.Object({
    session: Type.Optional(Type.Unknown()),
    client: Type.Optional(Type.Unknown()),
    source: Type.Optional(Type.Unknown()),
  }),
  handler: async (args, { principal }) =>
    principal.scopes.includes("read")
      ? agentSessionContext(principal, args.session, args.client)
      : {},
});

function sessionRuleError(error: unknown): never {
  if (error instanceof AgentSessionRuleError) {
    const messages = {
      agent_session_client: translate(
        "errors.agentSessionClient",
        "client is lowercase letters, digits, dots, dashes or underscores, up to 64 (claude-code, codex)",
      ),
      agent_session_id: translate(
        "errors.agentSessionId",
        "session is the client's session id: letters and digits first, then letters, digits, dots, dashes, colons or underscores, up to 200",
      ),
      agent_session_url: translate(
        "errors.agentSessionUrl",
        "url is an http(s) address of up to 2048 characters",
      ),
    } as const;
    throw new McpToolError("unprocessable", messages[error.code]);
  }
  throw error;
}

const AGENT_SESSION_LINK = defineTool({
  name: "agent_session_link",
  description:
    "Link your current session to tasks you worked on, for a client with no hooks (with the plugin installed this happens by itself). client names your client (claude-code, codex, or another lowercase name), session is its session id, cwd the directory it runs in, url its address when it has one (a cloud session). Your person then finds the session on each task and can reopen it. Returns { linked: [taskId] }.",
  mode: "write",
  // NOTE: no scope, as the hooks' agent_session_touch: it records the key's own session on tasks
  // its person can see, the same record a hook makes after any call, so a read-only agent in a
  // client with no hooks is not handed write just to be found on its tasks (fazer-ai/projects#1059).
  scope: () => null,
  input: Type.Object({
    client: Type.String({ maxLength: AGENT_SESSION_CLIENT_MAX }),
    session: Type.String({ maxLength: AGENT_SESSION_ID_MAX }),
    cwd: Type.Optional(Type.String({ maxLength: AGENT_SESSION_CWD_MAX })),
    url: Type.Optional(Type.String({ maxLength: AGENT_SESSION_URL_MAX })),
    taskIds: Type.Array(TaskIdArg, {
      minItems: 1,
      maxItems: MCP_TOOL_MAX_LIST,
    }),
  }),
  prepare: async (args, { principal }) => {
    // NOTE: any scope links, none does not: an admin-only key whose owner lost the role keeps no
    // scope, and the hook's touch links nothing for it either (Codex r8 on #1060).
    if (principal.scopes.length === 0) {
      throw new McpToolError(
        "forbidden",
        translate(
          "errors.mcpNoScope",
          "This API key holds no scope it can use, so it cannot link a session",
        ),
      );
    }
    // NOTE: every number parsed first and resolved in one read, as the touch does (Codex r7 on
    // #1037); one that is no task of the organization is the same not found as any task tool's.
    const numbers = [
      ...new Set(
        args.taskIds.map((raw) => {
          const parsed = parseId(String(raw).replace(/^#/, ""));
          if (parsed === null) throw taskNotFound();
          return parsed;
        }),
      ),
    ];
    const ids = await idsOfNumbers("task", principal.orgId, numbers);
    if (ids.includes(NO_SUCH_ID)) throw taskNotFound();
    await authorizeTasks(actorOf(principal).viewer, ids);
    // NOTE: authorizeTasks reads the project's privacy, not the trash: a task there is the same
    // not found it is on every task route, and never gets a link (Codex r1 on #1037).
    const visible = new Set(await visibleTaskIds(principal, ids));
    if (ids.some((id) => !visible.has(id))) throw taskNotFound();
    return ids;
  },
  handler: async (args, context) => {
    try {
      const changed = await linkAgentSession(
        context.principal,
        args,
        context.prepared,
        writeClient(context),
      );
      const { orgId } = context.principal;
      const owner = visibilityUserIdOf(context.principal);
      context.afterCommit.push(() => {
        background(announceSessions(orgId, owner, changed));
      });
    } catch (error) {
      sessionRuleError(error);
    }
    return { linked: args.taskIds.map((raw) => String(raw).replace(/^#/, "")) };
  },
});

const TASK_AGENT_SESSIONS = defineTool({
  name: "task_agent_sessions",
  description:
    "The agent sessions of your person that touched a task, the most recently seen first, a page at a time: { data: [{ id, taskId, client, sessionId, cwd, url, wrote, firstSeenAt, lastSeenAt, agent: { id, handle, name } }], total, limit, offset, anyRecorded }. Only your person's (an empty list when there are none); anyRecorded says whether your person has a session on any task. wrote is false for a session that only read the task. limit defaults to 20, at most 100. Same answer as GET /api/v1/tasks/:id/agent-sessions.",
  mode: "read",
  scope: "read",
  input: Type.Object({
    taskId: TaskIdArg,
    limit: Type.Optional(
      Type.Integer({ minimum: 1, maximum: AGENT_SESSIONS_MAX_LIMIT }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: MAX_PAGINATION_OFFSET }),
    ),
  }),
  handler: async (args, { principal }) => {
    const page = await agentSessionsOfTask(
      principal,
      await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
      {
        limit: args.limit ?? AGENT_SESSIONS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      },
    );
    if (!page) throw taskNotFound();
    return page;
  },
});

const AGENT_SESSION_REMOVE = defineTool({
  name: "agent_session_remove",
  description:
    "Remove one of your person's agent session links (the id from task_agent_sessions). The session itself is untouched, and its next call on the task links it again. Returns { deleted: { id } }. Same as DELETE /api/v1/agent-sessions/:id.",
  mode: "write",
  scope: "write",
  input: Type.Object({ id: IdArg("The link's id, from task_agent_sessions.") }),
  handler: async (args, context) => {
    try {
      const id = requireToolId(args.id, () => new AgentSessionNotFoundError());
      const removed = await removeAgentSession(
        context.principal,
        id,
        writeClient(context),
      );
      const { orgId } = context.principal;
      const owner = visibilityUserIdOf(context.principal);
      context.afterCommit.push(() => {
        background(announceSessions(orgId, owner, [removed.taskId]));
      });
      return { deleted: { id: removed.id } };
    } catch (error) {
      if (error instanceof AgentSessionNotFoundError) {
        throw new McpToolError(
          "not_found",
          translate("errors.agentSessionNotFound", "Agent session not found"),
        );
      }
      throw error;
    }
  },
});

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The entry point for every client: the steps
// that make this instance record the person's sessions, the same Settings → Agents shows. Reads
// nothing of the person's; any credential may ask, whatever its scopes.
const AGENT_SETUP = defineTool({
  name: "agent_setup",
  description:
    "How to make this instance record your agent sessions on the tasks you work on, for one client: claude-code and codex install this instance's plugin (the MCP server, the session hooks and a usage skill, served from the instance itself over git), or, when this call is made with an API key, get the hooks to add to the connection they have; other-hooks gets the hooks to add to a client with hooks but no plugins, no-hooks the instruction to call agent_session_link. Returns { client, plugin: { slug, gitUrl } | null, steps: [{ text, command?, windowsCommand? }], check, keyPath?: { text, steps, check } }: relay the steps to your person in order, with each command exactly as given (windowsCommand in Windows PowerShell), and run the check at the end. keyPath, when present, connects a client by an API key, with its own check: its text says when to use it.",
  mode: "read",
  // NOTE: no scope: the steps are public, and a write-only credential records its sessions as well
  // as a read-only one does, so neither is refused the instructions (Codex r1 on #1058).
  scope: () => null,
  input: Type.Object({
    client: literalUnion(AGENT_SETUP_CLIENTS),
  }),
  handler: async (args, { principal }) =>
    agentSetupFor(args.client, {
      origin: config.publicUrl,
      slug: config.agentPlugin.slug,
      clientRegistration: config.mcp.dcrEnabled,
      scopes: principal.scopes,
      signedIn: principal.oauthClientId != null,
    }),
});

export const AGENT_SESSION_TOOLS = [
  AGENT_SESSION_TOUCH,
  AGENT_SESSION_CONTEXT,
  AGENT_SESSION_NEWS,
  AGENT_SESSION_LINK,
  TASK_AGENT_SESSIONS,
  AGENT_SESSION_REMOVE,
  AGENT_SETUP,
];
