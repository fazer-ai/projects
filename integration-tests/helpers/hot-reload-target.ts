import { afterEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";

// NOTE: fazer-ai/projects#1254, from fullstack-master#769 and #839 (docs/hot-reload.md). Run on its own
// process by integration-tests/hot-reload-pools.test.ts, never inside the suite's: the evaluations below
// take over the process-wide reload slots of the canonical modules. `bun --hot` evaluates every module
// again in the same process on each change. Importing a module with a new query string is the same
// thing for that one module: a second evaluation, with the rest of the graph kept. Each case evaluates
// the owner twice and asserts the second evaluation left only its own pool or timer open.

type Timer = ReturnType<typeof setInterval>;

// NOTE: each import names its module literally, so the commit hook's test selection can follow it.
let run = 0;
const q = () => `${Date.now()}-${++run}`;

const sessionsOf = async (pid: number) => {
  const rows = await prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ${pid}`;
  return rows[0]?.n ?? 0;
};

// NOTE: a released pool ends its sessions a moment after the release is called (after the drain, set
// short by the parent), not inside it. The window stays under node-postgres' own idle timeout (10 s),
// past which a pool nobody uses closes its idle sessions by itself and the case would pass without the
// release.
const settle = (read: () => Promise<number>, want: number) =>
  until(`${want} sessions`, async () => (await read()) === want, {
    deadlineMs: 5_000,
  }).then(
    () => want,
    () => read(),
  );

// NOTE: counts only the intervals created while a case runs, so a module that a first import loads
// along the way does not count as the owner's.
const realSet = globalThis.setInterval;
const realClear = globalThis.clearInterval;
let live = new Set<Timer>();
const watchIntervals = () => {
  live = new Set();
  globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
    const t = realSet(...args);
    live.add(t);
    return t;
  }) as typeof setInterval;
  globalThis.clearInterval = ((t?: Timer) => {
    if (t) live.delete(t);
    realClear(t);
  }) as typeof clearInterval;
};

afterEach(() => {
  globalThis.setInterval = realSet;
  globalThis.clearInterval = realClear;
  for (const t of live) realClear(t);
  live = new Set();
});

const ORG = 12540n;

describeIntegration("a module evaluated again by bun --hot", () => {
  test("the app's pool of the previous evaluation is closed, not left open behind the new one", async () => {
    type Mod = { default: typeof prisma };
    const first = ((await import(`@/api/lib/prisma?hot=${q()}`)) as Mod)
      .default;
    const [a] = await first.$queryRaw<
      { pid: number }[]
    >`SELECT pg_backend_pid() AS pid`;
    const second = ((await import(`@/api/lib/prisma?hot=${q()}`)) as Mod)
      .default;
    try {
      const [b] = await second.$queryRaw<
        { pid: number }[]
      >`SELECT pg_backend_pid() AS pid`;
      expect(b?.pid).not.toBe(a?.pid);
      expect(await settle(() => sessionsOf(a?.pid ?? -1), 0)).toBe(0);
      // NOTE: read before `second` queries again, since Prisma would reconnect a client disconnected by
      // mistake: the replacement's own backend is still the one open.
      expect(await sessionsOf(b?.pid ?? -1)).toBe(1);
    } finally {
      await Promise.all([first.$disconnect(), second.$disconnect()]);
    }
  });

  test("the system pool of the previous evaluation is closed, not left open behind the new one", async () => {
    type Mod = typeof import("@/api/lib/system-prisma");
    const first = (await import(`@/api/lib/system-prisma?hot=${q()}`)) as Mod;
    const pidOf = async (mod: Mod) =>
      (
        await mod.systemPool.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid",
        )
      ).rows[0]?.pid ?? -1;
    const a = await pidOf(first);
    const second = (await import(`@/api/lib/system-prisma?hot=${q()}`)) as Mod;
    try {
      const b = await pidOf(second);
      expect(b).not.toBe(a);
      expect(await settle(() => sessionsOf(a), 0)).toBe(0);
      expect(await sessionsOf(b)).toBe(1);
    } finally {
      await Promise.all([
        first.default.$disconnect().catch(() => {}),
        second.default.$disconnect(),
      ]);
    }
  });

  test("the presence tick of the previous evaluation stops, and the new one ticks for the sockets that survived", async () => {
    type Mod = typeof import("@/api/features/realtime/realtime.service");
    // NOTE: before the first import, since the slot keeps the `clearInterval` it was given then.
    watchIntervals();
    const first = (await import(
      `@/api/features/realtime/realtime.service?hot=${q()}`
    )) as Mod;
    expect(first.tryAttachUser(ORG, 7690001n)).toBe(true);
    const [before] = [...live];
    expect(live.size).toBe(1);
    const second = (await import(
      `@/api/features/realtime/realtime.service?hot=${q()}`
    )) as Mod;
    // NOTE: the server and its sockets survive a reload: the user is still counted, in the
    // organization's snapshot too, and one ticker runs for them, not the old one.
    expect(second.currentUserCount()).toBe(1);
    expect(second.presenceSnapshot(ORG).userCount).toBe(1);
    expect(live.size).toBe(1);
    expect(live.has(before as Timer)).toBe(false);
    expect(second.tryAttachUser(ORG, 7690002n)).toBe(true);
    expect(second.currentUserCount()).toBe(2);
    expect(live.size).toBe(1);
    second.detachUser(ORG, 7690002n);
    // NOTE: the socket opened before the reload closes through the old evaluation's close hook, and
    // that stops the ticker that runs now.
    first.detachUser(ORG, 7690001n);
    expect(second.currentUserCount()).toBe(0);
    expect(second.presenceSnapshot(ORG).userCount).toBe(0);
    expect(live.size).toBe(0);
    // NOTE: and the next first attach starts a ticker again.
    expect(second.tryAttachUser(ORG, 7690003n)).toBe(true);
    expect(live.size).toBe(1);
    second.detachUser(ORG, 7690003n);
    expect(live.size).toBe(0);
  });

  test("a first attach through the previous evaluation, after a reload with nobody attached, starts a ticker that runs", async () => {
    type Mod = typeof import("@/api/features/realtime/realtime.service");
    watchIntervals();
    const first = (await import(
      `@/api/features/realtime/realtime.service?hot=${q()}`
    )) as Mod;
    const second = (await import(
      `@/api/features/realtime/realtime.service?hot=${q()}`
    )) as Mod;
    expect(second.currentUserCount()).toBe(0);
    expect(live.size).toBe(0);
    // NOTE: an upgrade that began before the reload opens through the old evaluation's hook.
    expect(first.tryAttachUser(ORG, 8390001n)).toBe(true);
    expect(second.currentUserCount()).toBe(1);
    expect(live.size).toBe(1);
    // NOTE: a later attach, through the current evaluation, finds that ticker and makes no other one.
    expect(second.tryAttachUser(ORG, 8390002n)).toBe(true);
    expect(live.size).toBe(1);
    second.detachUser(ORG, 8390002n);
    first.detachUser(ORG, 8390001n);
    expect(second.currentUserCount()).toBe(0);
    expect(live.size).toBe(0);
  });

  test("a socket registered before the reload is closed by the new evaluation when its session is revoked", async () => {
    type Mod = typeof import("@/api/features/realtime/realtime.service");
    const first = (await import(
      `@/api/features/realtime/realtime.service?hot=${q()}`
    )) as Mod;
    const closed: number[] = [];
    first.registerUserSocket(12540001n, "s1", (code) => closed.push(code), ORG);
    const second = (await import(
      `@/api/features/realtime/realtime.service?hot=${q()}`
    )) as Mod;
    try {
      expect(second.socketUserIds()).toContain(12540001n);
      expect(second.socketOrganizationIds()).toContain(ORG);
      // NOTE: a password reset after the reload goes through the new evaluation, and must still reach
      // the socket the old one registered.
      expect(second.closeUserSockets(12540001n)).toBe(1);
      expect(closed).toHaveLength(1);
    } finally {
      first.unregisterUserSocket(12540001n, "s1");
    }
    expect(second.socketUserIds()).not.toContain(12540001n);
  });

  test("the session sweep of the previous evaluation stops, and the new one sweeps the sockets that survived", async () => {
    type Service = typeof import("@/api/features/realtime/realtime.service");
    type Controller =
      typeof import("@/api/features/realtime/realtime.controller");
    const service = (await import(
      "@/api/features/realtime/realtime.service"
    )) as Service;
    // NOTE: loaded once before the case, so the modules it pulls in for the first time do not count.
    await import("@/api/features/realtime/realtime.controller");
    service.registerUserSocket(12540002n, "s2", () => {}, ORG);
    try {
      watchIntervals();
      const first = (await import(
        `@/api/features/realtime/realtime.controller?hot=${q()}`
      )) as Controller;
      // NOTE: a socket that is already open needs its sweep from the evaluation that loads now.
      expect(live.size).toBe(1);
      const [before] = [...live];
      const second = (await import(
        `@/api/features/realtime/realtime.controller?hot=${q()}`
      )) as Controller;
      expect(live.size).toBe(1);
      expect(live.has(before as Timer)).toBe(false);
      // NOTE: an open hook of the old evaluation finds the sweep that runs now and makes no other one.
      first.ensureSuspensionSweep();
      expect(live.size).toBe(1);
      second.stopSuspensionSweepForTests();
      expect(live.size).toBe(0);
      // NOTE: and through the old evaluation, after a stop, the sweep starts again through the current one.
      first.ensureSuspensionSweep();
      expect(live.size).toBe(1);
      second.ensureSuspensionSweep();
      expect(live.size).toBe(1);
      first.stopSuspensionSweepForTests();
      expect(live.size).toBe(0);
    } finally {
      service.unregisterUserSocket(12540002n, "s2");
    }
  });
});
