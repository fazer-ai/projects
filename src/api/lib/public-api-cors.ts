import Elysia from "elysia";
import config from "@/config";
import {
  ORGANIZATION_ERROR_HEADER,
  ORGANIZATION_ERROR_ID_HEADER,
} from "@/shared/organization-slugs";

// NOTE: fazer-ai/projects#987 (docs/api.md, "CORS for the browser"). The playground of the API
// reference on docs.fazer.ai calls the API straight from the reader's browser with the reader's own
// key, so the key never passes through a server of ours. That needs CORS, and only where a key is the
// credential: the `/api/v1` surface. The session routes (cookie), sign-in, OAuth and MCP answer no
// CORS at all, and `Access-Control-Allow-Credentials` is never sent, so the browser never attaches
// the session cookie to a call it would let the page read. A request from a listed origin carrying a
// cookie and no key is not signed in either (`isListedCrossOrigin`, read by session-token.ts).
//
// Owned here, not by `@elysiajs/cors`: that plugin writes `Access-Control-Allow-Methods`,
// `-Allow-Headers` and `-Expose-Headers` on every request whatever its origin, and an origin outside
// the list must receive no CORS header at all.

const PUBLIC_API_PATH = /^\/api\/v1(\/|$)/;

// NOTE: the request headers the API reads from a key's caller. `Content-Type` is listed because a
// JSON body is not a simple request. `X-Organization` is not: a key carries its own organization and
// never reads it (request-organization.ts).
export const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Idempotency-Key";

// NOTE: the response headers a script cannot read without being named here (the safelisted ones,
// `Content-Type` and `Cache-Control` among them, need nothing): the rate limiters' and the request
// budget's `RateLimit-*` and `Retry-After`, the replay marker of an idempotent write, the file name
// of an export served by the app, the suspended organization's code and id on a 403, the 401's
// challenge and the text route's sizes. Pagination is in the body (docs/pagination.md), and there is
// no request id header.
export const CORS_EXPOSE_HEADERS = [
  "RateLimit-Limit",
  "RateLimit-Remaining",
  "RateLimit-Reset",
  "Retry-After",
  "Idempotent-Replayed",
  "Content-Disposition",
  ORGANIZATION_ERROR_HEADER,
  ORGANIZATION_ERROR_ID_HEADER,
  "WWW-Authenticate",
  "X-Attachment-Size",
  "X-Attachment-Shown",
  "X-Attachment-Truncated",
].join(", ");

// NOTE: ten minutes. Chromium caps a preflight cache at two hours; a shorter one lets a change to the
// lists above reach readers the same afternoon.
export const CORS_MAX_AGE_SECONDS = "600";

// NOTE: the request's `Origin` when it is in the list, else null. Compared as the browser sends it
// (scheme, host, port), the form the list is normalized to.
export function allowedCorsOrigin(request: Request): string | null {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  return config.apiCorsOrigins.includes(origin) ? origin : null;
}

// NOTE: a request from a listed site. Its cookie signs nobody in, on any route: the docs page
// authenticates with a key, and a session riding along on a same-site request (docs.fazer.ai and
// projects.fazer.ai are one site, so `SameSite=Lax` sends it) must not act for the person. The boot
// refuses a list naming the app's own origins (`refuseOwnOrigins`), so every listed origin is another
// site and the app's own pages keep their session.
export function isListedCrossOrigin(request: Request): boolean {
  return allowedCorsOrigin(request) !== null;
}

// NOTE: which routes answer CORS: the ones a key can call, read from each route's own declaration.
// Every `/api/v1` route documents its credential in `detail.security` (the document's default, cookie
// or Bearer, when it says nothing; `[{ sessionCookie: [] }]` on the routes that manage agents, keys
// and push, which `requireSessionScope` guards; `[]` on the public ones), and
// `integration-tests/openapi-security.test.ts` calls every route with a key and holds the declaration
// to what the route answers. A key route is one whose declaration names the Bearer. Matched by method
// and path template, and a path more than one template could answer is a key route only when all of
// them are, so a doubt answers no CORS.
type RouteRecord = {
  method: string;
  path: string;
  hooks?: { detail?: { security?: unknown } };
};
type KeyRoute = { method: string; pattern: RegExp; byKey: boolean };

const acceptsKey = (security: unknown): boolean =>
  security === undefined ||
  (Array.isArray(security) &&
    security.some(
      (requirement) =>
        typeof requirement === "object" &&
        requirement !== null &&
        "bearerToken" in requirement,
    ));

const templatePattern = (path: string): RegExp =>
  new RegExp(
    `^${path
      .replace(/\/+$/, "")
      .split("/")
      .map((segment) =>
        segment === "*"
          ? ".*"
          : segment.startsWith(":")
            ? "[^/]+"
            : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("/")}/?$`,
  );

// NOTE: the matcher over a route table, pure so a test can hand it a table of its own. A group's
// index route is registered with its trailing slash (`/api/v1/projects/`), and both spellings reach it.
export function keyRouteMatcher(
  routes: readonly RouteRecord[],
): (method: string, pathname: string) => boolean {
  const table: KeyRoute[] = routes
    .filter((route) => PUBLIC_API_PATH.test(route.path))
    .filter((route) => route.method !== "OPTIONS")
    .map((route) => ({
      method: route.method,
      pattern: templatePattern(route.path),
      byKey: acceptsKey(route.hooks?.detail?.security),
    }));
  return (method, pathname) => {
    const wanted =
      method.toUpperCase() === "HEAD" ? "GET" : method.toUpperCase();
    const matches = table.filter(
      (route) =>
        (route.method === wanted || route.method === "ALL") &&
        route.pattern.test(pathname),
    );
    return matches.length > 0 && matches.every((route) => route.byKey);
  };
}

let isKeyRouteOfApp: (method: string, pathname: string) => boolean = () =>
  false;

// NOTE: called once by src/app.ts with every route the app registered.
export function registerPublicApiRoutes(routes: readonly RouteRecord[]): void {
  isKeyRouteOfApp = keyRouteMatcher(routes);
}

export function isKeyRoute(method: string, pathname: string): boolean {
  return isKeyRouteOfApp(method, pathname);
}

// NOTE: the CORS origin for this request, or null: a listed origin calling a key route. For a
// preflight the route is the one the browser asks about (`Access-Control-Request-Method`).
function corsOriginFor(request: Request): string | null {
  const origin = allowedCorsOrigin(request);
  if (origin === null) return null;
  const method =
    request.method === "OPTIONS"
      ? request.headers.get("access-control-request-method")
      : request.method;
  if (!method) return null;
  return isKeyRoute(method, new URL(request.url).pathname) ? origin : null;
}

// NOTE: the headers, set on the way in so an error, a refusal or a 429 still carries the origin. The
// preflight itself is a route (`publicApiPreflight`), so it goes through the limiters and the access
// log like any request; it needs no credential, and none is checked.
export const publicApiCorsMiddleware = new Elysia({
  name: "public-api-cors",
}).onRequest(({ request, set }) => {
  if (!PUBLIC_API_PATH.test(new URL(request.url).pathname)) return;
  // NOTE: on every answer here, whatever the origin: a response a browser may cache (a photo is
  // `private, max-age=300`) must not be reused for a listed origin after it was stored without CORS.
  set.headers.vary = "Origin";
  const origin = corsOriginFor(request);
  // NOTE: an origin outside the list, or a route a key cannot call, gets no CORS header.
  if (origin === null) return;
  set.headers["access-control-allow-origin"] = origin;
  if (request.method !== "OPTIONS")
    set.headers["access-control-expose-headers"] = CORS_EXPOSE_HEADERS;
});

// NOTE: `OPTIONS /api/v1/*`. A listed origin asking about a key route gets the 204 with what it may
// send; anything else gets the same 404 as an unrouted path, with no CORS header.
export function publicApiPreflight({
  request,
  set,
}: {
  request: Request;
  set: { status?: number | string; headers: Record<string, unknown> };
}) {
  if (corsOriginFor(request) === null) {
    set.status = 404;
    return { error: "Not Found" };
  }
  set.status = 204;
  // NOTE: the one method asked about, which `corsOriginFor` just found on a key route. A list would be
  // cached by the browser for the max age, and a method the same path answers only for a session
  // (`PATCH /api/v1/organization`) would then skip the preflight that refuses it.
  set.headers["access-control-allow-methods"] = (
    request.headers.get("access-control-request-method") ?? ""
  ).toUpperCase();
  set.headers["access-control-allow-headers"] = CORS_ALLOW_HEADERS;
  set.headers["access-control-max-age"] = CORS_MAX_AGE_SECONDS;
  return null;
}
