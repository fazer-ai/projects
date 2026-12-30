import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { Elysia, t } from "elysia";
import {
  mockApiKeyFindUnique,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { default: logger, logAccess } = await import("@/api/lib/logger");
const app = (await import("@/app")).default;
const { generateApiKeyToken } = await import(
  "@/api/features/core/api-keys/api-keys.service"
);
const { strictRateLimitMiddleware } = await import(
  "@/api/middlewares/rateLimit"
);

// fazer-ai/projects#145: the access line (`onAfterResponse` in src/app.ts) must carry the status the
// client received. An error `onError` answers with a `Response` of its own (Elysia's 404 for an
// unregistered route, the 503 for a lookup that failed) left `set.status` at 200 or 500, and the
// line said so while the client got 404 or 503. Nothing in the response shows it, hence this test.
describe("the access log line", () => {
  const info = spyOn(logger, "info");
  afterEach(() => info.mockClear());
  // NOTE: a spy is process-global; left in place it wraps `logger.info` for every file after this one.
  afterAll(() => info.mockRestore());

  const logged = async (
    method: string,
    path: string,
    {
      body,
      headers = {},
    }: { body?: string; headers?: Record<string, string> } = {},
  ) => {
    const url = `http://localhost${path}`;
    const res = await app.handle(
      new BunRequest(url, {
        method,
        headers: body
          ? { ...headers, "content-type": "application/json" }
          : headers,
        body,
      }),
    );
    // NOTE: `onAfterResponse` runs after `handle()` resolves.
    await Bun.sleep(10);
    const line = info.mock.calls.find(
      (call) =>
        call[1] === "%s %s [%s]" && call[2] === method && call[3] === url,
    );
    return { client: res.status, logged: line?.[4] };
  };

  test("an unregistered /api route logs the 404 the client got, whatever the method", async () => {
    for (const method of ["POST", "PUT", "DELETE", "GET"]) {
      expect(await logged(method, "/api/auth/rota-que-nao-existe")).toEqual({
        client: 404,
        logged: 404,
      });
    }
  });

  test("an unregistered path outside /api logs its 404 too", async () => {
    expect(await logged("DELETE", "/nao-e-api")).toEqual({
      client: 404,
      logged: 404,
    });
  });

  test("an error onError answers with another status than Elysia's logs the one the client got", async () => {
    // NOTE: a Bearer lookup that fails is a ServiceUnavailableError, which Elysia counts as a 500
    // while onError answers the retryable 503.
    mockApiKeyFindUnique.mockRejectedValueOnce(new Error("connection refused"));
    expect(
      await logged("GET", "/api/v1/me", {
        headers: { Authorization: `Bearer ${generateApiKeyToken()}` },
      }),
    ).toEqual({ client: 503, logged: 503 });
  });

  // NOTE: the verifier's case on #146. With the bucket spent, a body the route cannot take is
  // counted from the limiter's own `onError`, which answers 429 while Elysia has already set
  // `set.status` to 422 (a body that fails the schema) or 400 (one that is not JSON). The app's
  // budgets are pinned out of reach in tests, so this mounts the access line in front of its own
  // strict limiter with a budget of 1.
  test("a 429 the limiter answers for a body the route cannot take logs 429, not the body's 422 or 400", async () => {
    const limited = new Elysia()
      .onAfterResponse(logAccess)
      .use(strictRateLimitMiddleware(1))
      .post("/api/auth/google", () => ({ ok: true }), {
        body: t.Object({ credential: t.String() }),
      });
    const post = async (body: string) => {
      const url = "http://localhost/api/auth/google";
      const res = await limited.handle(
        new BunRequest(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );
      await Bun.sleep(10);
      const line = info.mock.calls.findLast(
        (call) => call[1] === "%s %s [%s]" && call[3] === url,
      );
      if (res.status === 429) {
        // NOTE: the 429 keeps the documented shape and the limiter's headers on both paths.
        expect(res.headers.get("content-type")).toContain("application/json");
        expect(await res.json()).toEqual({ error: expect.any(String) });
        expect(res.headers.get("RateLimit-Limit")).toBe("1");
        expect(res.headers.get("Retry-After")).not.toBeNull();
      }
      return { client: res.status, logged: line?.[4] };
    };
    expect(await post('{"credential":"x"}')).toEqual({
      client: 200,
      logged: 200,
    });
    expect(await post("{}")).toEqual({ client: 429, logged: 429 });
    expect(await post("{nao json")).toEqual({ client: 429, logged: 429 });
    expect(await post('{"credential":"x"}')).toEqual({
      client: 429,
      logged: 429,
    });
  });

  // NOTE: fazer-ai/projects#654 (Codex r1 on #1015). The id a bug report lists for a failed request is
  // the response's `x-request-id`, and the access line logs the same one, on a handler's answer, a
  // 404 the router answers and a refusal before the handler alike. A proxy's plain id is kept.
  test("every response carries an x-request-id, and the access line logs that same id", async () => {
    const idOf = async (
      method: string,
      path: string,
      headers: Record<string, string> = {},
    ) => {
      const url = `http://localhost${path}`;
      const res = await app.handle(new BunRequest(url, { method, headers }));
      await Bun.sleep(10);
      const line = info.mock.calls.findLast(
        (call) =>
          call[1] === "%s %s [%s]" && call[2] === method && call[3] === url,
      );
      return {
        sent: res.headers.get("x-request-id"),
        logged: (line?.[0] as { requestId?: string } | undefined)?.requestId,
      };
    };
    for (const [method, path] of [
      ["GET", "/api/auth/me"],
      ["GET", "/api/auth/rota-que-nao-existe"],
      ["GET", "/api/v1/tasks"],
    ] as const) {
      const { sent, logged: inLog } = await idOf(method, path);
      expect(sent).toMatch(/^[0-9a-f-]{36}$/);
      expect(inLog).toBe(sent as string);
    }
    const first = await idOf("GET", "/api/auth/me");
    const second = await idOf("GET", "/api/auth/me");
    expect(second.sent).not.toBe(first.sent);
    expect(
      (await idOf("GET", "/api/auth/me", { "x-request-id": "proxy-1234-abcd" }))
        .sent,
    ).toBe("proxy-1234-abcd");
    // NOTE: Codex r2 on #1015. Longer than a report's request id may be is replaced, or a report
    // listing that failed request would be refused.
    const long = await idOf("GET", "/api/auth/me", {
      "x-request-id": "a".repeat(101),
    });
    expect(long.sent).toMatch(/^[0-9a-f-]{36}$/);
    expect(
      (await idOf("GET", "/api/auth/me", { "x-request-id": "b".repeat(100) }))
        .sent,
    ).toBe("b".repeat(100));
    const forged = await idOf("GET", "/api/auth/me", {
      "x-request-id": "bad id {forged}",
    });
    expect(forged.sent).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("a body that is not JSON logs its 400, and an ordinary answer its own status", async () => {
    expect(
      await logged("POST", "/api/auth/google", { body: '{"credential": ' }),
    ).toEqual({ client: 400, logged: 400 });
    expect(await logged("GET", "/api/auth/me")).toEqual({
      client: 200,
      logged: 200,
    });
  });

  // NOTE: fazer-ai/projects#650. An invite's token is the invite (the database keeps only its hash),
  // and it rides in the API's path, in the page's and in a sign-in page's `?redirect=`: no line the
  // request writes, the access line or an error's, carries it (Codex r3 on #798).
  test("an invite's token is never written down, in its path or a redirect", async () => {
    const token = `${"k".repeat(20)}_${"Q".repeat(22)}`;
    const warn = spyOn(logger, "warn");
    const error = spyOn(logger, "error").mockImplementation(
      (() => {}) as never,
    );
    try {
      for (const path of [
        `/api/auth/invites/${token}`,
        `/login?redirect=${encodeURIComponent(`/convite/${token}`)}`,
        `/convite/${token}`,
      ]) {
        await app.handle(new BunRequest(`http://localhost${path}`));
      }
      await Bun.sleep(10);
      const written = [
        ...info.mock.calls,
        ...warn.mock.calls,
        ...error.mock.calls,
      ]
        .flat()
        .map((arg) => (arg instanceof Error ? arg.message : String(arg)));
      expect(
        written.some((line) => line.includes("/api/auth/invites/[token]")),
      ).toBe(true);
      expect(written.filter((line) => line.includes(token))).toEqual([]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  // NOTE: fazer-ai/projects#1217 (template #526). Every query value stays out of the access line,
  // not only a list of names: the line keeps the route and each parameter's name.
  test("a value in the query never reaches the access line, whatever its name", async () => {
    const sentinel = `marcador-que-nao-pode-aparecer-${"q".repeat(12)}`;
    await app.handle(
      new BunRequest(
        `http://localhost/api/v1/tasks?search=${sentinel}&code=${encodeURIComponent(sentinel)}&search=2`,
      ),
    );
    await Bun.sleep(10);
    const lines = info.mock.calls
      .filter((call) => call[1] === "%s %s [%s]")
      .map((call) => String(call[3]));
    expect(lines).toEqual(["http://localhost/api/v1/tasks?search=…&code=…"]);
  });
});
