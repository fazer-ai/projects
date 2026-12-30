import { describe, expect, spyOn, test } from "bun:test";
import { PrismaClientKnownRequestError } from "@prisma/client/runtime/client";
import { t, ValidationError } from "elysia";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { SeatLimitError } = await import("@/api/features/plans/seats");
const { handleApiError } = await import("@/api/lib/error-handler");
const { ProEditionError } = await import("@/api/lib/errors");
const app = (await import("@/app")).default;

// The OpenAPI spec documents every /api error as `{ error: string }` (src/api/lib/openapi.ts), and
// the client reads that field. onError is the one place that can break the promise, since it answers
// for errors no route handler saw.
describe("onError body shape", () => {
  test("an unknown /api path answers JSON, not text", async () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await app.handle(
        new Request("http://localhost/api/nope", { method }),
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ error: "Not Found" });
    }
  });

  test("a non-API path keeps plain text, so the SPA 404 is unchanged", async () => {
    // NOTE: A GET would be answered by the /* SPA catch-all before onError sees it, so this probes a
    // method the catch-all does not register.
    const res = await app.handle(
      new Request("http://localhost/nao-e-api", { method: "DELETE" }),
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).not.toContain("application/json");
    expect(await res.text()).toBe("Not Found");
  });

  test("a body that is not JSON answers the documented shape, not Elysia's plain text", async () => {
    const res = await app.handle(
      new Request("http://localhost/api/auth/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"credential": ',
      }),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ error: "Malformed request body" });
  });

  // Regression, and the reason this one matters most: a plain `throw new Error(...)` reports as
  // UNKNOWN, which used to fall through to Elysia's default and answer plain text carrying
  // `error.message` verbatim — in production too, because the env check lived in a branch a generic
  // Error never reached. Whatever a dependency put in a message went to the caller.
  //
  // Called directly rather than through a probe route: Elysia compiles its router on first use, so
  // a route added to the shared `@/app` instance is only reachable if this file happens to run
  // before every other one that calls `handle()` — the order-dependent trap docs/testing.md is
  // about. The routed cases above still go through the real app.
  test("a generic throw is a 500 in the documented shape", async () => {
    const res = handleApiError({
      path: "/api/anything",
      error: new Error("connect ECONNREFUSED user:hunter2@10.0.0.5:5432"),
      code: "UNKNOWN",
    });
    expect(res).toBeInstanceOf(Response);
    expect(res?.status).toBe(500);
    expect(res?.headers.get("content-type")).toContain("application/json");
    const body = (await res?.json()) as { error: string };
    expect(Object.keys(body)).toEqual(["error"]);
  });

  test("a database lost past the auth lookup is a 503 that does not carry the driver's message", async () => {
    // NOTE: fazer-ai/projects#38. The shape a domain service raises when Postgres terminates the
    // query in flight (a restart, a failover), measured on Prisma 7 with @prisma/adapter-pg.
    const res = handleApiError({
      path: "/api/v1/tasks/1",
      error: new PrismaClientKnownRequestError(
        "Database error. Code: `57P01`. Message: `terminating connection` on 10.0.0.5",
        {
          code: "P2039",
          clientVersion: "7.10.0",
          meta: {
            driverAdapterError: {
              cause: { originalCode: "57P01", kind: "postgres", code: "57P01" },
            },
          },
        },
      ),
      code: "UNKNOWN",
    });
    expect(res?.status).toBe(503);
    const body = (await res?.json()) as { error: string };
    expect(Object.keys(body)).toEqual(["error"]);
    expect(body.error).not.toContain("10.0.0.5");
  });

  // NOTE: fazer-ai/projects#695. A full organization: the plan and its seats travel with the sentence,
  // so a screen can say what the limit is.
  test("a person added past the plan's seats is a 409 seat_limit with the plan and the number", async () => {
    const res = handleApiError({
      path: "/api/v1/anything",
      error: new SeatLimitError("free", 2, 2, 0),
      code: "UNKNOWN",
    });
    expect(res?.status).toBe(409);
    expect(await res?.json()).toEqual({
      error: expect.any(String),
      code: "seat_limit",
      plan: "free",
      seats: 2,
    });
  });

  test("a feature the edition does not carry is a 403 that says so", async () => {
    const res = handleApiError({
      path: "/api/v1/anything",
      error: new ProEditionError(),
      code: "UNKNOWN",
    });
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({
      error: "Available in the Pro edition",
    });
  });

  test("a deliberate status() response is left for Elysia to serialize", () => {
    // NOTE: a handler calling `status(...)` reaches onError as an ElysiaCustomStatusResponse, not
    // as a thrown Error. Turning that into a 500 would break every route that answers this way.
    expect(
      handleApiError({
        path: "/api/anything",
        error: { code: 418, response: { error: "i am a teapot" } },
        code: 418,
      }),
    ).toBeUndefined();
  });

  // NOTE: A request that fails its schema is answered in the documented shape
  // (tests/api/validation-shape.test.ts); a RESPONSE that fails its own is a server fault, left to
  // Elysia as before.
  test("a response schema failure is left to Elysia", () => {
    expect(
      handleApiError({
        path: "/api/anything",
        error: new ValidationError(
          "response",
          t.Object({ ok: t.String() }),
          {},
        ),
        code: "VALIDATION",
      }),
    ).toBeUndefined();
  });
});

// NOTE: Codex r5 on #642. Elysia's report of a request that fails its schema carries `found`, the
// whole body as sent; logged as is, a sign-in with a malformed address put its password into the
// log (and Loki). The log names the field and never the values.
describe("a request that fails its schema is logged without its values", () => {
  test("a failed sign-in body leaves its password and code out of every log line", async () => {
    const logger = (await import("@/api/lib/logger")).default;
    const lines: string[] = [];
    const record =
      (level: string) =>
      (...args: unknown[]) => {
        lines.push(
          `${level} ${args.map((a) => (typeof a === "string" ? a : (JSON.stringify(a, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(a)))).join(" ")} ${args.map((a) => (a instanceof Error ? a.message : "")).join(" ")}`,
        );
      };
    const spies = (["error", "warn", "info", "debug"] as const).map((level) =>
      spyOn(logger, level).mockImplementation(record(level) as never),
    );
    try {
      const cases: Array<[string, Record<string, unknown>]> = [
        [
          "/api/auth/login",
          { email: "not-an-address", password: "sentinel-pw-1" },
        ],
        [
          "/api/auth/signup",
          { email: "x@example.com", code: "12", password: "sentinel-pw-2" },
        ],
        ["/api/auth/password/reset", { token: "", password: "sentinel-pw-3" }],
      ];
      for (const [path, body] of cases) {
        const res = await app.handle(
          new Request(`http://localhost${path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
        expect(`${path}: ${res.status}`).toBe(`${path}: 422`);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const joined = lines.join("\n");
    expect(joined).toContain("failed validation");
    expect(joined).not.toContain("sentinel-pw");
  });
});

// NOTE: fazer-ai/projects#1223, from fullstack-master#934. A path parameter is a value the request
// sent too: for a 422, the validation line and the access line name the route as registered.
describe("a request that fails its schema keeps its path values out of the log", () => {
  const ROUTE = "/api/admin/organizations/:id/suspension";
  const SENTINEL = "sentinela1223recusada";
  const VALID_ID = "918273645546372819";

  async function send(path: string, body: unknown) {
    const logger = (await import("@/api/lib/logger")).default;
    const warn = spyOn(logger, "warn");
    const info = spyOn(logger, "info");
    try {
      const res = await app.handle(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const text = await res.text();
      const id = res.headers.get("x-request-id");
      // NOTE: the access line is written after the response, so the test waits for its own one.
      let access: unknown[] | undefined;
      for (let i = 0; i < 200 && !access; i++) {
        access = info.mock.calls.find(
          (args) =>
            (args[0] as { requestId?: string } | undefined)?.requestId === id,
        );
        if (!access) await Bun.sleep(5);
      }
      return {
        status: res.status,
        text,
        warned: warn.mock.calls.map((args) => args.join(" ")).join("\n"),
        access: access?.slice(1).join(" ") ?? "",
      };
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  }

  test("a path parameter that fails is in neither the answer, the validation line nor the access line", async () => {
    const r = await send(`/api/admin/organizations/${SENTINEL}/suspension`, {
      reason: "x",
    });
    expect(r.status).toBe(422);
    expect(r.text).not.toContain(SENTINEL);
    expect(r.warned).toContain(ROUTE);
    expect(r.warned).not.toContain(SENTINEL);
    expect(r.access).toContain(ROUTE);
    expect(r.access).not.toContain(SENTINEL);
  });

  test("a trailing slash does not bring the refused value back to the validation line", async () => {
    const r = await send(`/api/admin/organizations/${SENTINEL}/suspension/`, {
      reason: "x",
    });
    expect(r.status).toBe(422);
    expect(r.warned).toContain(ROUTE);
    expect(r.warned).not.toContain(SENTINEL);
    expect(r.access).not.toContain(SENTINEL);
  });

  test("a valid path value next to a body that fails stays out of both lines", async () => {
    const r = await send(`/api/admin/organizations/${VALID_ID}/suspension`, {
      reason: 7,
    });
    expect(r.status).toBe(422);
    expect(r.warned).toContain(ROUTE);
    expect(r.warned).not.toContain(VALID_ID);
    expect(r.access).toContain(ROUTE);
    expect(r.access).not.toContain(VALID_ID);
  });

  test("an answer that is not a 422 keeps the path as sent on the access line", async () => {
    const r = await send(`/api/admin/organizations/${VALID_ID}/suspension`, {
      reason: "x",
    });
    expect(r.status).not.toBe(422);
    expect(r.access).toContain(
      `/api/admin/organizations/${VALID_ID}/suspension`,
    );
  });
});
