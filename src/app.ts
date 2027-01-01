import { readdir } from "node:fs/promises";
import { staticPlugin } from "@elysiajs/static";
import Elysia from "elysia";
import { helmet } from "elysia-helmet";
import api from "@/api";
import { pluginGitRoutes } from "@/api/features/agent-plugin/plugin-git.controller";
import { wellKnownRoutes } from "@/api/features/mcp/well-known";
import { cspDirectives } from "@/api/lib/csp";
import { handleApiError } from "@/api/lib/error-handler";
import { routeTemplate } from "@/api/lib/error-reporting";
import { highlightWorkerHandler } from "@/api/lib/highlight-worker";
import { DeadlineContext, recordSpentIpWindow } from "@/api/lib/ip-window";
import { logAccess } from "@/api/lib/logger";
import {
  publicApiCorsMiddleware,
  publicApiPreflight,
  registerPublicApiRoutes,
} from "@/api/lib/public-api-cors";
import { realtimeConfig } from "@/api/lib/realtime";
import { requestScope } from "@/api/lib/request-scope";
import { securityHeaderOptions } from "@/api/lib/security-headers";
import { serviceWorkerHandler } from "@/api/lib/service-worker";
import {
  applyStaticCacheControl,
  DEV_HIGHLIGHT_WORKER_PATH,
  productionIndexHandler,
  SERVICE_WORKER_PATH,
} from "@/api/lib/static-cache";
import { liveOriginMiddleware } from "@/api/middlewares/live-origin";
import { localeMiddleware } from "@/api/middlewares/locale";
import { apiNoStoreMiddleware } from "@/api/middlewares/no-store";
import { orgContextMiddleware } from "@/api/middlewares/org-context";
import {
  apiKeyLimiterKey,
  apiKeyRateLimitMiddleware,
  bearerVerifyRateLimitMiddleware,
  limiterKey,
  rateLimitMiddleware,
  sessionLimiterKey,
  sessionRateLimitMiddleware,
  staticRateLimitMiddleware,
  strictRateLimitMiddleware,
} from "@/api/middlewares/rateLimit";
import { requestBudgetMiddleware } from "@/api/middlewares/request-budget";
import { requestIdMiddleware } from "@/api/middlewares/request-id";
import { socketTimeoutMiddleware } from "@/api/middlewares/socket-timeout";
import config from "@/config";

// NOTE: SPA catch-all for BrowserRouter. Dev hands Elysia the HTMLBundle
// from public/index.html so Bun's bundler resolves the <script> reference
// and HMR keeps working on deep routes; prod serves the pre-built
// dist/index.html via Bun.file. Without this, refreshes on /settings,
// /admin, etc. would 404 because only `/` is registered by staticPlugin.
// The production handler also sets the document's cache policy and answers
// 404 for a missing file, see productionIndexHandler.
const indexHandler =
  config.env === "production"
    ? productionIndexHandler("dist/index.html")
    : (await import("@/public/index.html")).default;

// NOTE: Elysia 1.4.30 stopped handing an HTMLBundle to Bun's native router when the route
// carries any hook (createNativeStaticHandler checks the pipeline before isHTMLBundle), and
// every route here inherits helmet + locale hooks, so `.get("/*", indexHandler)` in dev
// answered "{}" for every SPA path. Dev registers the bundle straight on Bun's routes table
// instead, with a carve-out for each entry of public/ (favicons, /assets/*) and for /api so
// those still reach Elysia. Scoped to GET so other methods still fall through to Elysia's
// 404. As in 1.4.29 (which also handed the bundle to Bun's router), the dev document is
// served natively and carries no helmet headers; API responses do, and production, whose
// handler is a plain function, gets them on the document too.
// Production is unaffected by all of this.
const devSpaRoutes: Record<string, false | unknown> =
  config.env === "production"
    ? {}
    : {
        ...Object.fromEntries(
          (await readdir("public", { withFileTypes: true }))
            .filter(
              (entry) => !["index.html", "index.css"].includes(entry.name),
            )
            .map((entry) => [
              entry.isDirectory() ? `/${entry.name}/*` : `/${entry.name}`,
              false,
            ]),
        ),
        // NOTE: the highlighter's worker, built from source by the route below (fazer-ai/projects#304).
        [DEV_HIGHLIGHT_WORKER_PATH]: false,
        "/*": { GET: indexHandler },
      };

// NOTE: #1299 (fullstack-master#952). Each IP limiter counts in a store of its own that keeps the
// exact reset time, so the password budget's 429 compares that time and not the header's whole
// seconds.
const verifyWindow = {
  max: config.rateLimit.apiKeyVerifyPerMin,
  context: new DeadlineContext(),
  key: limiterKey,
};
const globalWindow = {
  max: config.rateLimit.perMin,
  context: new DeadlineContext(),
  key: limiterKey,
};
const strictWindow = {
  max: config.rateLimit.strictPerMin,
  context: new DeadlineContext(),
  key: limiterKey,
};
const apiKeyWindow = {
  max: config.rateLimit.apiKeyPerMin,
  context: new DeadlineContext(),
  key: apiKeyLimiterKey,
};
const sessionWindow = {
  max: config.rateLimit.userPerMin,
  context: new DeadlineContext(),
  key: sessionLimiterKey,
};

const app = new Elysia({
  // NOTE: Tell Bun's native routes table not to intercept /api paths via
  // the catch-all SPA HTMLBundle registered below. Without these
  // carve-outs Bun would serve index.html for /api/* before Elysia's
  // fetch handler ever runs (causa-raiz documentada em
  // elysiajs/elysia#1515 e issues do Bun #17595, #17363, #23999). The
  // bare /api carve-out covers requests without a trailing slash. Re-run
  // the smoke test in docs/routing.md when upgrading Elysia.
  serve: {
    routes: {
      "/api": false,
      "/api/*": false,
      // NOTE: OAuth discovery for the MCP server (fazer-ai/projects#190), served by Elysia below and
      // never by the SPA document.
      "/.well-known/*": false,
      // NOTE: the instance's plugin over git (fazer-ai/projects#1034), served by Elysia below.
      "/git/plugins.git": false,
      "/git/plugins.git/*": false,
      ...devSpaRoutes,
    },
  },
  // NOTE: fazer-ai/projects#1400. The server's own WebSocket limits. Elysia passes only this to
  // `Bun.serve`, and the same options on the `.ws()` route are ignored (docs/realtime.md).
  websocket: {
    idleTimeout: realtimeConfig.idleTimeoutSec,
    maxPayloadLength: realtimeConfig.maxPayloadBytes,
  },
})
  // NOTE: first, so every hook and handler below runs in the scope of its request.
  .use(requestScope)
  .use(
    helmet(
      securityHeaderOptions({
        directives: cspDirectives,
        reportOnly: config.env !== "production",
        googleOAuthEnabled: config.googleOAuthEnabled,
        frameAncestors: config.frameAncestors,
      }),
    ),
  )
  .use(requestIdMiddleware)
  .use(socketTimeoutMiddleware)
  // NOTE: fazer-ai/projects#987. CORS for `/api/v1` alone, its headers set on the way in so an error,
  // a refusal or a 429 still carries the origin. The app's own pages are same-origin and need no CORS,
  // so nothing else answers it.
  .use(publicApiCorsMiddleware)
  .use(localeMiddleware)
  .use(orgContextMiddleware)
  .use(apiNoStoreMiddleware)
  .use(liveOriginMiddleware)
  .onAfterResponse(logAccess)
  .onAfterHandle(applyStaticCacheControl)
  // NOTE: FIRST among the limiters, and that is the whole point of it: it is the only one whose
  // `skip` does not have to verify the Bearer token against the database, so putting it ahead of
  // the others is what stops a throttled caller from spending a key lookup per request. See the
  // note on `bearerVerifyRateLimitMiddleware`.
  .use(bearerVerifyRateLimitMiddleware(verifyWindow.max, verifyWindow.context))
  // NOTE: #1233 (fullstack-master#939). Each IP limiter writes its window into the same
  // headers, so it is recorded right after each one, for a route that refuses later
  // (src/api/lib/ip-window.ts).
  .use(rateLimitMiddleware(globalWindow.max, globalWindow.context))
  // #1299: a request with a valid key skips the global limiter, so the headers it carries here are
  // still the Bearer verification window's, recorded by the budget they name.
  .onBeforeHandle(
    { as: "global" },
    recordSpentIpWindow(globalWindow, verifyWindow),
  )
  .use(strictRateLimitMiddleware(strictWindow.max, strictWindow.context))
  .onBeforeHandle({ as: "global" }, recordSpentIpWindow(strictWindow))
  .use(staticRateLimitMiddleware())
  .use(apiKeyRateLimitMiddleware(apiKeyWindow.max, apiKeyWindow.context))
  .use(sessionRateLimitMiddleware(sessionWindow.max, sessionWindow.context))
  // NOTE: #1233. A signed-in request skips the global limiter and spends the per-person one
  // instead, which writes the same headers after the strict one, so its window is recorded too.
  // #1299 (fullstack-master#952): a request with a valid key spends the per-key one the same way,
  // and the budget in the headers tells which of the two wrote them.
  .onBeforeHandle(
    { as: "global" },
    recordSpentIpWindow(apiKeyWindow, sessionWindow),
  )
  // NOTE: fazer-ai/projects#804. The person's request budget, after the limiters (a request
  // they refused is not charged here) and before every route's hooks (a refused request does no work).
  .use(requestBudgetMiddleware)
  // NOTE: Registered AFTER the six limiters ON PURPOSE, and this is load-bearing. A request the
  // router rejects before the handler (404, a body that is not JSON, a body that fails the route
  // schema) never reaches the limiter's counting hook, so the plugin counts those from its own
  // `onError` instead. Elysia stops at the first error handler that RETURNS A VALUE, so registering
  // this one first silences that branch for every code `handleApiError` answers — measured on the
  // reordered app, five true-404s and every malformed body cost zero budget and carried no
  // `RateLimit-*` header, which makes the cheapest request an attacker can send the one nothing
  // meters. VALIDATION used to hide it: `handleApiError` returned `undefined` there until
  // fazer-ai/projects#321, so that one code fell through to the limiter at either position.
  // `tests/api/middlewares/rateLimit.test.ts` pins the order on PARSE and 404.
  //
  // A `Response` returned from onError carries its own status and does not update
  // `set.status`, which Elysia left at 200 for an unregistered route and at 500 for a thrown error:
  // the access line above logged those while the client got 404, 400 or 503 (fazer-ai/projects#145).
  // NOTE: fazer-ai/projects#1223. Elysia's own `route` first: it is the route that matched, a
  // trailing slash included, where `routeTemplate` compares segment counts and misses it.
  .onError(({ path, route, request, error, code, set }) => {
    const response = handleApiError({
      path,
      method: request.method,
      route: () => route || routeTemplate(path, request.method, app.routes),
      error,
      code,
    });
    if (response) set.status = response.status;
    return response;
  })
  .use(
    await staticPlugin({
      assets: config.env === "production" ? "dist" : "public",
      prefix: "/",
      alwaysStatic: true,
      // NOTE: @elysiajs/static 1.4.9 renamed `bundleHTML` to `bunFullstack`
      // and flipped the default to `false`. Without this, dev serves
      // `public/index.html` raw and the `<script src="../src/client/frontend.tsx">`
      // reference cannot be resolved. See elysiajs/elysia-static#63.
      bunFullstack: config.env === "development",
      // NOTE: dist/sw.js is answered by the route below, which picks between it and the
      // passthrough worker (PWA_SERVICE_WORKER). Left registered here too, the kill switch would
      // rest on which of two same-path routes Elysia keeps: today the later one (measured, the
      // switch still works without this line), which is an accident of registration order. CI
      // runs the production smoke with the switch off to catch it. The defaults are repeated
      // because passing the option replaces them.
      ignorePatterns: [".DS_Store", ".git", ".env", /[\\/]sw\.js$/],
    }),
  )
  .group("/api", (app) => app.use(api))
  // NOTE: fazer-ai/projects#987. The browser's preflight of the public API, after the limiters like
  // any route; ahead of nothing else that answers OPTIONS, since no other route does.
  .options("/api/v1", publicApiPreflight)
  .options("/api/v1/*", publicApiPreflight)
  .use(wellKnownRoutes)
  .use(pluginGitRoutes)
  // NOTE: Catch unmatched GET /api paths so they don't fall through to
  // the /* SPA catch-all below (which would respond with index.html in
  // prod or "{}" in dev — see docs/routing.md). Non-GET
  // methods are covered by the onError NOT_FOUND handler above, which
  // never reaches the GET-only /*.
  .get("/api", ({ set }) => {
    set.status = 404;
    return { error: "Not Found" };
  })
  .get("/api/*", ({ set }) => {
    set.status = 404;
    return { error: "Not Found" };
  })
  .get(
    SERVICE_WORKER_PATH,
    serviceWorkerHandler({
      enabled: config.pwa.serviceWorker,
      workerPath: config.env === "production" ? "dist/sw.js" : null,
    }),
  )
  .get(
    DEV_HIGHLIGHT_WORKER_PATH,
    highlightWorkerHandler({ dev: config.env !== "production" }),
  )
  .get("/*", indexHandler);

// NOTE: fazer-ai/projects#987. CORS answers only the routes a key can call, read from their declarations.
registerPublicApiRoutes(app.routes);

export type App = typeof app;
export default app;
