/// <reference lib="webworker" />
// NOTE: The service worker, bundled by build.ts into dist/sw.js and served by the /sw.js route
// (src/api/lib/service-worker.ts), which swaps in a passthrough worker in dev and when
// PWA_SERVICE_WORKER=false. Strategy and the reasons behind each rule are in docs/pwa.md.
import { clientsClaim, setCacheNameDetails } from "workbox-core";
import * as navigationPreload from "workbox-navigation-preload";
import {
  cleanupOutdatedCaches,
  matchPrecache,
  type PrecacheEntry,
  precacheAndRoute,
} from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import {
  BUILD_ID_MESSAGE,
  isShellNavigation,
  PRECACHE_ROUTE_OPTIONS,
  preloadedOrFetch,
  respondToNavigation,
  SKIP_WAITING_MESSAGE,
} from "@/client/sw/navigation";
import { installPushHandlers } from "@/client/sw/push";

declare const self: ServiceWorkerGlobalScope;
// NOTE: Injected by build.ts through `define`: every file of the build plus public/assets/, each
// with a revision, and the URL of the document the shell is served from.
declare const __PRECACHE_MANIFEST__: PrecacheEntry[];
declare const __SHELL_URL__: string;
// NOTE: The same id build.ts stamps into the document's <meta name="app-build">.
declare const __BUILD_ID__: string;

setCacheNameDetails({ prefix: "app" });

// NOTE: Waiting is the default on purpose. The page asks the user before a new version takes
// over (ServiceWorkerUpdater), because swapping the worker under an open tab mixes the running
// bundle with a cache that now holds the next one.
self.addEventListener("message", (event) => {
  if (event.data?.type === SKIP_WAITING_MESSAGE) void self.skipWaiting();
  if (event.data?.type === BUILD_ID_MESSAGE)
    event.ports[0]?.postMessage(__BUILD_ID__);
});
clientsClaim();

// NOTE: fazer-ai/projects#705: show a Web Push and open the app on its click (src/client/sw/push.ts).
installPushHandlers(self);

// NOTE: Lets the navigation request start in parallel with the worker booting, so network first
// costs no extra round trip on a cold worker.
navigationPreload.enable();

// NOTE: Registered BEFORE the precache route, because Workbox answers with the first route that
// matches. The precache holds "/index.html", so a navigation to that exact URL would otherwise get
// the previous deploy's document cache first; turning off directoryIndex/cleanURLs only removes
// the aliases, not the exact match.
registerRoute(
  ({ request, url }) =>
    request.mode === "navigate" &&
    url.origin === self.location.origin &&
    isShellNavigation(url.pathname),
  ({ event, request }) => {
    const fetchEvent = event as FetchEvent;
    return respondToNavigation({
      network: () =>
        preloadedOrFetch(fetchEvent.preloadResponse, () => fetch(request)),
      shell: () => matchPrecache(__SHELL_URL__),
    });
  },
);

precacheAndRoute(__PRECACHE_MANIFEST__, PRECACHE_ROUTE_OPTIONS);

// NOTE: Every other navigation of the origin (/api, /.well-known, a file opened in its own tab
// that is not precached) goes to the network, but through the preloaded response: left
// unanswered, the browser would drop the preload and send the request a second time (fazer-ai/bunfire#545).
// Registered after the precache route so a precached file keeps coming from the cache.
registerRoute(
  ({ request, url }) =>
    request.mode === "navigate" && url.origin === self.location.origin,
  ({ event, request }) =>
    preloadedOrFetch((event as FetchEvent).preloadResponse, () =>
      fetch(request),
    ),
);
cleanupOutdatedCaches();
