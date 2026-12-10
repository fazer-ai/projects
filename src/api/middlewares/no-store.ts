import Elysia from "elysia";

// NOTE: fazer-ai/projects#258. Every answer under /api (REST, MCP, its OAuth routes) is about a
// person or a credential, so nothing may store it unless a route says otherwise. Set on the way in,
// before any handler, hook or error: a route that sets its own `cache-control` replaces it, a
// `Response` that carries its own keeps it (Elysia fills in only the keys a Response lacks), and an
// error answered by `onError`, the rate limiter or Elysia's router still leaves with it.
const API_PATH = /^\/api(\/|$)/;

export const NO_STORE = "no-store";

export const apiNoStoreMiddleware = new Elysia({
  name: "api-no-store",
}).onRequest(({ request, set }) => {
  if (API_PATH.test(new URL(request.url).pathname)) {
    set.headers["cache-control"] = NO_STORE;
  }
});
