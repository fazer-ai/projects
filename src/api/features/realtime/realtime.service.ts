import { reportError } from "@/api/lib/error-reporting";
import { currentLiveOrigin } from "@/api/lib/live-origin";
import logger from "@/api/lib/logger";
import { realtimeConfig, WS_CLOSE } from "@/api/lib/realtime";

// NOTE: In-process state. Single-instance servers (the template default)
// are fine. If this template ever scales horizontally (multiple Bun
// processes behind a load balancer), bridge `userConnections` through a
// distributed store (e.g. Redis with TTL keys) so every node sees the
// same global count and enforces the per-user cap consistently. Topic
// fan-out itself is delegated to Bun's native WebSocket adapter
// (ws.subscribe / server.publish), which is also single-process; the
// distributed answer is mirroring topics over Redis pub/sub so a
// publish on one node reaches subscribers on the others.
//
// NOTE: All per-socket state is keyed by `ws.id` (string), NOT the `ws`
// wrapper object. Elysia 1.4.x wraps the underlying Bun socket in a fresh
// JS proxy for every lifecycle hook (open/message/close), so the wrapper's
// identity differs across hooks even though it represents the same
// connection (upstream issue elysiajs/elysia#1716, still open). `ws.id`
// is provided by the Bun adapter and is stable across hooks.
//
// NOTE: fazer-ai/projects#1254 (docs/hot-reload.md). The maps live on globalThis: under `bun --hot` the
// server and its sockets survive a reload, so the new evaluation of this module keeps counting them
// against the per-person cap and can still close them.
type SocketState = {
  userConnections: Map<string, number>;
  userSockets: Map<string, Map<string, UserSocket>>;
};
const socketGlobal = globalThis as { __realtimeSockets?: SocketState };
socketGlobal.__realtimeSockets ??= {
  userConnections: new Map(),
  userSockets: new Map(),
};
const socketState = socketGlobal.__realtimeSockets;
const { userConnections } = socketState;

// NOTE: every topic is an organization's (fazer-ai/projects#646, docs/organizations.md section 10), so
// nothing written in one organization reaches a socket opened in another. The server subscribes each
// socket to its own in `open`; a client never asks for one.
export const TOPICS = {
  // NOTE: Every authenticated socket is subscribed by the server on open to its organization's. The
  // event carries ids
  // and a verb, never a task's content: a client that cares re-reads the task through the API,
  // which is where visibility is enforced. Only events about a task in a public project go here;
  // one in a private or personal project goes to the per-user topics of the people who can see it,
  // as `projects.changed` does (fazer-ai/projects#141).
  tasks: (orgId: bigint) => `org:${orgId}:tasks`,
  // NOTE: `projects.changed` about a public project, which every active user can see, so every
  // authenticated socket joins it on open. An event about a private project never goes here: it
  // goes to the per-user topic of each person who can see it (fazer-ai/projects#59).
  projects: (orgId: bigint) => `org:${orgId}:projects`,
  user: (orgId: bigint, id: bigint | string) => `org:${orgId}:user:${id}`,
} as const;

export type TaskChangeAction =
  | "created"
  | "updated"
  | "completed"
  | "reopened"
  | "moved"
  | "reordered"
  | "deleted"
  // NOTE: fazer-ai/projects#387. Back from the trash, and removed from it for good.
  | "restored"
  | "purged"
  | "rolled"
  // NOTE: a file added to the task, removed or restored. Nothing but the task's files, its activity
  // and its `attachmentsCount` changes, so a client rereads only those, never every list
  // (fazer-ai/projects#288).
  | "attachments"
  // NOTE: a link made or removed between this task and another; each end gets its own event. A link
  // nests subtasks and draws the Gantt's arrows, so a client rereads every view for it
  // (fazer-ai/projects#317).
  | "links"
  // NOTE: a comment on the task written, edited or deleted. Nothing but the task's comments, its
  // activity and its `commentsCount` changes, so a client rereads only those (fazer-ai/projects#313).
  | "comments"
  // NOTE: fazer-ai/projects#736. Someone started or stopped following the task by hand: only the list of
  // who follows it and its activity change, so a client rereads what a comment makes it reread.
  | "subscribers"
  // NOTE: fazer-ai/projects#407. A project's own comment thread changed: published as
  // `projects.changed` with the action `comments`, never as `tasks.changed` (`taskId` is unused).
  | "project_comments";

export interface TasksChanged {
  type: "tasks.changed";
  taskId: string;
  projectId: string;
  action: TaskChangeAction;
  // NOTE: the `X-Live-Origin` of the request that made the change, when it sent one (the app's own
  // tabs do, see `live-origin.ts`); absent for MCP, the CLI and anything else.
  origin?: string;
}

// NOTE: Sent to one person (their `user:<id>` topic) when their Inbox changed: a notification arrived,
// or one was read or archived on another tab. The client rereads the count and the list through the
// API. When the change is new web notifications, `created` names their ids, so a tab in the
// background knows exactly what to raise an OS notification for (fazer-ai/projects#186).
export interface NotificationsChanged {
  type: "notifications.changed";
  created?: string[];
}

export type ProjectChangeAction =
  | "created"
  | "updated"
  | "moved"
  | "merged"
  | "archived"
  | "unarchived"
  | "deleted"
  // NOTE: a comment or a reaction in the project's own thread (fazer-ai/projects#407): a client
  // rereads that thread alone, not the tree.
  | "comments";

export interface ProjectsChanged {
  type: "projects.changed";
  projectId: string;
  action: ProjectChangeAction;
  // NOTE: as on `tasks.changed`.
  origin?: string;
}

// NOTE: who may hear about a project: everyone in its organization for a public one; for a private
// one, the people who can see it, by id: its owner, its members and (unless it is a personal project)
// the organization's owners and admins when the write runs. A change that altered who can see it is
// announced to the people who could see it before as well as after. `orgId` is the project's
// organization, whose topics carry the event (fazer-ai/projects#646).
// `number` is the project's number in its organization, its id on the wire (S4b), read with the
// audience from the project's row.
export type ProjectAudience = (
  | { orgId: bigint; everyone: true }
  | { orgId: bigint; everyone: false; userIds: readonly bigint[] }
) & { number?: bigint };

// NOTE: S4b. What an event names a task or a project by: its number. Organization 1 numbers every
// row by its id, so an audience or a change built without one (a test's) reads the same there;
// anywhere else a missing number names nothing rather than the internal id.
function wireNumber(
  orgId: bigint,
  number: bigint | undefined,
  id: bigint,
): string {
  if (number !== undefined) return number.toString();
  return orgId === 1n ? id.toString() : "";
}

// NOTE: the global list of statuses was replaced (fazer-ai/projects#297, Codex r3 on #312): a status
// added, renamed, recolored, reordered, recategorized or removed. Everybody reads that list, so it
// goes on the tasks topic every socket joins. A client rereads every view, not just its read of the
// statuses: a task carries its status, and a status moved to CANCELED takes its tasks out of the
// open views.
export interface StatusesChanged {
  type: "statuses.changed";
  // NOTE: as on `tasks.changed`.
  origin?: string;
}

// NOTE: fazer-ai/projects#677. An export of this person's changed state (docs/portability.md 3.4): the
// page rereads its list. It names the export and nothing in it.
export interface ExportsChanged {
  type: "exports.changed";
  exportId: string;
}

// NOTE: fazer-ai/projects#1033. Sent to one person when the agent sessions of theirs linked to a
// task changed (one linked, one that only read it wrote, one removed): an open task panel rereads
// its list. Only the task's number: who may see the sessions is the API's to say.
export interface AgentSessionsChanged {
  type: "agent-sessions.changed";
  taskId: string;
}

export type ServerEvent =
  | AgentSessionsChanged
  | TasksChanged
  | NotificationsChanged
  | ExportsChanged
  | ProjectsChanged
  | StatusesChanged;

type Publisher = (topic: string, data: string) => unknown;
let publisher: Publisher = () => {};

// NOTE: Wires the service to the Bun server's `publish(topic, data)`.
// Called once at boot from `src/index.ts` after `app.listen()`. Tests
// inject a mock here to assert published topics and payloads. Before
// this is called the service is a no-op publisher: publishes happen
// but go nowhere, which is the safe default for ad-hoc imports.
export function setPublisher(p: Publisher): void {
  publisher = p;
}

function publish(topic: string, event: ServerEvent): void {
  // NOTE: Bun's `server.publish` swallows the case of zero subscribers
  // and silently no-ops when the topic has no listeners, exactly the
  // behavior we want. The try/catch is defense-in-depth for future
  // runtime changes; the dead-subscriber pruning lives in Bun itself.
  try {
    publisher(topic, JSON.stringify(event));
  } catch (error) {
    // NOTE: Non-throwing contract preserved (callers in WS lifecycle
    // hooks must not see exceptions from a publish), but we surface the
    // failure so dropped realtime events are diagnosable in production.
    // Bad subscribers themselves are dropped by Bun's close handler;
    // this catch covers serializer failures and publisher misconfig.
    logger.warn({ error, topic }, "realtime publish failed");
    reportError(error, { route: "realtime publish" });
  }
}

// NOTE: Pushes an event to every open connection of the given user
// across all their tabs/devices. Uses the per-user topic, so the cost
// is O(N) in that user's connection count (1 in the common case), not
// O(connected users). Useful for notifications, balance updates,
// per-user resource-change events, etc.
export function sendToUser(
  orgId: bigint,
  userId: bigint,
  event: ServerEvent,
): void {
  publish(TOPICS.user(orgId, userId), event);
}

function publishTo(
  audience: ProjectAudience,
  topic: string,
  event: ServerEvent,
  skip: ReadonlySet<bigint> = new Set(),
): void {
  if (audience.everyone) {
    publish(topic, event);
    return;
  }
  for (const userId of new Set(audience.userIds)) {
    if (!skip.has(userId)) publish(TOPICS.user(audience.orgId, userId), event);
  }
}

// NOTE: Called by the tasks module AFTER the write committed, never inside its transaction: an
// event about a write that then rolled back would send every client to re-read a task that did not
// change, or one that does not exist. Routed by who can see the task's project, read inside the
// write's transaction (fazer-ai/projects#141). A move is also announced to the readers of the
// project the task left, naming that project, so nobody learns the id of a project they cannot
// see. For a private project left, whoever hears it on the target's audience is not told again;
// a public one's event goes on the tasks topic, which cannot leave anyone out, so the target's
// readers hear that one too, and it names only a project everyone can see.
export function publishTaskChange(change: {
  taskId: bigint;
  taskNumber?: bigint;
  projectId: bigint;
  action: TaskChangeAction;
  audience: ProjectAudience;
  from?: { projectId: bigint; audience: ProjectAudience };
  inboxOf?: readonly bigint[];
}): void {
  for (const userId of new Set(change.inboxOf ?? []))
    sendToUser(change.audience.orgId, userId, {
      type: "notifications.changed",
    });
  if (change.action === "project_comments") {
    publishProjectChange({
      projectId: change.projectId,
      action: "comments",
      audience: change.audience,
    });
    return;
  }
  const origin = currentLiveOrigin();
  const eventFor = (
    projectId: bigint,
    audience: ProjectAudience,
  ): TasksChanged => ({
    type: "tasks.changed",
    taskId: wireNumber(audience.orgId, change.taskNumber, change.taskId),
    projectId: wireNumber(audience.orgId, audience.number, projectId),
    action: change.action,
    ...(origin !== null ? { origin } : {}),
  });
  publishTo(
    change.audience,
    TOPICS.tasks(change.audience.orgId),
    eventFor(change.projectId, change.audience),
  );
  const { from } = change;
  if (!from || change.audience.everyone) return;
  publishTo(
    from.audience,
    TOPICS.tasks(from.audience.orgId),
    eventFor(from.projectId, from.audience),
    new Set(change.audience.userIds),
  );
}

// NOTE: Called AFTER the commit, like `publishTaskChange`, and routed the same way: the event never
// reaches a socket whose user cannot see the project, so a private project's id and the moment it
// changed go to the people who can see it, never broadcast (fazer-ai/projects#59).
export function publishProjectChange(change: {
  projectId: bigint;
  action: ProjectChangeAction;
  audience: ProjectAudience;
}): void {
  const origin = currentLiveOrigin();
  const event: ProjectsChanged = {
    type: "projects.changed",
    projectId: wireNumber(
      change.audience.orgId,
      change.audience.number,
      change.projectId,
    ),
    action: change.action,
    ...(origin !== null ? { origin } : {}),
  };
  publishTo(change.audience, TOPICS.projects(change.audience.orgId), event);
}

// NOTE: Called AFTER the commit, like `publishTaskChange`, and never for a replay or a refusal. The
// statuses and workflows are the organization's, so only its sockets reread them.
export function publishStatusesChange(orgId: bigint): void {
  const origin = currentLiveOrigin();
  publish(TOPICS.tasks(orgId), {
    type: "statuses.changed",
    ...(origin !== null ? { origin } : {}),
  });
}

// NOTE: Tries to register a new connection for the user, respecting
// the per-user cap, which counts their sockets in every organization.
// Returns `false` when the user is already at the cap; the caller
// should refuse the connection.
export function tryAttachUser(id: bigint): boolean {
  const key = id.toString();
  const count = userConnections.get(key) ?? 0;
  if (count >= realtimeConfig.maxConnectionsPerUser) return false;
  userConnections.set(key, count + 1);
  return true;
}

// NOTE: Releases one of the user's connections. No-op for unknown ids.
export function detachUser(id: bigint): void {
  const key = id.toString();
  const count = userConnections.get(key) ?? 0;
  if (count <= 1) userConnections.delete(key);
  else userConnections.set(key, count - 1);
}

// NOTE: fazer-ai/projects#632. A socket is authenticated once, at the upgrade, and then trusted, so
// a password reset (which revokes every session issued before it) has to close the sockets those
// sessions opened as well. Each open socket registers how to close itself under its person, keyed by
// `ws.id` (never the wrapper, see the NOTE at the top of realtime.controller.ts). Per process: a
// replica closes the sockets it holds, which is every socket while the app runs as one instance.
type UserSocket = {
  close: (code: number, reason: string) => void;
  // NOTE: fazer-ai/projects#649. The organization it listens in, so a removal closes only those.
  orgId: bigint | null;
  // NOTE: fazer-ai/projects#1053. The session's `pwd` claim, which the sweep compares with the account's
  // password now (`sweepRevokedSessionSockets` in the controller), so a write another replica made closes
  // it too. `undefined` for a token with no claim.
  pwd?: string;
  // NOTE: fazer-ai/projects#1548. The session that opened it, so a sign-out closes that session's sockets
  // and leaves the person's other devices alone.
  sessionId?: string;
};

// NOTE: on globalThis (`SocketState` above), so a reset served after a reload still closes a socket
// registered before it.
const { userSockets } = socketState;

export function registerUserSocket(
  userId: bigint,
  socketId: string,
  close: (code: number, reason: string) => void,
  orgId: bigint | null = null,
  pwd?: string,
  sessionId?: string,
): void {
  const key = userId.toString();
  const sockets = userSockets.get(key) ?? new Map();
  sockets.set(socketId, {
    close,
    orgId,
    pwd,
    sessionId,
  });
  userSockets.set(key, sockets);
}

export function unregisterUserSocket(userId: bigint, socketId: string): void {
  const key = userId.toString();
  const sockets = userSockets.get(key);
  if (!sockets) return;
  sockets.delete(socketId);
  if (sockets.size === 0) userSockets.delete(key);
}

// NOTE: fazer-ai/projects#887. Every socket this process holds in an organization the instance operator
// just suspended, closed with the suspension code. Returns how many it closed.
export function closeOrganizationSockets(orgId: bigint): number {
  const closers = [...userSockets.values()].flatMap((sockets) =>
    [...sockets.values()].filter((socket) => socket.orgId === orgId),
  );
  for (const { close } of closers)
    close(WS_CLOSE.ORGANIZATION_SUSPENDED, "organization suspended");
  return closers.length;
}

// NOTE: fazer-ai/projects#887. The organizations this process holds a socket in, for the sweep that
// closes the ones suspended by another replica (`sweepSuspendedSockets` in the controller).
export function socketOrganizationIds(): bigint[] {
  const ids = new Set<bigint>();
  for (const sockets of userSockets.values())
    for (const { orgId } of sockets.values())
      if (orgId !== null) ids.add(orgId);
  return [...ids];
}

// NOTE: fazer-ai/projects#1053. The people this process holds a socket for, for the sweep that closes the
// ones whose session no longer holds.
export function socketUserIds(): bigint[] {
  return [...userSockets.keys()].map((key) => BigInt(key));
}

// NOTE: fazer-ai/projects#1548. The sessions this process holds a socket for, for the same sweep.
export function socketSessionIds(): string[] {
  const ids = new Set<string>();
  for (const sockets of userSockets.values())
    for (const { sessionId } of sockets.values())
      if (sessionId) ids.add(sessionId);
  return [...ids];
}

// NOTE: fazer-ai/projects#1685. The sockets open now, taken by the sweep before it reads the accounts: one
// that opens during the read was checked against a newer row than the one the sweep gets.
export function openUserSockets(): ReadonlySet<object> {
  const open = new Set<object>();
  for (const sockets of userSockets.values())
    for (const socket of sockets.values()) open.add(socket);
  return open;
}

// NOTE: fazer-ai/projects#1053. Closes, with SESSION_EXPIRED, the person's sockets whose session (its
// `pwd` claim, its id) `revoked` says no longer holds. Returns how many it closed.
export function closeUserSocketsWhere(
  userId: bigint,
  revoked: (socket: Pick<UserSocket, "pwd" | "sessionId">) => boolean,
  among?: ReadonlySet<object>,
): number {
  const sockets = userSockets.get(userId.toString());
  if (!sockets) return 0;
  const closers = [...sockets.values()].filter(
    (socket) => (among?.has(socket) ?? true) && revoked(socket),
  );
  for (const { close } of closers)
    close(WS_CLOSE.SESSION_EXPIRED, "session revoked");
  return closers.length;
}

// NOTE: closes every socket this process holds for the person, with SESSION_EXPIRED, which the
// client reads as "sign in again". Returns how many it closed.
export function closeUserSockets(userId: bigint): number {
  const sockets = userSockets.get(userId.toString());
  if (!sockets) return 0;
  const closers = [...sockets.values()];
  for (const { close } of closers)
    close(WS_CLOSE.SESSION_EXPIRED, "session revoked");
  return closers.length;
}

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 10). A person removed from an
// organization stops hearing it: their sockets there close with the organization-lost code, which
// keeps the session and the other organizations' offline copies; the other sockets stay.
export function closeUserSocketsIn(orgId: bigint, userId: bigint): number {
  const sockets = userSockets.get(userId.toString());
  if (!sockets) return 0;
  const closers = [...sockets.values()].filter((s) => s.orgId === orgId);
  for (const { close } of closers)
    close(WS_CLOSE.ORGANIZATION_LOST, "removed from this organization");
  return closers.length;
}
