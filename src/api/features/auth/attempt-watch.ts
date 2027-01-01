import { createHash, randomBytes } from "node:crypto";
import { Elysia } from "elysia";
import { accessAddress } from "@/api/features/core/access-records/access-records";
import {
  announceNotifications,
  createNotifications,
} from "@/api/features/notifications/notifications.service";
import { operatorHomes } from "@/api/features/notifications/operators";
import {
  type AttemptKind,
  AttemptWindow,
  BURST_QUIET_MS,
  type Burst,
} from "@/api/lib/attempt-window";
import { clientNetwork } from "@/api/lib/clientIp";
import { instanceTransaction } from "@/api/lib/cross-org";
import { reportError } from "@/api/lib/error-reporting";
import logger, { loggedStatus } from "@/api/lib/logger";
import { background } from "@/api/lib/shutdown";

// NOTE: fazer-ai/projects#1671, the port of the template's burst alert (docs/auth.md, "Bursts of
// attempts"). Writes the address behind every authentication attempt to the log and tells the instance
// operators of a burst. It runs after the answer went out, so it can neither change it nor hold it.

const KIND_OF_ROUTE: Record<string, AttemptKind> = {
  "/auth/signup/start": "signup_code",
  "/auth/signup": "signup",
  "/auth/code": "sign_in_code",
  "/auth/code/verify": "sign_in_code_use",
  "/auth/login": "login",
  "/auth/login/2fa": "login",
  "/auth/google": "login",
  "/auth/google/code": "login",
  "/auth/passkeys/login": "login",
  "/auth/password/forgot": "password_reset_code",
  "/auth/password/verify": "password_reset",
  "/auth/password/reset": "password_reset",
};

const attempts = new AttemptWindow();
export const clearAttempts = () => attempts.clear();

const salt = randomBytes(16);

function accountOf(body: unknown): string | null {
  const email = (body as { email?: unknown } | null)?.email;
  if (typeof email !== "string") return null;
  return createHash("sha256")
    .update(salt)
    .update(email.trim().toLowerCase())
    .digest("base64url");
}

// NOTE: it holds one connection, and a lock is given up on sooner (`instanceTransaction`).
const TELL_TIMEOUT_MS = 60_000;

/** One notice per address and hour, whichever replica counted the burst. */
export async function notifyBurst(source: string, burst: Burst) {
  const created = await instanceTransaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${source}, 1671))`;
      const told = await tx.notification.findFirst({
        where: {
          kind: "auth_burst",
          createdAt: { gt: new Date(burst.until - BURST_QUIET_MS) },
          payload: { path: ["ip"], equals: source },
        },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      });
      if (told) {
        attempts.alreadyTold(source, told.createdAt.getTime());
        return [];
      }
      return createNotifications(
        tx,
        (await operatorHomes(tx)).map(({ userId, orgId, timeZone }) => ({
          userId,
          kind: "auth_burst" as const,
          dedupeBase: `auth_burst:${source}:${burst.until}:${userId}`,
          orgId,
          actorId: null,
          activityId: null,
          entityType: null,
          entityId: null,
          payload: {
            // NOTE: on IPv6 the network, which is what made the attempts and what a firewall has to block.
            ip: source,
            attempts: burst.attempts,
            kinds: burst.kinds,
            since: new Date(burst.since).toISOString(),
            until: new Date(burst.until).toISOString(),
            // NOTE: the push is written on the server, with no browser to tell the hour of.
            timeZone,
          },
        })),
        new Date(),
      );
    },
    { timeout: TELL_TIMEOUT_MS },
  );
  announceNotifications(created);
}

// NOTE: a scan ends in seconds and may never come back, so a notice that could not be written is tried again on
// a clock, after 1, 2, 4... minutes, within the hour the address stays quiet. An object, so that a test waits less.
export const retry = { firstMs: 60_000 };

function tell(ip: string, source: string, burst: Burst, wait: number) {
  background(
    notifyBurst(source, burst).catch((error) => {
      const again = wait < BURST_QUIET_MS;
      logger.error(
        { error, ip, again },
        "Failed to notify a burst of attempts",
      );
      // NOTE: a database briefly away says nothing while there is another try, and the last one tells it.
      reportError(error, { route: "sign-in burst notice", lost: !again });
      if (again)
        setTimeout(() => tell(ip, source, burst, 2 * wait), wait).unref();
    }),
  );
}

function record(
  ip: string,
  kind: AttemptKind,
  refused: boolean,
  account: string | null,
) {
  const source = clientNetwork(ip);
  const burst = attempts.record(source, {
    kind,
    refused,
    account,
    at: Date.now(),
  });
  if (!burst) return;
  logger.warn(
    { ip, attempts: burst.attempts, kinds: burst.kinds },
    "Burst of authentication attempts",
  );
  tell(ip, source, burst, retry.firstMs);
}

const addresses = new WeakMap<Request, string | null>();

interface Answered {
  body?: unknown;
  request: Request;
  response?: unknown;
  route: string;
  set: { status?: number | string };
}

// NOTE: registered bound, so Elysia cannot read that it takes `body`: read, it would make every route of the API
// parse its body, the ones that take the raw request too. The routes watched here all read theirs on their own.
function recordAnswer({ body, request, response, route, set }: Answered) {
  const asked = routeKind(route);
  const ip = addresses.get(request);
  if (!asked || ip === undefined) return;
  const status = Number(loggedStatus(response, set.status) ?? 200);
  // NOTE: with ACCOUNT_VERIFICATION=admin a sign-up is only asked for: it answers the same to anyone, for any
  // address, and lets nobody in.
  const pending = (response as { pending?: unknown } | null)?.pending === true;
  const kind = pending ? "signup_code" : asked;
  const refused = status >= 400 && status < 500;
  logger.info({ kind, status, refused, ip }, "Authentication attempt");
  // NOTE: an error of ours says nothing about who asked: neither a miss nor somebody getting in.
  if (!ip || status >= 500) return;
  // NOTE: nor does a limit reached without naming an account (Google, a passkey, the second step): it is not a
  // guess, and no later success could take it out of the count of an office signing in together.
  const account = accountOf(body);
  if (status === 429 && account === null) return;
  record(ip, kind, refused, account);
}

// NOTE: `accessAddress` answers "unknown" when no address can be read, and those clients are not one source.
function addressOf(request: Request, server: unknown): string | null {
  const { ip } = accessAddress(request, server);
  return ip === "unknown" ? null : ip;
}

// NOTE: the socket's address is gone once the answer went out, so it is read before, in `transform`: a request
// the limiters stop never reaches a later hook, and it is an attempt too.
export const attemptWatch = new Elysia({ name: "attempt-watch" })
  .onTransform({ as: "scoped" }, ({ request, server, route }) => {
    if (routeKind(route)) addresses.set(request, addressOf(request, server));
  })
  .onAfterResponse({ as: "scoped" }, recordAnswer.bind(null));

function routeKind(route: string): AttemptKind | undefined {
  return KIND_OF_ROUTE[route.replace(/^\/api(?=\/)/, "")];
}
