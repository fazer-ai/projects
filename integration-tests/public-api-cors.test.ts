import { afterEach, beforeEach, expect, test } from "bun:test";
import config from "@/config";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#987. The docs playground calls `/api/v1` from the reader's browser with a
// key: CORS for the listed origins on that surface alone, no credentials ever, and a cookie riding
// along from a listed origin signs nobody in.

const DOCS = "https://docs.fazer.ai";
const OTHER = "https://evil.example";
const listed = config.apiCorsOrigins;

// NOTE: pinned, so a developer's own API_CORS_ORIGINS (empty, or another playground) does not turn
// the positive cases into an unlisted origin; the unset default is the unit test's.
beforeEach(() => {
  config.apiCorsOrigins = [DOCS];
});
afterEach(() => {
  config.apiCorsOrigins = listed;
});

const corsHeaders = (res: Response) =>
  [...res.headers.keys()].filter((name) => name.startsWith("access-control-"));

const preflight = (
  path: string,
  origin: string,
  headers = "authorization",
  method = "POST",
) =>
  api(path, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": method,
      "Access-Control-Request-Headers": headers,
    },
  });

async function personWithKey(handle: string) {
  const person = await createHuman({ email: `${handle}@example.com`, handle });
  const cookie = await sessionCookieFor(person);
  const { token } = await createKeyByCookie(cookie, {
    name: "playground",
    scopes: ["read", "write"],
  });
  return { cookie, token };
}

describeIntegration("CORS of the public API for the docs playground", () => {
  test("a preflight from a listed origin is answered without a credential, with the methods, the headers the API reads, a max age and no credentials", async () => {
    const res = await preflight(
      "/api/v1/projects",
      DOCS,
      "authorization, content-type, idempotency-key",
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(DOCS);
    expect(res.headers.get("access-control-allow-methods")).toBe("POST");
    const allowed = (res.headers.get("access-control-allow-headers") ?? "")
      .toLowerCase()
      .split(/,\s*/);
    expect(allowed).toEqual(
      expect.arrayContaining([
        "authorization",
        "content-type",
        "idempotency-key",
      ]),
    );
    expect(Number(res.headers.get("access-control-max-age"))).toBeGreaterThan(
      0,
    );
    expect(res.headers.get("vary")).toContain("Origin");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    // NOTE: metered by the per-IP limiter like any request (`RateLimit-Limit` names the bucket).
    expect(res.headers.get("ratelimit-limit")).toBe(
      String(config.rateLimit.perMin),
    );
  });

  test("a preflight from an origin outside the list gets no CORS header at all", async () => {
    const res = await preflight("/api/v1/projects", OTHER);
    expect(res.status).not.toBe(204);
    expect(corsHeaders(res)).toEqual([]);
  });

  test("a request with a key from a listed origin is answered with its origin and the headers the playground reads, never with credentials", async () => {
    const { token } = await personWithKey("leitora");
    const read = await api("/api/v1/me", {
      headers: withBearer(token, { Origin: DOCS }),
    });
    expect(read.status).toBe(200);
    expect(read.headers.get("access-control-allow-origin")).toBe(DOCS);
    expect(read.headers.get("vary")).toContain("Origin");
    expect(read.headers.get("access-control-allow-credentials")).toBeNull();
    const exposed = (read.headers.get("access-control-expose-headers") ?? "")
      .toLowerCase()
      .split(/,\s*/);
    expect(exposed).toEqual(
      expect.arrayContaining([
        "ratelimit-limit",
        "ratelimit-remaining",
        "ratelimit-reset",
        "retry-after",
        "idempotent-replayed",
        "content-disposition",
        "x-organization-error",
        "x-organization-error-id",
      ]),
    );
    expect(read.headers.get("ratelimit-remaining")).not.toBeNull();

    const write = await json(
      "/api/v1/projects",
      "POST",
      { title: "Do playground" },
      withBearer(token, { Origin: DOCS, "Idempotency-Key": "pg-1" }),
    );
    expect(write.status).toBe(201);
    expect(write.headers.get("access-control-allow-origin")).toBe(DOCS);
    const replay = await json(
      "/api/v1/projects",
      "POST",
      { title: "Do playground" },
      withBearer(token, { Origin: DOCS, "Idempotency-Key": "pg-1" }),
    );
    expect(replay.headers.get("idempotent-replayed")).not.toBeNull();
    expect(replay.headers.get("access-control-allow-origin")).toBe(DOCS);
  });

  test("a refusal reaches the playground too: a bad key from a listed origin is a 401 the page can read", async () => {
    const res = await api("/api/v1/me", {
      headers: withBearer("fzp_nope", { Origin: DOCS }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(DOCS);
  });

  test("a request with a key from an origin outside the list still works, with no CORS header", async () => {
    const { token } = await personWithKey("fora");
    const res = await api("/api/v1/me", {
      headers: withBearer(token, { Origin: OTHER }),
    });
    expect(res.status).toBe(200);
    expect(corsHeaders(res)).toEqual([]);
  });

  test("a session cookie sent from a listed origin without a key signs nobody in, while the same cookie from the app works", async () => {
    const { cookie } = await personWithKey("sessao");
    const fromDocs = await api("/api/v1/me", {
      headers: withCookie(cookie, { Origin: DOCS }),
    });
    expect(fromDocs.status).toBe(401);
    const fromApp = await api("/api/v1/me", {
      headers: withCookie(cookie, { Origin: new URL(config.publicUrl).origin }),
    });
    expect(fromApp.status).toBe(200);
    const noOrigin = await api("/api/v1/me", { headers: withCookie(cookie) });
    expect(noOrigin.status).toBe(200);
    const sessionRoute = await api("/api/auth/me", {
      headers: withCookie(cookie, { Origin: DOCS }),
    });
    expect(((await sessionRoute.json()) as { user: unknown }).user).toBeNull();
    // NOTE: the per-person limiter reads the session the same way, so that request is counted on the
    // IP's budget, not the person's (`RateLimit-Limit` names the bucket that answered).
    expect(fromDocs.headers.get("ratelimit-limit")).toBe(
      String(config.rateLimit.perMin),
    );
    expect(noOrigin.headers.get("ratelimit-limit")).toBe(
      String(config.rateLimit.userPerMin),
    );
  });

  test("the session, sign-in, OAuth and MCP routes answer no CORS, preflight or not", async () => {
    for (const path of [
      "/api/auth/me",
      "/api/auth/login",
      "/api/mcp",
      "/api/mcp/oauth/token",
      "/.well-known/oauth-authorization-server",
    ]) {
      const pre = await preflight(path, DOCS);
      expect({ path, cors: corsHeaders(pre) }).toEqual({ path, cors: [] });
      const plain = await api(path, { headers: { Origin: DOCS } });
      expect({ path, cors: corsHeaders(plain) }).toEqual({ path, cors: [] });
    }
  });

  test("an empty list turns CORS off, and the cookie from that origin is no longer singled out", async () => {
    config.apiCorsOrigins = [];
    const { token, cookie } = await personWithKey("vazia");
    const pre = await preflight("/api/v1/projects", DOCS);
    expect(corsHeaders(pre)).toEqual([]);
    const read = await api("/api/v1/me", {
      headers: withBearer(token, { Origin: DOCS }),
    });
    expect(read.status).toBe(200);
    expect(corsHeaders(read)).toEqual([]);
    const byCookie = await api("/api/v1/me", {
      headers: withCookie(cookie, { Origin: DOCS }),
    });
    expect(byCookie.status).toBe(200);
  });

  test("every answer under /api/v1 varies by Origin, so a response cached without CORS is never reused for a listed origin", async () => {
    const { token } = await personWithKey("cache");
    for (const headers of [
      withBearer(token),
      withBearer(token, { Origin: OTHER }),
      withBearer(token, { Origin: DOCS }),
    ]) {
      const res = await api("/api/v1/me", { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("vary")).toContain("Origin");
    }
  });

  test("the session routes under /api/v1 answer no CORS to a listed origin, preflight or not, and its cookie does not sign in there either", async () => {
    const { cookie } = await personWithKey("sessaov1");
    for (const [path, method] of [
      ["/api/v1/agents", "GET"],
      ["/api/v1/agents", "POST"],
      ["/api/v1/me/push", "GET"],
      ["/api/v1/me/api-keys", "GET"],
    ] as const) {
      const pre = await preflight(path, DOCS, "authorization", method);
      expect({
        path,
        method,
        status: pre.status,
        cors: corsHeaders(pre),
      }).toEqual({ path, method, status: 404, cors: [] });
    }
    const anonymous = await api("/api/v1/agents", {
      headers: { Origin: DOCS },
    });
    expect(anonymous.status).toBe(401);
    expect(corsHeaders(anonymous)).toEqual([]);
    const byCookie = await api("/api/v1/agents", {
      headers: withCookie(cookie, { Origin: DOCS }),
    });
    expect(byCookie.status).toBe(401);
    expect(corsHeaders(byCookie)).toEqual([]);
    const fromApp = await api("/api/v1/agents", {
      headers: withCookie(cookie),
    });
    expect(fromApp.status).toBe(200);
  });

  test("a key route still answers its preflight and its refusal, so the playground reads the 401", async () => {
    const pre = await preflight(
      "/api/v1/tasks/1",
      DOCS,
      "authorization",
      "GET",
    );
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe(DOCS);
    const anonymous = await api("/api/v1/me", { headers: { Origin: DOCS } });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("access-control-allow-origin")).toBe(DOCS);
  });

  test("a preflight allows only the method asked about, never another one the same path keeps for a session", async () => {
    const read = await preflight(
      "/api/v1/organization",
      DOCS,
      "authorization",
      "GET",
    );
    expect(read.status).toBe(204);
    expect(read.headers.get("access-control-allow-methods")).toBe("GET");
    const write = await preflight(
      "/api/v1/organization",
      DOCS,
      "authorization, content-type",
      "PATCH",
    );
    expect(write.status).toBe(404);
    expect(corsHeaders(write)).toEqual([]);
  });
});
