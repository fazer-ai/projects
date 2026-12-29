import { type Context, DefaultContext, rateLimit } from "elysia-rate-limit";
import {
  hasBearer,
  verifiedApiKeyForLimiter,
} from "@/api/features/core/api-keys/api-keys.request";
import { resolveClientIp } from "@/api/lib/clientIp";
import { translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { createPrivateClientWatch } from "@/api/lib/privateClientWatch";
import { verifiedSessionUserIdForLimiter } from "@/api/lib/session-request";
import { isDynamicPath } from "@/api/lib/static-cache";
import config from "@/config";

const STATIC_EXTENSIONS =
  /\.(js|css|html|png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|eot|json)$/i;

const isStaticRequest = (request: Request): boolean => {
  const url = new URL(request.url);
  const path = url.pathname;

  // NOTE: `/api/v1/people/ana.js` is a person, not an asset (fazer-ai/projects#989).
  if (isDynamicPath(path)) return false;
  if (STATIC_EXTENSIONS.test(path)) return true;
  if (path.startsWith("/assets/")) return true;
  if (path.startsWith("/css/")) return true;
  if (path.startsWith("/js/")) return true;
  if (path.startsWith("/locales/")) return true;

  return false;
};

const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute

// NOTE: Every /api error is `{ error: string }` (documented in the OpenAPI spec, see
// src/api/lib/openapi.ts). The limiter answers from its own hooks, so `onError` in src/app.ts never
// sees a 429 and cannot normalize it; handing the plugin that body is what keeps the throttled path
// on the same shape as every other failure.
//
// NOTE: a plain object, not a `Response`, although the plugin types this option as
// `string | Response | Error`. For anything that is not a Response or an Error it sets
// `set.status = 429` and writes the `RateLimit-*` headers onto `set.headers`, and Elysia serializes
// the object as JSON with that status. With a Response it returned a clone and left `set.status`
// alone, so a 429 answered from the plugin's `onError` (a spent bucket and a body that fails the
// schema or is not JSON) reached the access line with the 422 or 400 Elysia had already set
// (fazer-ai/projects#145, verifier on #146). One object serves every 429: Elysia serializes it per
// response and nothing mutates it.
//
// NOTE: `translate()` resolves at construction time, so this message is in the server's default
// locale rather than the caller's. That is pre-existing and applies to the string form too: the
// limiter replies before the locale middleware has run for that request.
const rateLimitedResponse = () =>
  ({
    error: translate(
      "errors.rateLimitExceeded",
      "Rate limit exceeded. Please try again later.",
    ),
  }) as unknown as string;

// NOTE: The plugin's default generator keys on `server.requestIP()`, which is the SOCKET PEER. Behind
// a reverse proxy — the template's own documented deployment — that is the proxy for every request,
// so all clients share one bucket: measured, three requests with distinct X-Forwarded-For values hit
// a max=2 limiter and the third was rejected having never been seen before. On the 10/min credential
// budget that is a site-wide login outage, not a limit. All three limiters use this so the keying
// cannot differ between them.
// NOTE: fazer-ai/projects#1188 (fullstack-master#802). Only production watches, since a dev server on
// localhost is all loopback by design. Every limiter that keys by IP calls the generator, so a request
// is sampled once, and health checks made straight at the app are left out (isDirectHealthCheck), or on
// a quiet app they alone would be the majority.
const privateClientWatch =
  config.env === "production"
    ? createPrivateClientWatch({
        warn: ({ window, internal, examples }) =>
          logger.warn(
            { window, internal, examples },
            `${internal} of the last ${window} requests resolved to an internal client address. A layer in front of the app is probably hiding the real client IP, so the rate limiters group clients by proxy. See docs/self-hosting.md, "The client's real IP".`,
          ),
      })
    : undefined;

// NOTE: Exported for the test that drives the generator with a watch of its own.
export const createClientKey = (watch?: { record(address: string): void }) => {
  const sampled = new WeakSet<Request>();
  return (request: Request, server: { requestIP?: unknown } | null) => {
    const key = resolveClientIp({
      request,
      peer: (
        server as {
          requestIP?: (r: Request) => { address?: string } | null;
        } | null
      )?.requestIP?.(request)?.address,
      trustProxy: config.trustProxy,
      trusted: config.trustedProxies,
      legacyHops: config.legacyProxyHops,
    });
    if (watch && !sampled.has(request) && !isDirectHealthCheck(request)) {
      sampled.add(request);
      watch.record(key);
    }
    return key;
  };
};

// NOTE: #1299 (fullstack-master#952). Exported so `recordSpentIpWindow` in `src/app.ts` looks a
// window up by the very key the limiters counted it under.
export const limiterKey = createClientKey(privateClientWatch);

// NOTE: `elysia-rate-limit` counts in `onBeforeHandle`, which a request rejected BEFORE the handler
// never reaches, so the plugin also counts from its own `onError` for the codes that land there:
// 404, a body that is not JSON (PARSE), and a body that fails the route schema (request-side
// VALIDATION). That branch only runs if nothing answered the error first, which is why `src/app.ts`
// registers its own `onError` AFTER these limiters. See the comment there.

// Everything the six limiters must agree on, in one place. Spelling the options out per instance is
// what let `countFailedRequest` drift: it was set on the strict limiter only, and the global one
// silently kept the opposite default.
//
// `countFailedRequest: true` is NOT the plugin default. The default REFUNDS any request that reaches
// `onError` without being one of the codes the plugin charges there, so a route that rejects by
// THROWING is never rate limited at all (measured on 4.6.2: 5 of 5 throwing requests served under
// max=2). Today `/auth/google` rejects with `set.status = 401` and a `return`, which never reaches
// `onError` and so counts either way, but that is a property of how the handler happens to be
// written: refactoring it to `throw` would otherwise delete the protection with no failing test. A
// request that failed still cost the server the work of failing.
const sharedLimiterOptions = {
  duration: RATE_LIMIT_WINDOW_MS,
  scoping: "scoped",
  generator: limiterKey,
  countFailedRequest: true,
} as const;

// NOTE: the readiness probe is polled from inside the container (the platform runs
// `wget http://127.0.0.1:3000/api/health/ready` there every few seconds), so it arrives from loopback
// with no X-Forwarded-For, and the key the generator resolved for it is the loopback address. Only
// that request skips the global budget: a 429 there would read as "not ready" and stall a deploy or
// pull a healthy container out of rotation. The same path from anywhere else, proxied traffic
// included (its key is the client's address), is counted like any other request, since it costs a
// database query.
const READINESS_PATH = "/api/health/ready";

export const isLocalReadinessProbe = (
  request: Request,
  key: string | undefined,
): boolean => {
  if (request.method !== "GET" || !key) return false;
  const { pathname } = new URL(request.url);
  const canonical =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  if (canonical !== READINESS_PATH) return false;
  const address = key.toLowerCase().startsWith("::ffff:") ? key.slice(7) : key;
  return address === "::1" || address.startsWith("127.");
};

const HEALTH_PATHS = new Set(["/api/health", READINESS_PATH]);

// NOTE: fazer-ai/projects#1188 (fullstack-master#802). A health check made straight at the app (the
// image's own from loopback, a kubelet probe from the node's address) carries no X-Forwarded-For; one
// made through the proxy does, and counts as traffic. A monitor may probe with HEAD instead of GET
// (#1196, from fullstack-master#916). Only the private-majority watch uses this: the limiters charge
// every request as before.
export const isDirectHealthCheck = (request: Request): boolean => {
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.has("x-forwarded-for")
  ) {
    return false;
  }
  const { pathname } = new URL(request.url);
  const canonical =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return HEALTH_PATHS.has(canonical);
};

// NOTE: A request authenticated by a VALID API key leaves this bucket and is counted by
// `apiKeyRateLimitMiddleware` instead (per key, not per IP), and one carrying a VERIFIED session
// cookie is counted by `sessionRateLimitMiddleware` (per person, fazer-ai/projects#300). Validity is what matters: an unknown
// or malformed token stays here, or a client could buy a fresh budget per request by sending
// garbage in the header. The verification is memoized per request (see api-keys.request.ts), so
// the handler's own principal resolution does not pay for it twice. The limiters use the
// never-rejecting variant, because the plugin also calls these callbacks from its `onError` hook,
// where a rejection would escape Elysia; see the note on `verifiedApiKeyForLimiter`.
// NOTE: `max` and `store` are parameters for the same reason as the strict limiter's: a test can
// mount its own instance with its own counter instead of spending the app's.
export const rateLimitMiddleware = (
  max = config.rateLimit.perMin,
  store: Context = new DefaultContext(),
) =>
  rateLimit({
    ...sharedLimiterOptions,
    max,
    context: store,
    errorResponse: rateLimitedResponse(),
    // NOTE: two parameters, so the plugin builds the key before asking: the readiness exemption is
    // decided on the key (the client's resolved address), never on a header the client sent.
    skip: async (request, key) =>
      isStaticRequest(request) ||
      isLocalReadinessProbe(request, key) ||
      (await verifiedSessionUserIdForLimiter(request)) !== null ||
      (await verifiedApiKeyForLimiter(request)) !== null,
  });

// The per-person budget (fazer-ai/projects#300): one bucket per signed-in person, keyed by the user
// id in a session cookie that VERIFIED (signature and expiry, see session-request.ts), so the people
// behind one office NAT or carrier IP no longer share the global per-IP budget. A forged, expired or
// malformed cookie verifies as nothing and the request stays on the per-IP budget, so a bogus cookie
// buys no budget of its own. Static requests stay on the static limiter. The verification is a
// signature check with no I/O, so unlike the API key there is no pre-verification limiter in front
// of it. Why the budget is what it is: docs/realtime.md, "The per-person budget".
// NOTE: ONE-parameter `skip`, as on the per-key limiter: the plugin then asks it before calling
// `generator`, so the key is only built for requests that carry a session.
// NOTE: #1299 (fullstack-master#952). Exported, like `limiterKey`, so `src/app.ts` looks the
// per-person window up by the key this limiter counted it under.
export const sessionLimiterKey = async (request: Request) =>
  `user:${(await verifiedSessionUserIdForLimiter(request)) ?? ""}`;

export const sessionRateLimitMiddleware = (
  max = config.rateLimit.userPerMin,
  store: Context = new DefaultContext(),
) =>
  rateLimit({
    ...sharedLimiterOptions,
    max,
    context: store,
    errorResponse: rateLimitedResponse(),
    generator: sessionLimiterKey,
    skip: async (request) =>
      isStaticRequest(request) ||
      (await verifiedSessionUserIdForLimiter(request)) === null,
  });

// The ceiling on how much DATABASE work an unauthenticated caller can ask for, keyed by IP and
// counting every request that carries a Bearer header, verified or not.
//
// It has to exist, and it has to be registered FIRST, because of how the two budgets above are
// decided: the global limiter skips a request whose key is valid and the per-key limiter claims it,
// and both questions are answered by hashing the token and asking the database whose key it is. The
// plugin evaluates `skip` before it consults its counter, so that lookup ran even for a caller
// already over its budget: measured with an IP budget of 2, eight requests to /api/health answered
// six 429s and still ran eight key lookups, one per request, with a token nothing in the database
// matched. Registered ahead of the others, this one answers 429 from its own hook and Elysia stops
// the chain there, so the lookup never happens.
//
// `skip` reads only the header (no await, no I/O), so a request with no Bearer at all costs nothing
// here and stays entirely on the per-IP budget it had before.
// NOTE: ONE parameter, for the same reason as the per-key limiter: with two, the plugin would
// generate the key for every request before asking whether to skip it.
export const bearerVerifyRateLimitMiddleware = (
  max = config.rateLimit.apiKeyVerifyPerMin,
  store: Context = new DefaultContext(),
) =>
  rateLimit({
    ...sharedLimiterOptions,
    max,
    context: store,
    errorResponse: rateLimitedResponse(),
    skip: (request) => !hasBearer(request),
  });

// The per-key budget: one bucket per API key, keyed by the key's id, only for requests whose token
// verified. It is a fourth limiter rather than a different `generator` on the global one because
// the two budgets differ (API_KEY_RATE_LIMIT_PER_MIN vs RATE_LIMIT_PER_MIN) and the plugin has one
// `max` per instance. Same 429 body and the same `RateLimit-*` headers as the other three.
// NOTE: `skip` takes ONE parameter on purpose: the plugin then evaluates it before calling
// `generator`, so the key lookup (and the awaited verification) only happens for requests that
// carry a valid token. With two parameters it would generate the key for every request first.
// NOTE: #1299 (fullstack-master#952). Exported for the same reason as `sessionLimiterKey`.
export const apiKeyLimiterKey = async (request: Request) =>
  `key:${(await verifiedApiKeyForLimiter(request))?.key.id.toString() ?? ""}`;

export const apiKeyRateLimitMiddleware = (
  max = config.rateLimit.apiKeyPerMin,
  store: Context = new DefaultContext(),
) =>
  rateLimit({
    ...sharedLimiterOptions,
    max,
    context: store,
    errorResponse: rateLimitedResponse(),
    generator: apiKeyLimiterKey,
    skip: async (request) => (await verifiedApiKeyForLimiter(request)) === null,
  });

// The endpoints where a wrong guess is the whole attack: the password login, the password signup
// (whose second step takes a mailed code), the three steps of the reset by code (fazer-ai/projects#632,
// as bunfire has them), the second step and the passkey sign-in (fazer-ai/projects#633) and the
// Google routes below. Everything else under /auth is out on purpose. /auth/me in particular is polled by the frontend on every page
// load, so putting it in this bucket would lock the app out of itself.
// NOTE: /auth/google was deliberately out while its only input was a Google ID token, which is
// verified against Google's JWKS and cannot be guessed. It is in because it also accepts the
// one-time `setupToken` for the first-run bootstrap, which is a secret a client can guess at. The
// cost is that everyday Google logins share the strict budget: raise STRICT_RATE_LIMIT_PER_MIN
// where legitimate users sit behind one egress IP.
// NOTE: matched at the mount point, which is the root app, so the paths carry the /api prefix.
// NOTE: `/api/mcp/oauth/register` (fazer-ai/projects#190) is anonymous and every call writes a row.
// Self-registration is how MCP clients connect, so it cannot be closed, but one source should not
// fill the clients table at the global budget. A real client registers once per install.
// NOTE: `/api/auth/google/code` (fazer-ai/projects#239) takes the same `setupToken`.
const CREDENTIAL_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/signup/start",
  "/api/auth/signup",
  "/api/auth/password/forgot",
  "/api/auth/password/verify",
  "/api/auth/password/reset",
  "/api/auth/google",
  "/api/auth/google/code",
  // NOTE: fazer-ai/projects#1021. The password bootstrap takes the same one-time `setupToken`.
  "/api/auth/setup",
  // NOTE: fazer-ai/projects#1032. The sign-in by code (EMAIL_CODE_LOGIN_ENABLED) mails and spends a code.
  "/api/auth/code",
  "/api/auth/code/verify",
  // NOTE: fazer-ai/projects#633. The passkey assertion is not guessable, but the verify is a sign-in
  // like the others and writes the spent challenge. Its options are out on purpose: /login asks for
  // them on every view (the autofill request), they take no secret and store nothing.
  "/api/auth/passkeys/login",
  // NOTE: takes the current password as proof before a passkey is added, as guessable as a login.
  "/api/auth/passkeys/register/options",
  // NOTE: the second step of a login takes a 6-digit guess. The real limit is per account
  // (two-factor.service.ts); this is the speed bump in front. The Settings routes take the current
  // password, and disable/regenerate a code, both as guessable as a login.
  "/api/auth/login/2fa",
  "/api/auth/2fa/enroll",
  "/api/auth/2fa/enroll/confirm",
  "/api/auth/2fa/disable",
  "/api/auth/2fa/recovery-codes",
  // NOTE: fazer-ai/projects#1216. They take the current password and a code as proof of who asks.
  "/api/v1/organization/deletion",
  "/api/v1/me/deletion",
  "/api/v1/me/account-deletion",
  "/api/mcp/oauth/register",
]);

// NOTE: Elysia answers `/api/auth/google` and `/api/auth/google/` with the SAME handler, so an exact
// lookup on the raw pathname is a one-character bypass of this whole middleware (measured before the
// fix: the slashed spelling reached the handler carrying the global 300/min budget). Nothing else in
// the alias space reaches the route — `//`, a doubled slash anywhere, a different case and a
// percent-encoded letter all 404, and `./` / `../` are already collapsed by the URL parser before
// this sees them — so one trailing slash is the whole normalization. The invariant is pinned by a
// test that walks the spellings and requires every one that ROUTES to carry the strict budget, which
// is what would catch Elysia accepting a new alias later.
export const isCredentialRequest = (request: Request): boolean => {
  // NOTE: POST-only, because these paths only EXIST as POST. Any other method 404s, and a 404 spends
  // the budget just the same (measured: it is not refunded, with or without `countFailedRequest`),
  // so without this a crawler or a broken link doing GET /api/auth/google burns the sign-in budget for
  // every user sharing that egress IP. The bucket is keyed by IP, so the cost lands on the neighbours
  // rather than on whoever sent the GETs.
  if (request.method !== "POST") return false;
  const { pathname } = new URL(request.url);
  const canonical =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return CREDENTIAL_PATHS.has(canonical);
};

// A SECOND, tighter bucket on the credential endpoints, on top of the global one rather than instead
// of it. That is deliberate: the two limiters are separate plugin instances and elysia-rate-limit
// deduplicates them if their (max, duration, scoping) match, so a complementary pair (global skips
// what strict covers) would leave the credential endpoints with NO limit at all the moment the two
// budgets collide. Layering means the worst case is the global budget, which is what they get today.
// config.ts rejects the colliding config outright; this shape is what makes that a degradation
// rather than a hole.
// NOTE: `store` defaults to a FRESH counter per call so a test can mount its own instance without
// spending the app's budget. Every request in a test process resolves to the same rate-limit key, so
// a shared module-level store would make one test file spend another's.
export const strictRateLimitMiddleware = (
  max = config.rateLimit.strictPerMin,
  store: Context = new DefaultContext(),
) =>
  rateLimit({
    ...sharedLimiterOptions,
    max,
    context: store,
    errorResponse: rateLimitedResponse(),
    skip: (request) => !isCredentialRequest(request),
  });

export const staticRateLimitMiddleware = () =>
  rateLimit({
    ...sharedLimiterOptions,
    max: config.rateLimit.staticPerMin,
    errorResponse: rateLimitedResponse(),
    skip: (request) => !isStaticRequest(request),
  });
