import { afterEach, describe, expect, test } from "bun:test";
import {
  background,
  isDraining,
  pendingBackground,
  RELEASE_TIMEOUT_MS,
  releaseAll,
  type ShutdownOptions,
  setDraining,
  shutdown,
} from "@/api/lib/shutdown";

// NOTE: the order is what keeps a rolling update from breaking requests (docs/self-hosting.md): keep serving
// while the proxy drops the container, then close the listener and let what is in flight finish,
// then cut what is left and exit before the platform's SIGKILL. The clock is virtual: `sleep` moves
// it forward without waiting, and a fake server records each call with the virtual time it happened at.
function harness(pendingFor: (sinceStopMs: number) => number) {
  let now = 0;
  const clock = {
    now: () => now,
    // NOTE: time moves when the sleep resolves, one macrotask later, so a sleep that loses a race
    // (the pool closing before RELEASE_TIMEOUT_MS) does not move the clock before the exit is logged.
    sleep: (ms: number) =>
      new Promise<void>((resolve) =>
        setImmediate(() => {
          now += ms;
          resolve();
        }),
      ),
  };
  const calls: { call: string; at: number }[] = [];
  let stoppedAt: number | null = null;
  const server = {
    stop(closeActive = false) {
      if (stoppedAt === null) stoppedAt = now;
      calls.push({ call: `stop(${closeActive})`, at: now });
      return Promise.resolve();
    },
    get pendingRequests() {
      return stoppedAt === null ? 1 : pendingFor(now - stoppedAt);
    },
  };
  const options = (
    overrides: Partial<ShutdownOptions> = {},
  ): ShutdownOptions => ({
    drainMs: 8000,
    timeoutMs: 10000,
    server: () => server,
    release: async () => {
      calls.push({ call: "release", at: now });
    },
    exit: (code) => {
      calls.push({ call: `exit(${code})`, at: now });
    },
    clock,
    ...overrides,
  });
  const at = (call: string) => calls.find((c) => c.call === call)?.at;
  return { calls, options, at };
}

afterEach(() => setDraining(false));

describe("graceful shutdown", () => {
  test("drains first: readiness turns at the signal, and the listener closes only when the drain ends", async () => {
    const { calls, options, at } = harness(() => 0);
    const done = shutdown("SIGTERM", options());
    expect(isDraining()).toBe(true);
    await done;
    expect(calls.map((c) => c.call)).toEqual([
      "stop(false)",
      "stop(true)",
      "release",
      "exit(0)",
    ]);
    expect(at("stop(false)")).toBe(8000);
  });

  test("waits for the requests in flight before cutting connections", async () => {
    const { options, at } = harness((since) => (since < 3000 ? 1 : 0));
    await shutdown("SIGTERM", options());
    expect(at("stop(true)")).toBe(8000 + 3000);
  });

  test("waits for work a request started in the background, such as an email, before releasing the pool", async () => {
    const { options, at, calls } = harness(() => 0);
    const { promise, resolve } = Promise.withResolvers<void>();
    background(promise);
    expect(pendingBackground()).toBe(1);
    const done = shutdown("SIGTERM", options());
    // NOTE: one macrotask at a time, the pace the virtual clock moves at, until the drain is over.
    const tick = () => new Promise<void>((r) => setImmediate(r));
    while (!calls.some((c) => c.call === "stop(false)")) await tick();
    expect(calls.map((c) => c.call)).toEqual(["stop(false)"]);
    resolve();
    await done;
    expect(pendingBackground()).toBe(0);
    expect(at("release")).toBeGreaterThan(8000);
    expect(at("release")).toBeLessThan(8000 + 10000);
  });

  test("a request that never ends is cut at the timeout, counted after the drain, and the process still exits 0", async () => {
    const { calls, options, at } = harness(() => 1);
    await shutdown("SIGTERM", options());
    expect(at("stop(true)")).toBe(8000 + 10000);
    expect(calls.at(-1)).toEqual({ call: "exit(0)", at: 18000 });
  });

  test("no drain and no timeout close at once", async () => {
    const { options, at } = harness(() => 1);
    await shutdown("SIGTERM", options({ drainMs: 0, timeoutMs: 0 }));
    expect(at("stop(false)")).toBe(0);
    expect(at("exit(0)")).toBe(0);
  });

  test("a pool that never closes (a query stuck on a dead database) does not keep the process from exiting", async () => {
    const { calls, options } = harness(() => 0);
    await shutdown(
      "SIGTERM",
      options({ release: () => new Promise<void>(() => {}) }),
    );
    expect(calls.at(-1)).toEqual({
      call: "exit(0)",
      at: 8000 + RELEASE_TIMEOUT_MS,
    });
  });

  test("a pool that fails to close does not keep the process from exiting", async () => {
    const { calls, options } = harness(() => 0);
    await shutdown(
      "SIGTERM",
      options({ release: () => Promise.reject(new Error("pool gone")) }),
    );
    expect(calls.at(-1)?.call).toBe("exit(0)");
  });
});

// NOTE: the release phase closes the database pool and flushes the error reports the last requests
// queued (the SDK's own exit hooks are off). One failing must not skip the other: a pool that is
// already gone still leaves reports to send, and the failure still reaches the shutdown's log.
describe("releaseAll", () => {
  test("waits for every release even when one fails, then reports the failure", async () => {
    let flushed = false;
    const result = releaseAll(
      () => Promise.reject(new Error("pool gone")),
      () =>
        new Promise<void>((resolve) =>
          setImmediate(() => {
            flushed = true;
            resolve();
          }),
        ),
    );
    await expect(result).rejects.toThrow("pool gone");
    expect(flushed).toBe(true);
  });

  test("settles only after every release has settled", async () => {
    let flushed = false;
    await releaseAll(
      async () => {},
      () =>
        new Promise<void>((resolve) =>
          setImmediate(() => {
            flushed = true;
            resolve();
          }),
        ),
    );
    expect(flushed).toBe(true);
  });
});

// NOTE: a typo in a budget must fail at boot: as NaN it would read as 0 to `setTimeout` (no drain)
// and as "already past" to the deadline, and the deploy would break requests with no error anywhere.
describe("SHUTDOWN_DRAIN_MS and SHUTDOWN_TIMEOUT_MS", () => {
  const load = async (env: Record<string, string>) => {
    const proc = Bun.spawn(
      [
        "bun",
        "--eval",
        'const c = (await import("./src/config.ts")).default; console.log(JSON.stringify(c.shutdown))',
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "development",
          MAIL_PROVIDER: "",
          // NOTE: blank, not absent: a value in the shell or in .env would otherwise be what is tested.
          SHUTDOWN_DRAIN_MS: "",
          SHUTDOWN_TIMEOUT_MS: "",
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };

  test("default to 8 s of drain and 10 s for requests in flight, and accept 0", async () => {
    expect(JSON.parse((await load({})).stdout)).toEqual({
      drainMs: 8000,
      timeoutMs: 10000,
    });
    expect(
      JSON.parse(
        (await load({ SHUTDOWN_DRAIN_MS: "0", SHUTDOWN_TIMEOUT_MS: "0" }))
          .stdout,
      ),
    ).toEqual({ drainMs: 0, timeoutMs: 0 });
  });

  test("refuse a value that is not a whole number of milliseconds", async () => {
    for (const [name, value] of [
      ["SHUTDOWN_DRAIN_MS", "abc"],
      ["SHUTDOWN_DRAIN_MS", "-1"],
      ["SHUTDOWN_TIMEOUT_MS", "2.5"],
    ] as const) {
      const { exitCode, stderr } = await load({ [name]: value });
      expect(`${name}=${value}: exit ${exitCode}`).toBe(
        `${name}=${value}: exit 1`,
      );
      expect(stderr).toContain(
        `${name} must be a whole number of milliseconds`,
      );
    }
  });
});
