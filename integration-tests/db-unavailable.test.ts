import { expect, test } from "bun:test";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { handleApiError } from "@/api/lib/error-handler";
import { isTransientDatabaseError } from "@/api/lib/errors";
import { describeIntegration } from "@/tests/utils/integration-db";
import { toolError } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createTask, inboxOf, patchTask } from "./helpers/tasks";

// NOTE: fazer-ai/projects#38 with a real lost connection, not an injected error: a write past the
// auth lookup waits on a lock another session holds on "tasks", and the backend serving it is
// terminated while it waits. That is what a restart or a failover of Postgres does to a query in
// flight, and the error reaches the transport exactly as Prisma and the pg driver shape it.
// Both transports must answer it as briefly unavailable (503, `unavailable`), never as a 500.
const url = process.env.DATABASE_URL ?? "";
const client = () =>
  new PrismaClient({
    adapter: new PrismaPg({ connectionString: url, max: 1 }),
  });

async function withLostConnection<T>(write: () => Promise<T>): Promise<T> {
  const locker = client();
  const killer = client();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked = () => {};
  const isLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const lock = locker.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "tasks" IN ACCESS EXCLUSIVE MODE');
      locked();
      await held;
    },
    { timeout: 20_000 },
  );
  try {
    await isLocked;
    const pending = write();
    const deadline = Date.now() + 5_000;
    let killed = 0;
    while (killed === 0 && Date.now() < deadline) {
      const waiting = await killer.$queryRawUnsafe<Array<{ pid: number }>>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
      );
      for (const { pid } of waiting) {
        await killer.$executeRawUnsafe(`SELECT pg_terminate_backend(${pid})`);
        killed += 1;
      }
      if (killed === 0) await Bun.sleep(20);
    }
    expect(killed).toBeGreaterThan(0);
    return await pending;
  } finally {
    release();
    await lock.catch(() => {});
    await locker.$disconnect();
    await killer.$disconnect();
  }
}

async function someone() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const cookie = await sessionCookieFor(gabriel);
  const asGabriel = withCookie(cookie);
  const task = await createTask(asGabriel, {
    title: "Tarefa",
    projectId: await inboxOf(asGabriel),
  });
  return { cookie, asGabriel, task };
}

describeIntegration("a database connection lost past the auth lookup", () => {
  test("a REST write answers 503 in the documented shape, not a 500", async () => {
    const { asGabriel, task } = await someone();
    const res = await withLostConnection(() =>
      patchTask(asGabriel, task.id, { title: "Outra" }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    // NOTE: the pool drops the dead connection, so the next write goes through.
    expect(
      (await patchTask(asGabriel, task.id, { title: "Outra" })).status,
    ).toBe(200);
  });

  test("an MCP write answers unavailable, not internal", async () => {
    const { cookie, task } = await someone();
    const { token } = await createKeyByCookie(cookie, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const refused = await withLostConnection(() =>
      toolError(token, "task_update", { taskId: task.id, title: "Outra" }),
    );
    expect(refused.code).toBe("unavailable");
  });

  test("a raw query whose socket is reset is transient, and REST answers it 503", async () => {
    // NOTE: #152 r1. A socket failure carries no SQLSTATE: the adapter names it by kind alone, and a
    // raw query (`ancestorChainRaw` and the like) raises it as P2010. The reset is a real RST, from a
    // TCP proxy in front of Postgres that terminates its sockets while the query runs.
    const target = new URL(url);
    type Pipe = { up?: import("bun").Socket; pending: Uint8Array[] };
    const open = new Set<import("bun").Socket<Pipe>>();
    const proxy = Bun.listen<Pipe>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        async open(socket) {
          socket.data = { pending: [] };
          open.add(socket);
          const up = await Bun.connect({
            hostname: target.hostname,
            port: Number(target.port || 5432),
            socket: {
              data: (_up, chunk) => {
                socket.write(chunk);
              },
              close: () => {
                socket.end();
              },
              error: () => {
                socket.end();
              },
            },
          });
          socket.data.up = up;
          for (const chunk of socket.data.pending) up.write(chunk);
          socket.data.pending = [];
        },
        data(socket, chunk) {
          if (socket.data.up) socket.data.up.write(chunk);
          else socket.data.pending.push(new Uint8Array(chunk));
        },
        close(socket) {
          socket.data.up?.end();
          open.delete(socket);
        },
      },
    });
    const viaProxy = new URL(url);
    viaProxy.hostname = "127.0.0.1";
    viaProxy.port = String(proxy.port);
    const reset = new PrismaClient({
      adapter: new PrismaPg({ connectionString: viaProxy.toString(), max: 1 }),
    });
    const watcher = client();
    const sleeping = () =>
      watcher.$queryRawUnsafe<Array<{ pid: number }>>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND state = 'active'
           AND query = 'SELECT pg_sleep(30)' AND pid <> pg_backend_pid()`,
      );
    try {
      await reset.$queryRawUnsafe("SELECT 1");
      const failed = reset.$executeRawUnsafe("SELECT pg_sleep(30)").then(
        () => null,
        (error: unknown) => error,
      );
      // NOTE: reset once the query is running on the server, whatever the machine's speed.
      while ((await sleeping()).length === 0) await Bun.sleep(10);
      for (const socket of open) socket.terminate();
      const error = await failed;
      for (const { pid } of await sleeping())
        await watcher.$executeRawUnsafe(`SELECT pg_terminate_backend(${pid})`);
      expect(error).toMatchObject({
        code: "P2010",
        meta: { driverAdapterError: { cause: { kind: "ConnectionClosed" } } },
      });
      expect(isTransientDatabaseError(error)).toBe(true);
      expect(
        handleApiError({ path: "/api/v1/projects/1", error, code: "UNKNOWN" })
          ?.status,
      ).toBe(503);
    } finally {
      await reset.$disconnect().catch(() => {});
      await watcher.$disconnect();
      proxy.stop(true);
    }
  });

  test("P2028 is transient only for a transaction that could not start in time", async () => {
    // NOTE: #152 r1. P2028 is Prisma's generic transaction API error; an expired or already closed
    // transaction is a bug of ours and stays a 500.
    const busy = client();
    try {
      // NOTE: the pool has one connection. The first transaction says when it holds it and keeps
      // it until the second has given up, so the order does not depend on the machine's speed.
      let holding = () => {};
      const held = new Promise<void>((resolve) => {
        holding = resolve;
      });
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const hold = busy.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe("SELECT 1");
          holding();
          await released;
        },
        { timeout: 20_000 },
      );
      await held;
      const startTimeout = await busy
        .$transaction(async (tx) => tx.user.count(), { maxWait: 100 })
        .then(
          () => null,
          (error: unknown) => error,
        );
      release();
      await hold;
      expect(startTimeout).toMatchObject({ code: "P2028" });
      expect(isTransientDatabaseError(startTimeout)).toBe(true);

      // NOTE: the transaction's budget is 100 ms and its own query takes 400: a slower machine only
      // makes it later, never on time.
      const expired = await busy
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe("SELECT pg_sleep(0.4)");
            await tx.user.count();
          },
          { timeout: 100 },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(expired).toMatchObject({ code: "P2028" });
      expect(isTransientDatabaseError(expired)).toBe(false);

      let leaked: unknown;
      await busy.$transaction(async (tx) => {
        leaked = tx;
      });
      const closed = await (leaked as PrismaClient).user.count().then(
        () => null,
        (error: unknown) => error,
      );
      expect(closed).toMatchObject({ code: "P2028" });
      expect(isTransientDatabaseError(closed)).toBe(false);
    } finally {
      await busy.$disconnect();
    }
  });

  test("a client that cannot initialize for a reason other than connectivity is not transient", () => {
    // NOTE: #152 r3. With a driver adapter, PrismaClientInitializationError is a broken client (no
    // adapter here, the same class as a missing WASM query compiler), which a retry cannot fix.
    let error: unknown;
    try {
      new PrismaClient(undefined as never);
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toMatchObject({ name: "PrismaClientInitializationError" });
    expect(isTransientDatabaseError(error)).toBe(false);
    expect(
      handleApiError({ path: "/api/v1/tasks/1", error, code: "UNKNOWN" })
        ?.status,
    ).toBe(500);
  });
});
