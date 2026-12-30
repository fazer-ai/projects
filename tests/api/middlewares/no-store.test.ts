import { describe, expect, test } from "bun:test";
import Elysia from "elysia";
import { DefaultContext } from "elysia-rate-limit";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { apiNoStoreMiddleware } = await import("@/api/middlewares/no-store");
const { rateLimitMiddleware } = await import("@/api/middlewares/rateLimit");
const app = (await import("@/app")).default;

// NOTE: fazer-ai/projects#258. Every answer under /api is about a person or a credential, so none may
// be stored. The sweep reads the routes the app actually registers, not the committed spec: the MCP
// transport is not in the spec, and a route added later is covered
// without anyone listing it. Most of these answers are refusals (no session here), which is the
// point: an error leaves through a different path than a handler's value, and has to carry the
// header too. What a route writes itself on a 200 is fenced in the source, by
// tests/api/cache-control-fence.test.ts; integration-tests/no-store.test.ts sweeps signed in.

const operations = app.routes
  .filter((route) => route.method !== "WS" && /^\/api(\/|$)/.test(route.path))
  .map((route) => ({
    label: `${route.method} ${route.path}`,
    url: `http://localhost${route.path.replace(/:[^/]+/g, "1").replace(/\*$/, "x")}`,
    method: route.method,
  }));

const send = (url: string, method: string, body?: string): Promise<Response> =>
  app.handle(
    new Request(url, {
      method,
      ...(body === undefined || method === "GET" || method === "HEAD"
        ? {}
        : { headers: { "content-type": "application/json" }, body }),
    }),
  );

describe("Cache-Control under /api", () => {
  test("the sweep found the routes it is meant to cover, the ones outside the spec included", () => {
    expect(operations.length).toBeGreaterThan(140);
    const labels = operations.map((operation) => operation.label);
    expect(labels).toEqual(
      expect.arrayContaining([
        "POST /api/mcp",
        "GET /api/mcp",
        "DELETE /api/mcp",
        "GET /api/v1/people/:handle/tasks",
      ]),
    );
  });

  test.each(
    operations.map((operation) => [operation.label, operation] as const),
  )("%s answers no-store", async (_label, operation) => {
    const res = await send(operation.url, operation.method, "{}");
    expect(`${res.status} ${res.headers.get("cache-control")}`).toBe(
      `${res.status} no-store`,
    );
  });

  test("an unknown path, a body that is not JSON and a schema failure answer no-store", async () => {
    const answers = [
      await send("http://localhost/api/nope", "GET"),
      await send("http://localhost/api/nope", "POST", "{}"),
      await send("http://localhost/api/v1/tasks", "POST", "{"),
      await send("http://localhost/api/v1/tasks", "POST", "{}"),
      await send("http://localhost/api", "GET"),
    ];
    expect(
      answers.map((res) => `${res.status} ${res.headers.get("cache-control")}`),
    ).toEqual([
      "404 no-store",
      "404 no-store",
      "400 no-store",
      "422 no-store",
      "404 no-store",
    ]);
  });

  // NOTE: The issue's open question: the consent route's last segment is a free string, so one that
  // ends like a file must still be an API answer, never the static asset policy.
  test("a consent request id that ends like a file answers no-store", async () => {
    const res = await send(
      "http://localhost/api/mcp/oauth/consent/abc.js",
      "GET",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("outside /api nothing is stamped: the discovery documents and a lookalike prefix", async () => {
    const discovery = await send(
      "http://localhost/.well-known/oauth-authorization-server",
      "GET",
    );
    expect(discovery.status).toBe(200);
    expect(discovery.headers.get("cache-control")).toBeNull();
    const lookalike = await send("http://localhost/apis", "DELETE");
    expect(lookalike.headers.get("cache-control")).toBeNull();
  });

  // NOTE: A route of our own wins: a value it sets replaces the default, and a Response that already
  // carries one keeps it.
  test("a route's own policy is kept", async () => {
    const probe = new Elysia()
      .use(apiNoStoreMiddleware)
      .get("/api/own-set", ({ set }) => {
        set.headers["cache-control"] = "private, max-age=60";
        return { ok: true };
      })
      .get(
        "/api/own-response",
        () =>
          new Response("{}", {
            headers: { "cache-control": "public, max-age=600" },
          }),
      )
      .get("/api/plain-response", () => new Response("{}"));
    const header = async (path: string) =>
      (await probe.handle(new Request(`http://localhost${path}`))).headers.get(
        "cache-control",
      );
    expect(await header("/api/own-set")).toBe("private, max-age=60");
    expect(await header("/api/own-response")).toBe("public, max-age=600");
    expect(await header("/api/plain-response")).toBe("no-store");
  });

  test("a 429 from the rate limiter answers no-store", async () => {
    const probe = new Elysia()
      .use(apiNoStoreMiddleware)
      .use(rateLimitMiddleware(1, new DefaultContext()))
      .get("/api/limited", () => ({ ok: true }));
    const request = () => new Request("http://localhost/api/limited");
    expect((await probe.handle(request())).status).toBe(200);
    const limited = await probe.handle(request());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
  });
});
