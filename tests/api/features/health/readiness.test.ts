import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mockQueryRaw,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

setupPrismaMock();

// NOTE: through the real app, not the controller on a bare Elysia: the 503
// comes from the app's onError, and a bare instance answers 500 instead, the
// status a rolling deploy would misread (HEALTHCHECK.md).
const app = (await import("@/app")).default;
const logger = (await import("@/api/lib/logger")).default;
const { checkDbWithin } = await import(
  "@/api/features/health/health.controller"
);

const ready = () =>
  app.handle(new Request("http://localhost/api/health/ready"));

describe("GET /api/health/ready", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("answers 200 when the database answers", async () => {
    mockQueryRaw.mockResolvedValueOnce([{ 1: 1 }]);
    const res = await ready();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready" });
  });

  test("answers 503 in the API error shape when the database fails, without its error text", async () => {
    mockQueryRaw.mockRejectedValueOnce(
      new Error("connect ECONNREFUSED postgres://u:s3cret@db:5432"),
    );
    const res = await ready();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: "Database unreachable" });
  });

  describe("logging", () => {
    let warn: ReturnType<typeof spyOn>;
    beforeEach(() => {
      warn = spyOn(logger, "warn");
    });
    afterEach(() => {
      warn.mockRestore();
    });

    test("keeps the database's reason in the log when it answers 503", async () => {
      mockQueryRaw.mockRejectedValueOnce(
        new Error("password authentication failed"),
      );
      const res = await ready();
      expect(res.status).toBe(503);
      expect(warn).toHaveBeenCalledWith(
        { reason: expect.stringContaining("password authentication failed") },
        "Readiness probe failed",
      );
    });
  });

  test("/api/health answers 200 degraded in bounded time while the database never answers", async () => {
    // NOTE: one real wait of DB_PROBE_TIMEOUT_MS (2 s): the route reads the
    // constant, and a frozen database is exactly a query that never settles.
    mockQueryRaw.mockReturnValueOnce(new Promise(() => {}));
    const res = await app.handle(new Request("http://localhost/api/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: "degraded",
      db: { ok: false, error: "no answer within 2000 ms" },
    });
  });

  test("leaves /api/health at 200 degraded when the database fails", async () => {
    mockQueryRaw.mockRejectedValueOnce(new Error("down"));
    const res = await app.handle(new Request("http://localhost/api/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "degraded" });
  });
});

describe("checkDbWithin", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("stops waiting on a database that never answers", async () => {
    mockQueryRaw.mockReturnValueOnce(new Promise(() => {}));
    expect(await checkDbWithin(20)).toEqual({
      ok: false,
      error: "no answer within 20 ms",
    });
  });

  test("passes an answer that arrives in time", async () => {
    mockQueryRaw.mockResolvedValueOnce([{ 1: 1 }]);
    expect(await checkDbWithin(1000)).toEqual({ ok: true });
  });
});

// NOTE: a stop signal arrived (src/api/lib/shutdown.ts): the process still serves, and a proxy that
// routes on health must stop sending it requests before its listener closes (docs/self-hosting.md).
const { setDraining } = await import("@/api/lib/shutdown");
describe("GET /api/health/ready while shutting down", () => {
  afterEach(() => setDraining(false));

  test("answers 503 even with the database answering, and liveness still answers 200", async () => {
    resetPrismaMocks();
    mockQueryRaw.mockResolvedValue([{ 1: 1 }]);
    setDraining(true);
    const res = await ready();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Shutting down" });
    const live = await app.handle(new Request("http://localhost/api/health"));
    expect(live.status).toBe(200);
  });

  test("answers 503 when the signal arrives while the database probe is still waiting", async () => {
    resetPrismaMocks();
    const { promise, resolve: answer } =
      Promise.withResolvers<Record<string, number>[]>();
    mockQueryRaw.mockReturnValueOnce(promise);
    const pending = ready();
    // NOTE: the signal lands only once the probe is waiting on the database, past the first check.
    while (mockQueryRaw.mock.calls.length === 0)
      await new Promise<void>((r) => setImmediate(r));
    setDraining(true);
    answer([{ 1: 1 }]);
    expect((await pending).status).toBe(503);
  });
});
