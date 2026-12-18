import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

// NOTE: `POST /api/auth/google` is registered only with GOOGLE_CLIENT_ID (fazer-ai/projects#63), and the
// table describes the enabled mode, as `scripts/build-openapi.ts` does. Set before `@/app` loads config.
process.env.GOOGLE_CLIENT_ID ??= "route-coverage.apps.googleusercontent.com";

await setupPrismaMock();

const app = (await import("@/app")).default;
const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");
const { ROUTE_COVERAGE } = await import("@/api/features/mcp/route-coverage");

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "WS"]);

// NOTE: Every route the app mounts under `/api/`, read from the router itself, so a controller nobody
// lists here cannot hide. `/api/docs` is the dev-only OpenAPI page and `/api/*` the JSON 404 guard.
function declaredRoutes(): string[] {
  return (
    app as unknown as { routes: { method: string; path: string }[] }
  ).routes
    .filter((r) => METHODS.has(r.method) && r.path.startsWith("/api/"))
    .filter((r) => !r.path.startsWith("/api/docs") && r.path !== "/api/*")
    .map((r) => `${r.method} ${r.path}`);
}

const routes = declaredRoutes();
const tools = new Set(MCP_TOOLS.map((tool) => tool.name));

describe("MCP route coverage", () => {
  test("the route table is the real one", () => {
    expect(routes.length).toBeGreaterThan(100);
    expect(routes).toContain("POST /api/v1/tasks");
    expect(routes).toContain("POST /api/auth/google");
    expect(new Set(routes).size).toBe(routes.length);
  });

  test("every route has an answer: a tool, a reason, or a named gap", () => {
    // NOTE: A new route lands here. Give it a `tool`, a `none` with the reason, or a `gap` in
    // `src/api/features/mcp/route-coverage.ts`.
    expect(routes.filter((route) => !(route in ROUTE_COVERAGE))).toEqual([]);
  });

  test("no entry names a route that no longer exists", () => {
    const declared = new Set(routes);
    expect(
      Object.keys(ROUTE_COVERAGE).filter((route) => !declared.has(route)),
    ).toEqual([]);
  });

  test("every tool named is one the server registers", () => {
    const unknown = Object.entries(ROUTE_COVERAGE).flatMap(([route, c]) =>
      "tool" in c && !tools.has(c.tool) ? [`${route} -> ${c.tool}`] : [],
    );
    expect(unknown).toEqual([]);
  });

  test("every reason and gap says something", () => {
    const empty = Object.entries(ROUTE_COVERAGE).flatMap(([route, c]) => {
      const text = "none" in c ? c.none : "gap" in c ? c.gap : null;
      return text !== null && text.trim().length < 8 ? [route] : [];
    });
    expect(empty).toEqual([]);
  });

  test("every tool answers at least one route, or says why it has none", () => {
    // NOTE: The other direction: a tool no route maps to is either a capability REST lacks or a
    // stale name. The ones that are neither are listed with the reason.
    const WITHOUT_ROUTE: Record<string, string> = {
      attachment_upload:
        "the server writes the bytes itself, for an agent without a shell",
      // NOTE: fazer-ai/projects#1033: written only by an agent, about its own session.
      agent_session_touch:
        "called by an agent client's hook after a tool call; only MCP sees the calls it records",
      agent_session_context:
        "called by an agent client's hook after a compaction, answering in the hook's own format",
      agent_session_news:
        "called by an agent client's hook on each message and after a tool call, answering in the hook's own format",
      agent_session_link:
        "an agent declaring its own session, which only an agent has",
      // NOTE: fazer-ai/projects#1034: the same steps are the connect card of Settings → Agents,
      // drawn on the page from the shared commands rather than read from a route.
      agent_setup:
        "the steps an agent relays to set up its own client; the page draws the same from src/shared",
    };
    const mapped = new Set(
      Object.values(ROUTE_COVERAGE).flatMap((c) =>
        "tool" in c ? [c.tool] : [],
      ),
    );
    expect(
      [...tools].filter(
        (name) => !mapped.has(name) && !(name in WITHOUT_ROUTE),
      ),
    ).toEqual([]);
  });
});
