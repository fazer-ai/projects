import { currentLiveOrigin } from "@/api/lib/live-origin";
import logger from "@/api/lib/logger";
import { realtimeConfig, WS_CLOSE } from "@/api/lib/realtime";
import { reloadSlot } from "@/api/lib/reload-slot";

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
// NOTE: fazer-ai/projects#1254 (docs/hot-reload.md). The maps and the presence ticker live on
// globalThis: under `bun --hot` the server and its sockets survive a reload, so the new evaluation of
// this module keeps counting the people they belong to and can still close them, and a socket opened
// before the reload that closes after it (through the old evaluation's close hook) stops the ticker
// that is running, not a released one.
type PresenceState = {
  userConnections: Map<string, number>;
  orgPresence: Map<string, Map<string, number>>;
  userSockets: Map<string, Map<string, UserSocket>>;
  tick: ReturnType<typeof setInterval> | null;
  // NOTE: the current evaluation's start, so a socket that opens through an older evaluation's hook
  // starts the ticker through the evaluation that owns the slot now.
  startTicker: () => void;
};
const presenceState = globalThis as { __realtimePresence?: PresenceState };
presenceState.__realtimePresence ??= {
  userConnections: new Map(),
  orgPresence: new Map(),
  userSockets: new Map(),
  tick: null,
  startTicker: () => {},
};
const presence = presenceState.__realtimePresence;
const { userConnections } = presence;
// NOTE: who is online in each organization, for its presence tick (fazer-ai/projects#646): a
// person's sockets counted under the organization each was opened in, so a tab in organization A
// never learns how many people B has online. The per-person cap above stays across organizations.
const { orgPresence } = presence;

// NOTE: Topic naming convention. Every connection in the demo subscribes
// to its organization's chat topic (where the chat and presence ticks fan out) and to its
// own user(id) channel (where sendToUser delivers to all of that user's
// tabs/devices without a global broadcast). For app-specific features,
// define new topics here and have the relevant controller
// `ws.subscribe()` them in `open`. Rooms typically follow chat:<roomId>
// or doc:<docId>; resource-scoped event streams follow entity:<id>:events.
// NOTE: every topic a socket of an organization joins is that organization's (fazer-ai/projects#646,
// docs/organizations.md section 10): `org:<id>:tasks`, `org:<id>:projects`, `org:<id>:chat` and the
// per-person `org:<id>:user:<userId>`, so nothing written in one organization reaches a socket opened
// in another. ADMIN_BROADCASTS is the instance operator's, which is no organization's.
export const TOPICS = {
  chat: (orgId: bigint) => `org:${orgId}:chat`,
  // NOTE: ADMIN_BROADCASTS is an auth-gated topic: subscribing is NOT
  // automatic in `open`; the client must send `join-admin` and the
  // controller validates `user.role === "ADMIN"` before calling
  // `ws.subscribe(...)`. Publishing into this topic is also recheck-gated
  // in the controller, because "the user joined once" is not the same as
  // "the user has permission right now". This is the canonical pattern
  // for any role-gated or membership-gated topic (rooms, per-doc
  // permissions, organizational scopes).
  ADMIN_BROADCASTS: "admin:broadcasts",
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

export interface PresenceTick {
  type: "tick";
  at: number;
  // NOTE: Distinct users online, not total open sockets. One user with
  // three tabs counts as one. Broadcasts only fire on the transitions
  // that actually move this number (0→1 attach, 1→0 detach), so opening
  // a second tab as the same user is silent for peers, and closing a
  // non-last tab is silent too.
  userCount: number;
}

export interface ChatMessage {
  type: "message";
  at: number;
  from: { userId: string; displayName: string };
  payload: string;
}

export interface PrivatePing {
  type: "private-ping";
  at: number;
}

export interface AdminBroadcast {
  type: "admin-broadcast";
  at: number;
  from: { userId: string; displayName: string };
  payload: string;
}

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
  | PresenceTick
  | ChatMessage
  | PrivatePing
  | AdminBroadcast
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
  }
}

export function broadcastChatMessage(
  orgId: bigint,
  message: ChatMessage,
): void {
  publish(TOPICS.chat(orgId), message);
}

// NOTE: Publishes to the admin-only topic. Callers MUST have
// re-validated the sender's role at the call site; the service does
// not check permissions, it only routes. Auth gating lives in the
// controller because the auth model is app-specific (role check today,
// membership lookup or ACL query in real apps).
export function broadcastAdminMessage(message: AdminBroadcast): void {
  publish(TOPICS.ADMIN_BROADCASTS, message);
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

function buildTick(orgId: bigint): PresenceTick {
  return {
    type: "tick",
    at: Date.now(),
    userCount: orgPresence.get(orgId.toString())?.size ?? 0,
  };
}

function broadcastPresence(orgId: bigint): void {
  publish(TOPICS.chat(orgId), buildTick(orgId));
}

function broadcastAllPresence(): void {
  for (const orgKey of orgPresence.keys()) broadcastPresence(BigInt(orgKey));
}

// NOTE: One module-level timer publishes the periodic presence tick to
// each organization's chat topic. Bun fans out to every subscribed socket, so the cost is
// O(1) regardless of how many connections are open, instead of the
// per-socket setInterval + duplicate snapshot build the controller used
// to do. The timer is only kept alive while at least one user is
// attached so test suites (and idle servers) do not leak a running
// interval; lifecycle is gated by the 0→1 / 1→0 transitions in
// tryAttachUser / detachUser.
//
// NOTE: fazer-ai/projects#1254, the slot releases the previous evaluation's ticker when `bun --hot`
// evaluates this module again, so a reload replaces the timer (it ticks the old code) instead of
// adding one.
const presenceTickSlot = reloadSlot<ReturnType<typeof setInterval>>(
  "realtime.presence-tick",
  clearInterval,
);
presence.tick = null;

function startPresenceTicker(): void {
  if (presence.tick !== null) return;
  presence.tick = presenceTickSlot.hold(
    setInterval(broadcastAllPresence, realtimeConfig.tickIntervalMs),
  );
}

function stopPresenceTicker(): void {
  if (presence.tick === null) return;
  clearInterval(presence.tick);
  presence.tick = null;
}

// NOTE: an older evaluation's attach goes through this, since its own slot no longer holds anything:
// the timer it made would be released at once and the shared state would keep a dead handle.
presence.startTicker = startPresenceTicker;

// NOTE: the sockets that survived a reload still need their periodic tick.
if (userConnections.size > 0) startPresenceTicker();

// NOTE: Tries to register a new connection for the user, respecting
// the per-user cap. Returns `false` when the user is already at the
// cap; the caller should refuse the connection. Triggers a presence
// broadcast only when the distinct user count actually changes (this
// is the user's first open connection), so the second tab of the same
// user does not appear as a phantom new user on peers. The first
// attach across the whole process also starts the periodic presence
// ticker so peers see liveness without the controller scheduling its
// own timer per socket.
export function tryAttachUser(orgId: bigint, id: bigint): boolean {
  const key = id.toString();
  const count = userConnections.get(key) ?? 0;
  if (count >= realtimeConfig.maxConnectionsPerUser) return false;
  userConnections.set(key, count + 1);
  if (userConnections.size === 1 && count === 0) presence.startTicker();
  const orgKey = orgId.toString();
  const online = orgPresence.get(orgKey) ?? new Map<string, number>();
  const inOrg = online.get(key) ?? 0;
  online.set(key, inOrg + 1);
  orgPresence.set(orgKey, online);
  if (inOrg === 0) broadcastPresence(orgId);
  return true;
}

// NOTE: Releases one of the user's connections. No-op for unknown ids.
// Triggers a presence broadcast only when the user's last connection
// drops (distinct user count goes to N-1), matching the semantics of
// tryAttachUser: closing a non-last tab is invisible to peers. Stops
// the periodic ticker when the process has no remaining users, so an
// idle server keeps no live interval and the test suite does not leak
// timers across files.
export function detachUser(orgId: bigint, id: bigint): void {
  const key = id.toString();
  const orgKey = orgId.toString();
  const online = orgPresence.get(orgKey);
  const inOrg = online?.get(key) ?? 0;
  // NOTE: a socket is released in the organization it was attached in, so a person with no socket
  // there releases nothing, not even from the cap (Codex r1 on #729): otherwise a release in the
  // wrong organization would spend a slot of another, whose presence entry then never leaves.
  if (!online || inOrg === 0) return;
  if (inOrg === 1) {
    online.delete(key);
    if (online.size === 0) orgPresence.delete(orgKey);
    broadcastPresence(orgId);
  } else {
    online.set(key, inOrg - 1);
  }
  const count = userConnections.get(key) ?? 0;
  if (count <= 1) userConnections.delete(key);
  else userConnections.set(key, count - 1);
  if (userConnections.size === 0) stopPresenceTicker();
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
};

// NOTE: on globalThis with the presence maps (`PresenceState` above), so a reset served after a reload
// still closes a socket registered before it.
const { userSockets } = presence;

export function registerUserSocket(
  userId: bigint,
  socketId: string,
  close: (code: number, reason: string) => void,
  orgId: bigint | null = null,
  pwd?: string,
): void {
  const key = userId.toString();
  const sockets = userSockets.get(key) ?? new Map();
  sockets.set(socketId, { close, orgId, pwd });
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

// NOTE: fazer-ai/projects#1053. Closes, with SESSION_EXPIRED, the person's sockets whose `pwd` claim
// `revoked` says no longer holds. Returns how many it closed.
export function closeUserSocketsWhere(
  userId: bigint,
  revoked: (pwd: string | undefined) => boolean,
): number {
  const sockets = userSockets.get(userId.toString());
  if (!sockets) return 0;
  const closers = [...sockets.values()].filter((s) => revoked(s.pwd));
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

// NOTE: Distinct users currently holding at least one open connection.
export function currentUserCount(): number {
  return userConnections.size;
}

// NOTE: Snapshot used by the controller to send the initial tick on
// open. Synchronous so a new client sees the right count immediately
// without waiting up to a full tickIntervalMs for the periodic tick.
export function presenceSnapshot(orgId: bigint): PresenceTick {
  return buildTick(orgId);
}
