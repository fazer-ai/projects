import { isStaticAssetPath } from "@/api/lib/static-cache";

// NOTE: The parts of the service worker that decide something, kept out of sw.ts so they can be
// tested without a worker runtime. See docs/pwa.md for the strategy as a whole.

// NOTE: Navigations the worker must leave to the network untouched, so a server-rendered page
// (the API's own error pages, the OAuth discovery documents MCP clients open) is never answered
// with the SPA shell, online or off.
export const NAVIGATION_DENYLIST: RegExp[] = [
  /^\/api(\/|$)/,
  /^\/\.well-known\//,
];

// NOTE: The navigation route runs before the precache route, so a navigation straight to a file
// (a logo or a bundle opened in its own tab) must not reach it: offline it would come back as the
// HTML shell. Same list the server uses to tell a file from an SPA route.
export function isShellNavigation(pathname: string): boolean {
  return (
    !NAVIGATION_DENYLIST.some((pattern) => pattern.test(pathname)) &&
    !isStaticAssetPath(pathname)
  );
}

// NOTE: How long a navigation waits for the network before the cached shell answers. Long
// enough that a server on a normal connection always wins, so an online user always gets the
// current deploy; short enough that a connection that accepts and never answers ("lie-fi") does
// not leave the installed app on a blank screen. Whatever the cache serves is the previous build
// as a whole, document and bundles together, never a mix.
export const NAVIGATION_TIMEOUT_MS = 4000;

export class NavigationTimeoutError extends Error {
  constructor() {
    super(`network did not answer within ${NAVIGATION_TIMEOUT_MS}ms`);
    this.name = "NavigationTimeoutError";
  }
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number = NAVIGATION_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new NavigationTimeoutError()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// NOTE: Network first, shell on failure. Any response the network gives, a 500 included, wins:
// the fallback is for "could not reach the server", not for "the server said no", or an outage
// page would be replaced by an app that then fails every request with no explanation.
export async function respondToNavigation({
  network,
  shell,
  timeoutMs = NAVIGATION_TIMEOUT_MS,
}: {
  network: () => Promise<Response>;
  shell: () => Promise<Response | undefined>;
  timeoutMs?: number;
}): Promise<Response> {
  try {
    return await withTimeout(network(), timeoutMs);
  } catch (error) {
    const cached = await shell();
    if (cached) return cached;
    throw error;
  }
}

// NOTE: Navigation preload is on, so the browser has already sent a navigation's request by the
// time the worker sees it. Whatever answers a navigation must use that response: fetching again
// sends the same GET to the server twice (fazer-ai/bunfire#545: a derived project's OAuth callback exchanged its
// code twice and the provider revoked the connection). A preload that failed falls back to one fetch.
export async function preloadedOrFetch(
  preloadResponse: Promise<Response | undefined> | undefined,
  fetchNetwork: () => Promise<Response>,
): Promise<Response> {
  const preloaded = await Promise.resolve(preloadResponse).catch(
    () => undefined,
  );
  return preloaded ?? fetchNetwork();
}

export const SKIP_WAITING_MESSAGE = "SKIP_WAITING";

// NOTE: Asks a worker which build it precaches; it answers on the MessagePort sent with the
// message. The page compares the answer with the build id stamped in its own document (fazer-ai/projects#554).
export const BUILD_ID_MESSAGE = "BUILD_ID";
export const BUILD_ID_META = "app-build";

// NOTE: Both URL variations off. With Workbox's defaults any request for "/" matches the precached
// "/index.html" (directoryIndex) and "/settings" would try "/settings.html" (cleanURLs), so the
// precache route would answer the previous deploy's document cache first. Navigations are already
// taken by the network-first route, which sw.ts registers ahead of the precache route for the
// exact "/index.html" match these options cannot remove; the options cover everything else that
// asks for the document. tests/client/sw/navigation.test.ts runs Workbox's own matcher on them.
export const PRECACHE_ROUTE_OPTIONS = {
  directoryIndex: "",
  cleanURLs: false,
};
