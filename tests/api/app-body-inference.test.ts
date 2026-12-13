import { expect, test } from "bun:test";
import { Elysia } from "elysia";
import { sucrose } from "elysia/sucrose";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const app = (await import("@/app")).default;
const api = (await import("@/api")).default;

type Hook = ((...args: never[]) => unknown) | { fn?: unknown } | undefined;
type RouteWithHooks = {
  method: string;
  path: string;
  hooks?: Record<string, Hook | Hook[]>;
};

// NOTE: fazer-ai/projects#1173, ported from the template (fullstack-master#809), which took it from the hub
// (fazer-ai/fazer-ai-hub#619). Elysia reads the source of every hook to decide what each route parses,
// and a global hook that hands its whole context on (to a helper, or through a rest parameter) makes
// it parse the body of EVERY route. A route that reads the raw `Request` itself, as `/api/mcp`, the
// agent plugin's git route and the photo and import uploads do, then gets an empty stream: on the hub
// every MCP call answered 400 "Parse error: Invalid JSON". The hooks of the root app must leave the
// body alone; integration-tests/raw-body.test.ts drives the same failure through a real call, and
// biome-plugins/no-hook-whole-context.grit refuses the hook before it gets here.
test("the root app's hooks do not make every route parse its body", () => {
  const { inference } = app as unknown as { inference: { body: boolean } };
  expect(inference.body).toBe(false);
});

// NOTE: #1176 (fullstack-master#819). `src/app.ts` mounts the API through `.group("/api", ...)`,
// which does not carry the API instance's inference up to the root app, so a hook registered on the
// API (in src/api/index.ts or a controller it uses) would turn its body inference on with the root
// still reading false.
test("the API instance's hooks do not make every route parse its body", () => {
  const { inference } = api as unknown as { inference: { body: boolean } };
  expect(inference.body).toBe(false);
});

// NOTE: #1176 (fullstack-master#826). A hook registered inside a `.group()` or a child instance
// reaches only the routes under it and leaves both instances above reading false, so every route's
// own hooks are read too. Each hook function is read on its own with Elysia's `sucrose`: one that
// hands its whole context on reads every field at once, while one that destructures what it uses,
// `body` included, reads only those fields and is the route asking for them. WebSocket routes carry
// no body and are skipped.
const leakingHooks = (instance: { routes: unknown }) => {
  const leaks: string[] = [];
  for (const route of instance.routes as RouteWithHooks[]) {
    if (route.method === "WS") continue;
    for (const [event, value] of Object.entries(route.hooks ?? {})) {
      const fns = (Array.isArray(value) ? value : [value])
        .map((hook) => (typeof hook === "function" ? hook : hook?.fn))
        .filter((fn) => typeof fn === "function");
      for (const fn of fns) {
        const read = sucrose({ [event]: [fn] } as Parameters<
          typeof sucrose
        >[0]);
        if (Object.values(read).every(Boolean))
          leaks.push(`${route.method} ${route.path} (${event})`);
      }
    }
  }
  return leaks;
};

test("no route carries a hook that hands its whole context on", () => {
  expect(leakingHooks(app)).toEqual([]);
});

test("the route check sees a hook inside a group and nothing else", () => {
  const h = (x: unknown) => x;
  const probe = new Elysia()
    .group("/leak", (g) =>
      g
        .onBeforeHandle((context) => {
          h(context);
        })
        .post("/", () => "ok"),
    )
    .group("/fields", (g) =>
      g
        .onBeforeHandle(({ body, query, headers, cookie }) => {
          h([body, query, headers, cookie]);
        })
        .post("/", () => "ok"),
    )
    .ws("/socket", {
      error: (context) => {
        h(context);
      },
      message: () => undefined,
    });
  expect(leakingHooks(probe)).toEqual(["POST /leak/ (beforeHandle)"]);
});
