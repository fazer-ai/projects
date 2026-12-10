// NOTE: Bun's bundler names every build output `<name>-<hash>.<ext>`, so a hashed name never
// changes content and can be cached for good. Everything else under the static root can change
// between deploys without its name changing.
const HASHED_ASSET_PATTERN = /-[a-z0-9]{8,}\.[\w]+$/i;

// NOTE: build.ts copies public/assets/ verbatim, so nothing under /assets/ is a build output,
// whatever its name looks like. The shape alone is not enough: `inter-variable.woff2` has eight
// letters after its dash and would be cached for a year under a name the next deploy can reuse.
// The CDN worker (workers/cdn) applies the same rule; tests/workers/cdn.test.ts holds the two
// together.
const VERBATIM_PREFIX = "/assets/";

// NOTE: The file types the static root actually serves. A path whose last segment ends in one of
// these is a request for a file, never for an SPA route, so when the file does not exist the
// answer is a 404, not the shell. Deliberately a list rather than "anything with a dot": a route
// like `/users/jane.doe` has a dot in its last segment and must still reach the SPA.
const STATIC_ASSET_PATTERN =
  /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|json|txt|xml|webmanifest)$/i;

export const DOCUMENT_CACHE_CONTROL = "no-cache";

// NOTE: Install metadata keeps a fixed name across deploys, so it is revalidated on every fetch
// like the document. The worker script is checked by the browser on every navigation anyway, but
// an HTTP cache in between (a proxy, a CDN rule) holding an old copy is how a fixed worker never
// reaches anyone. See docs/pwa.md.
export const SERVICE_WORKER_PATH = "/sw.js";
export const MANIFEST_PATH = "/manifest.webmanifest";
// NOTE: The highlighter's worker as development builds it from source on each request
// (src/api/lib/highlight-worker.ts); revalidated, so an edit reaches the next worker started. Production
// serves it under a hashed name instead.
export const DEV_HIGHLIGHT_WORKER_PATH = "/highlight-worker.js";
const REVALIDATED_PATHS = new Set([
  SERVICE_WORKER_PATH,
  MANIFEST_PATH,
  DEV_HIGHLIGHT_WORKER_PATH,
]);
export const MISSING_ASSET_CACHE_CONTROL = "no-store";

// NOTE: The one SPA route whose last segment is user data that may end like a file: a handle is
// `[a-z0-9][a-z0-9._-]{1,31}` (`HANDLE_RE`), so `ana.js` and `bia.json` are people, and
// `/pessoas/ana.js` is a person's page (fazer-ai/projects#248), opened directly, refreshed or in a
// new tab. No file is ever served under `/pessoas/`, so the routes are named here rather than
// guessed from the shape. The paths are the client's `PERSON_ROUTE_PATHS`; the test holds the two
// together, since this module cannot import the client's (it is also the service worker's).
// Case-insensitive, as React Router matches a path by default: `/PESSOAS/ana.js` is the same page.
// Since fazer-ai/projects#649 the page lives under its organization's slug (`/acme/pessoas/ana.js`),
// the first segment in the slug's format (`ORGANIZATION_SLUG_PATTERN`); the unprefixed spelling is an
// address from before the slugs, which the app moves into one.
// The slug is matched as the address may spell it, percent-encoded (`/acm%65/`), since only the page
// canonicalizes it (Codex r7 on #771).
const PERSON_ROUTE_PATTERN =
  /^(\/[a-z0-9%][a-z0-9._%-]{1,95})?\/pessoas\/[^/]+(\/(proximos|todas|concluidas))?\/?$/i;

// NOTE: What the application answers itself is never a file, whatever its last segment looks
// like: the API (REST, MCP and its OAuth routes all live under `/api`) and the OAuth discovery
// documents under `/.well-known`. `GET /api/v1/people/ana.js` is the profile of the person whose
// handle is `ana.js`, an authenticated answer: read by its shape it left with `public,
// max-age=86400`, and `ana-abcdefgh.js` with a year of `immutable`, so a card could go on showing a
// profile that had changed or an account that was gone (Codex r11 on #252). These paths get no
// policy from here, the document's included: under `/api` every answer leaves with `no-store` unless
// the route sets its own (src/api/middlewares/no-store.ts, fazer-ai/projects#258), and under
// `/.well-known` with whatever the route sets.
const DYNAMIC_PATH_PATTERN = /^\/(api|\.well-known)(\/|$)/i;

// NOTE: the API's and the discovery documents' paths, which are never a file whatever their last
// segment looks like; the rate limiter reads it too (fazer-ai/projects#989).
export function isDynamicPath(path: string): boolean {
  return DYNAMIC_PATH_PATTERN.test(path);
}

export function isStaticAssetPath(path: string): boolean {
  return (
    STATIC_ASSET_PATTERN.test(path) &&
    !DYNAMIC_PATH_PATTERN.test(path) &&
    !PERSON_ROUTE_PATTERN.test(path)
  );
}

export function cacheControlFor(path: string): string | undefined {
  if (DYNAMIC_PATH_PATTERN.test(path)) return undefined;
  if (path === "/" || path.endsWith(".html") || REVALIDATED_PATHS.has(path))
    return DOCUMENT_CACHE_CONTROL;
  if (!isStaticAssetPath(path)) return undefined;
  return HASHED_ASSET_PATTERN.test(path) && !path.startsWith(VERBATIM_PREFIX)
    ? "public, max-age=31536000, immutable"
    : "public, max-age=86400";
}

// NOTE: Runs as the app's onAfterHandle. Two things make it more than a header assignment:
// - staticPlugin answers with its own Response carrying `public, max-age=86400`, and Elysia only
//   fills in `set.headers` keys the Response does not already have, so the policy has to be
//   written onto the Response itself or a hashed bundle never becomes immutable.
// - Only a 200 (and the 304 that revalidates it) describes the file at that path. Stamping any
//   other status with the path's policy is how a 404 for a removed bundle would end up cached as
//   immutable for a year.
export function applyStaticCacheControl({
  path,
  set,
  responseValue,
}: {
  path: string;
  set: { status?: number | string; headers: Record<string, string | number> };
  responseValue: unknown;
}): void {
  const response = responseValue instanceof Response ? responseValue : null;
  const status = response?.status ?? set.status ?? 200;
  if (status !== 200 && status !== 304) return;

  const cacheControl = cacheControlFor(path);
  if (!cacheControl) return;

  if (response) {
    response.headers.set("cache-control", cacheControl);
  } else {
    set.headers["cache-control"] = cacheControl;
  }
}

// NOTE: The production SPA catch-all. staticPlugin registers only the files that exist, so every
// other GET lands here: a deep route gets the shell, revalidated on every load so a deploy is
// picked up; a missing file gets a 404 that nothing may store, instead of HTML under a `.js` URL.
export function productionIndexHandler(documentPath: string) {
  return ({
    path,
    set,
  }: {
    path: string;
    set: { status?: number | string; headers: Record<string, string | number> };
  }) => {
    if (isStaticAssetPath(path)) {
      set.status = 404;
      set.headers["cache-control"] = MISSING_ASSET_CACHE_CONTROL;
      return "Not Found";
    }
    set.headers["cache-control"] = DOCUMENT_CACHE_CONTROL;
    return Bun.file(documentPath);
  };
}
