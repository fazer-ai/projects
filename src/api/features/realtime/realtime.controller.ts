import { Elysia, t } from "elysia";
import {
  broadcastAdminMessage,
  broadcastChatMessage,
  closeOrganizationSockets,
  closeUserSocketsWhere,
  detachUser,
  presenceSnapshot,
  registerUserSocket,
  sendToUser,
  socketOrganizationIds,
  socketUserIds,
  TOPICS,
  tryAttachUser,
  unregisterUserSocket,
} from "@/api/features/realtime/realtime.service";
import { authPlugin } from "@/api/lib/auth";
import logger from "@/api/lib/logger";
import {
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import {
  isOrganizationSuspended,
  suspendedAmong,
} from "@/api/lib/organization-suspension";
import { originPlugin } from "@/api/lib/origin";
import { sessionPasswordMatches } from "@/api/lib/password-fingerprint";
import prisma from "@/api/lib/prisma";
import { realtimeConfig, WS_CLOSE } from "@/api/lib/realtime";
import { reloadSlot } from "@/api/lib/reload-slot";
import {
  defaultOrganizationFor,
  holdsOrganization,
  organizationOfSlugFor,
} from "@/api/lib/request-organization";
import { background } from "@/api/lib/shutdown";
import { parseId } from "@/shared/ids";
import { normalizeOrganizationSlug } from "@/shared/organization-slugs";

// NOTE: Set of `ws.id` strings (NOT `ws` wrappers) that successfully
// reserved a slot via `tryAttachUser`. See `realtime.service.ts` for why
// the wrapper itself cannot be used as a key (Elysia 1.4.x rewraps `ws`
// per lifecycle hook — upstream issue elysiajs/elysia#1716).
const attached = new Set<string>();

// NOTE: the organization a socket listens in (fazer-ai/projects#646, docs/organizations.md section
// 10): the one its URL names (`?org=<slug>`), organization 1 when it names none, and only for a
// member of it, checked at the upgrade like a request. Null for anyone else, whose socket is closed
// on open: a socket in an organization hears its public tasks and projects, so a person outside it
// must not hold one.
async function socketOrganization(
  userId: bigint,
  slug: string | undefined,
  expectedId: bigint | null,
): Promise<bigint | null | "moved"> {
  // NOTE: fazer-ai/projects#649. Through the request's own reading of a slug.
  const organization = slug
    ? await organizationOfSlugFor(normalizeOrganizationSlug(slug), userId)
    : await defaultOrganizationFor(userId);
  // NOTE: fazer-ai/projects#851. The page's slug names another organization by now (`org_id` is the
  // one the page holds): the socket would hear that organization's events, so it is refused as moved.
  // A slug the person cannot open while still in the held organization is its old address, taken by
  // one they are not in: moved too, not lost, which would drop the held one's offline copy (Codex r2
  // on #864). A person no longer in the held organization has lost it, whoever has the slug now, and
  // the page drops that copy (Codex r9 on #864).
  if (slug && expectedId !== null && organization?.orgId !== expectedId)
    return (await holdsOrganization(userId, expectedId)) ? "moved" : null;
  return organization?.orgId ?? null;
}

function expectedSocketOrganization(value: unknown): bigint | null {
  return typeof value === "string" ? parseId(value) : null;
}

const ClientMessage = t.Object({
  type: t.Union([
    t.Literal("message"),
    t.Literal("ping"),
    t.Literal("ping-self"),
    t.Literal("join-admin"),
    t.Literal("admin-broadcast"),
  ]),
  payload: t.Optional(t.String({ maxLength: 1024 })),
});

// NOTE: We deliberately do NOT pass a `response` schema. Elysia 1.4.x
// rejects every return value from `.ws()`'s `message` handler when a
// `response` schema is set, regardless of the schema's shape (verified
// with literal-only, union-of-literal, union-of-object, optional and
// required forms — all fail with `errors: []` and `expected` showing
// only the discriminator). Body validation works correctly, so we keep
// that for input safety and surface clear errors on malformed messages.
// Client-side type safety for incoming server messages comes from the
// `useWebSocket<TIn, TOut>` generics. If upstream fixes response
// validation, the schema can be reintroduced; smoke-test end-to-end
// before trusting it (`bun run dev` + manual round-trip).

// NOTE: WS upgrades are double-gated for CSRF: the auth cookie is
// `SameSite=Lax` (browser-enforced), and the upgrade itself is also
// rejected here when the `Origin` header doesn't match `CORS_ORIGIN`
// in production. Some browsers historically did not honor SameSite for
// WebSocket upgrades, so this server-side check is the load-bearing
// half of the pair.
// NOTE: fazer-ai/projects#887. One socket's messages waiting on the suspension read, by `ws.id`: the
// last one's promise, which the next waits on, and how many wait.
const pendingMessages = new Map<
  string,
  { tail: Promise<void>; size: number }
>();

// NOTE: fazer-ai/projects#887 (Codex r2 on #895). The suspension closes the sockets of the process that
// served it, and a socket on another replica that only listens never sends a message to be checked: so
// each process reads, every `suspensionSweepMs` while it holds a socket, which of the organizations its
// sockets listen in were suspended, and closes those with 4423. One read for all of them.
export async function sweepSuspendedSockets(): Promise<number> {
  let closed = 0;
  for (const orgId of await suspendedAmong(socketOrganizationIds()))
    closed += closeOrganizationSockets(orgId);
  return closed;
}

// NOTE: fazer-ai/projects#1053 (Codex r3 on #1077). A socket is authenticated at the upgrade, and a write
// that revokes its session closes it only in the process that made it (`closeUserSockets`): a mailbox's proof
// or a reset served by another replica reaches only that replica's sockets. So the same sweep reads the
// people this process holds a socket for and closes the sockets whose session no longer holds: an account
// gone, deactivated or no longer verified, or a password other than the one the session was signed under.
// One read for all of them.
export async function sweepRevokedSessionSockets(): Promise<number> {
  const ids = socketUserIds();
  if (ids.length === 0) return 0;
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      passwordHash: true,
      deactivatedAt: true,
      emailVerifiedAt: true,
    },
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  let closed = 0;
  for (const id of ids) {
    const user = byId.get(id);
    closed += closeUserSocketsWhere(
      id,
      (pwd) =>
        !user ||
        user.deactivatedAt !== null ||
        user.emailVerifiedAt === null ||
        !sessionPasswordMatches(pwd, user.passwordHash),
    );
  }
  return closed;
}

// NOTE: fazer-ai/projects#1254 (docs/hot-reload.md). The sweep's handle, its in-flight guard and the
// current evaluation's start live on globalThis, and the timer in a reload slot: under `bun --hot` the
// sockets survive a reload, so the new evaluation sweeps them with its own client, the previous
// evaluation's sweep stops instead of querying through a released pool forever, and a socket that
// opens through an older evaluation's hook starts the sweep through the current one.
type SweepState = {
  timer: ReturnType<typeof setInterval> | null;
  // NOTE: Codex r19 on #895. One sweep in flight per process: a tick while the last read is pending
  // is skipped, so a stalled pool does not pile reads up.
  inFlight: boolean;
  ensure: () => void;
};
const sweepGlobal = globalThis as { __realtimeSweep?: SweepState };
sweepGlobal.__realtimeSweep ??= {
  timer: null,
  inFlight: false,
  ensure: () => {},
};
const sweep = sweepGlobal.__realtimeSweep;
const sweepSlot = reloadSlot<ReturnType<typeof setInterval>>(
  "realtime.suspension-sweep",
  clearInterval,
);
sweep.timer = null;

function startSuspensionSweep(): void {
  if (sweep.timer !== null) return;
  const timer = setInterval(() => {
    if (socketOrganizationIds().length === 0) {
      stopSuspensionSweep();
      return;
    }
    if (sweep.inFlight) return;
    sweep.inFlight = true;
    background(
      // NOTE: Codex r4 on #1077. Both reads settle before the guard is released, so a failing one never
      // lets the next tick start while the other is still out.
      Promise.allSettled([
        sweepSuspendedSockets(),
        sweepRevokedSessionSockets(),
      ]).then((results) => {
        for (const result of results)
          if (result.status === "rejected")
            logger.warn({ error: result.reason }, "realtime sweep failed");
        sweep.inFlight = false;
      }),
    );
  }, realtimeConfig.suspensionSweepMs);
  timer.unref?.();
  sweep.timer = sweepSlot.hold(timer);
}

// NOTE: what the open hook calls, through the evaluation that owns the slot now.
export function ensureSuspensionSweep(): void {
  sweep.ensure();
}

function stopSuspensionSweep(): void {
  if (sweep.timer !== null) clearInterval(sweep.timer);
  sweep.timer = null;
}

// NOTE: for a test that runs the sweep by hand: the periodic one stops and starts again with the next
// socket that opens.
export const stopSuspensionSweepForTests = stopSuspensionSweep;

sweep.ensure = startSuspensionSweep;

// NOTE: the sockets that survived a reload still need their sweep.
if (socketOrganizationIds().length > 0) startSuspensionSweep();

export const realtimeController = new Elysia({
  prefix: "/realtime",
  tags: ["System"],
})
  .use(authPlugin)
  .use(originPlugin)
  // NOTE: HTTP → WS bridge demo. Calling `sendToUser` from outside a WS
  // handler is the same code path as calling it from one: the publisher
  // hits `server.publish(topic, data)` either way. This is the pattern
  // for background jobs ("your export finished"), webhooks ("Stripe
  // payment landed"), cron tasks ("daily digest is ready"), or admin
  // moderation actions ("your post was removed"): the trigger has no WS
  // connection of its own, it just calls the service helper and the
  // user's open tabs receive the event. The endpoint here pings the
  // caller; real apps would target arbitrary users by id (and would
  // gate WHO can target WHOM at the route level).
  .post(
    "/notify-me",
    async ({ getAuthUser, resolvePrincipal }) => {
      const user = await getAuthUser();
      if (!user) return { ok: false as const };
      // NOTE: fazer-ai/projects#887. An ordinary HTTP request, so its organization is the one every
      // HTTP request names (`X-Organization`, `resolvePrincipal`), not the socket's `?org=`, and a
      // suspended one is the shared 403 with its header (Codex r1 and r5 on #895).
      const principal = await resolvePrincipal();
      if (principal?.via !== "WEB") return { ok: false as const };
      const orgId = principal.orgId;
      const at = Date.now();
      sendToUser(orgId, user.id, { type: "private-ping", at });
      return { ok: true as const, at };
    },
    {
      requireAuth: true,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.realtime.pushATestEventToThe.summary",
            "Push a test event to the caller's own sockets",
          ),
          docText(
            "openapi.realtime.pushATestEventToThe.description",
            "Sends a test WebSocket event to every tab the caller has open.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.realtime.whetherTheEventWasPublished",
              "Whether the event was published.",
            ),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  // NOTE: the socket's own resolution (its `?org=`, the organization and its suspension) runs only for
  // `/echo`, registered after it, so `/notify-me` pays only for its own check (Codex r25 on #895).
  .resolve(async ({ getAuthSession, query }) => {
    const session = await getAuthSession();
    const user = session?.user ?? null;
    const slug = typeof query?.org === "string" ? query.org : undefined;
    const expectedId = expectedSocketOrganization(query?.org_id);
    // NOTE: fazer-ai/projects#851. A page of this release names the organization it holds beside the
    // slug, `org_id=` with no id before it knows; one from before the pin names none, and its slug may
    // name another organization by now with nothing to tell it (Codex r3 on #864).
    const outdated = slug !== undefined && typeof query?.org_id !== "string";
    const resolved =
      user && !outdated
        ? await socketOrganization(user.id, slug, expectedId)
        : null;
    const orgId = resolved === "moved" ? null : resolved;
    // NOTE: fazer-ai/projects#887. A member's socket in an organization the instance operator
    // suspended is closed on open with the suspension code, like every other door into it.
    const suspended = orgId !== null && (await isOrganizationSuspended(orgId));
    return {
      user,
      slug,
      expectedId,
      outdated,
      moved: resolved === "moved",
      suspended,
      orgId,
      pwd: session?.pwd ?? null,
    };
  })
  .ws("/echo", {
    requireAuth: true,
    requireAllowedOrigin: true,
    idleTimeout: realtimeConfig.idleTimeoutSec,
    maxPayloadLength: realtimeConfig.maxPayloadBytes,
    body: ClientMessage,
    open(ws) {
      const { user, orgId, slug, expectedId, moved, outdated, suspended } =
        ws.data;
      if (!user) {
        ws.close(WS_CLOSE.UNAUTHORIZED, "unauthorized");
        return;
      }
      // NOTE: a policy close, which a page from before the pin takes as final instead of retrying.
      if (outdated) {
        ws.close(WS_CLOSE.POLICY_VIOLATION, "reload the page");
        return;
      }
      if (moved) {
        ws.close(
          WS_CLOSE.ORGANIZATION_MOVED,
          "this address names another organization",
        );
        return;
      }
      if (orgId === null) {
        ws.close(
          WS_CLOSE.ORGANIZATION_LOST,
          "not a member of this organization",
        );
        return;
      }
      if (suspended) {
        ws.close(WS_CLOSE.ORGANIZATION_SUSPENDED, "organization suspended");
        return;
      }
      if (!tryAttachUser(orgId, user.id)) {
        ws.close(WS_CLOSE.POLICY_VIOLATION, "too many connections");
        return;
      }
      const id = String(ws.id);
      attached.add(id);
      // NOTE: so a password reset can close it (fazer-ai/projects#632). `ws.raw` is Bun's own
      // socket, the same object in every hook.
      const raw = ws.raw;
      registerUserSocket(
        user.id,
        id,
        (code, reason) => raw.close(code, reason),
        orgId,
        ws.data.pwd ?? undefined,
      );
      ensureSuspensionSweep();
      // NOTE: the session was read at the upgrade, which may have been before a reset that then
      // swept the sockets before this one was registered (Codex r3 on #642). Read once more now that
      // it is registered: a reset either commits before this read, and the read refuses it, or
      // sweeps after the registration, and closes it. A read that fails proves nothing either way,
      // so the socket is closed with a code the client retries, and the next upgrade reads the
      // session again (Codex r9 on #642).
      background(
        ws.data
          .getAuthUser()
          .then(async (current) => {
            if (current?.id !== user.id) {
              raw.close(WS_CLOSE.SESSION_EXPIRED, "session revoked");
              return;
            }
            // NOTE: fazer-ai/projects#649. And the membership, for a removal that swept the
            // organization's sockets between the upgrade and the registration.
            const now = await socketOrganization(user.id, slug, expectedId);
            if (now === "moved")
              raw.close(
                WS_CLOSE.ORGANIZATION_MOVED,
                "this address names another organization",
              );
            else if (now !== orgId)
              raw.close(
                WS_CLOSE.ORGANIZATION_LOST,
                "not a member of this organization",
              );
          })
          .catch(() =>
            raw.close(WS_CLOSE.INTERNAL_ERROR, "session check failed"),
          ),
      );
      // NOTE: Bun's native pub/sub. `ws.subscribe(topic)` registers this
      // socket as a listener; `server.publish(topic, data)` (called by
      // the service) fans out without us iterating subscribers manually.
      // Every topic is the socket's organization's: its chat carries chat
      // messages and presence ticks; the per-user topic delivers events
      // targeted at this user across all their tabs/devices in it; tasks
      // carries `tasks.changed` (ids and a verb only, so a client re-reads
      // through the API, which enforces visibility). projects carries
      // `projects.changed` for public projects; one about a private project
      // comes through the per-user topic of whoever can see it when it is
      // published, admins included, so a demoted admin's open socket stops
      // hearing them.
      // NOTE: the topics of ids and verbs subscribe now, as the socket opens: the client's live reads
      // count on every change after `open` reaching it (docs/realtime.md), and what they carry is read
      // through the API, which refuses a suspended organization (Codex r10 on #895).
      ws.subscribe(TOPICS.user(orgId, user.id));
      ws.subscribe(TOPICS.tasks(orgId));
      ws.subscribe(TOPICS.projects(orgId));
      // NOTE: fazer-ai/projects#887. The suspension is read once more now that the socket is registered
      // (one that swept the organization's sockets between the upgrade and the registration missed it),
      // and only then does the socket join the chat (messages and presence, the organization's content)
      // and hear the presence snapshot (Codex r7 on #895). A read that fails closes it with a code the
      // client retries.
      const admission = isOrganizationSuspended(orgId)
        .then((suspendedNow) => {
          if (!attached.has(id)) return;
          if (suspendedNow) {
            raw.close(
              WS_CLOSE.ORGANIZATION_SUSPENDED,
              "organization suspended",
            );
            return;
          }
          ws.subscribe(TOPICS.chat(orgId));
          // NOTE: the current snapshot right after joining, so the new client renders the right
          // count without waiting up to a full tick for the next one.
          ws.send(presenceSnapshot(orgId));
        })
        .catch(() =>
          raw.close(WS_CLOSE.INTERNAL_ERROR, "suspension check failed"),
        );
      background(admission);
      // NOTE: Codex r28 on #895. The socket's first message waits for this admission, so a chat sent
      // right after the open is handled once the socket is in the chat and hears its own echo.
      pendingMessages.set(id, { tail: admission, size: 0 });
    },
    message(ws, msg) {
      if (msg.type === "ping") {
        return { type: "pong" as const };
      }
      const { user, orgId } = ws.data;
      if (!user || orgId === null) return;
      const act = () => {
        if (msg.type === "ping-self") {
          // Demo of targeted push: deliver to every open connection of
          // THIS user (other tabs/devices), not to peers. The publish
          // path is the same as any cross-cutting server-pushed event
          // (notifications, balance updates, "your job is done", etc).
          sendToUser(orgId, user.id, { type: "private-ping", at: Date.now() });
          return;
        }
        if (msg.type === "join-admin") {
          // Demo of auth-gated subscribe: the client asks to subscribe;
          // the server is the only authority that decides. For role-gated
          // topics check the role; for membership-gated topics (rooms,
          // doc:<id>, org:<id>) query the relation. The reply is a
          // per-socket ws.send (NOT a topic publish): only the asking
          // client cares about the ack.
          if (user.role !== "ADMIN") {
            ws.send({
              type: "join-denied" as const,
              topic: TOPICS.ADMIN_BROADCASTS,
              reason: "forbidden",
            });
            return;
          }
          ws.subscribe(TOPICS.ADMIN_BROADCASTS);
          ws.send({
            type: "joined" as const,
            topic: TOPICS.ADMIN_BROADCASTS,
          });
          return;
        }
        if (msg.type === "admin-broadcast") {
          // Recheck role on every publish: "the user joined once" is not
          // the same as "the user has permission right now". A real app
          // with auth-token refresh or mid-session role changes would
          // diverge between subscribe time and publish time. For the
          // template the role is captured at upgrade and never updates,
          // so the recheck is effectively a no-op, but the pattern is
          // the load-bearing teaching, not the runtime cost.
          if (user.role !== "ADMIN") {
            ws.send({
              type: "publish-denied" as const,
              topic: TOPICS.ADMIN_BROADCASTS,
              reason: "forbidden",
            });
            return;
          }
          const payload = (msg.payload ?? "").trim();
          if (!payload) return;
          broadcastAdminMessage({
            type: "admin-broadcast",
            at: Date.now(),
            from: {
              userId: user.id.toString(),
              displayName: user.name ?? user.email ?? user.handle,
            },
            payload,
          });
          return;
        }
        if (msg.type === "message") {
          const payload = (msg.payload ?? "").trim();
          if (!payload) return;
          // Broadcast to every subscriber of the organization's chat topic (including the
          // sender) so the sender sees their own message land in the same
          // timeline as the peers'. Using server.publish (vs ws.publish)
          // is what includes the sender; ws.publish would exclude them.
          broadcastChatMessage(orgId, {
            type: "message",
            at: Date.now(),
            from: {
              userId: user.id.toString(),
              displayName: user.name ?? user.email ?? user.handle,
            },
            payload,
          });
        }
      };
      // NOTE: fazer-ai/projects#887. Every message that acts reads the suspension first: the
      // suspension closes the sockets of the process that served it, and a socket held by another
      // replica (a rolling deploy included) is closed here, on its next message, instead of chatting
      // on (Codex r1 on #895). One socket's messages are handled in order, each after the read before
      // it, so a chat keeps its order.
      // NOTE: the wait is bounded (Codex r2 on #895): past `maxPendingMessages` waiting, the socket is
      // closed, and a message whose socket closed while it waited (a session revoked, the person
      // removed) does nothing.
      const id = String(ws.id);
      const raw = ws.raw;
      const queue = pendingMessages.get(id) ?? {
        tail: Promise.resolve(),
        size: 0,
      };
      // NOTE: Codex r22 on #895. Past the bound the socket is closed with a code the client retries,
      // so the sender knows its message did not run instead of it vanishing.
      if (queue.size >= realtimeConfig.maxPendingMessages) {
        raw.close(WS_CLOSE.INTERNAL_ERROR, "too many messages waiting");
        return;
      }
      queue.size += 1;
      const next: Promise<void> = queue.tail
        .then(async () => {
          if (!attached.has(id)) return;
          if (await isOrganizationSuspended(orgId)) {
            raw.close(
              WS_CLOSE.ORGANIZATION_SUSPENDED,
              "organization suspended",
            );
            return;
          }
          if (attached.has(id)) act();
        })
        .catch(() => raw.close(WS_CLOSE.INTERNAL_ERROR, "message failed"))
        .finally(() => {
          queue.size -= 1;
          if (queue.size === 0 && pendingMessages.get(id) === queue)
            pendingMessages.delete(id);
        });
      queue.tail = next;
      pendingMessages.set(id, queue);
      background(next);
    },
    close(ws, code) {
      const id = String(ws.id);
      // NOTE: No explicit `ws.unsubscribe(...)` here. Bun automatically
      // cleans up topic subscriptions when the socket closes, so calling
      // unsubscribe is redundant and risks racing the close handler.
      // The periodic presence ticker is shared at the service level and
      // stops itself when the last user detaches, so there is no
      // per-socket timer to cancel either.
      const { user, orgId } = ws.data;
      // NOTE: the admission's entry of a socket that sent nothing (one with messages waiting is removed
      // by the last of them).
      if (pendingMessages.get(id)?.size === 0) pendingMessages.delete(id);
      if (user && orgId !== null && attached.has(id)) {
        detachUser(orgId, user.id);
        unregisterUserSocket(user.id, id);
        attached.delete(id);
      }
      logger.debug(
        { code, userId: user?.id?.toString() },
        "realtime ws closed",
      );
    },
    error({ error }) {
      logger.warn({ error }, "realtime ws error");
    },
  });
