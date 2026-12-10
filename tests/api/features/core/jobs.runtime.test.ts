import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import config from "@/config";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();
const RUNTIME_MODULE = "@/api/features/core/jobs/jobs.runtime";
const { jobsRuntimeState, runLanes, startJobs, stopJobs } = await import(
  "@/api/features/core/jobs/jobs.runtime"
);

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// NOTE: Not a sleep: every microtask already queued runs before a setImmediate callback does.
const drainMicrotasks = () =>
  new Promise<void>((resolve) => setImmediate(resolve));

// NOTE: Counts the timers that are armed and have neither fired nor been cleared, so "a single timer
// is active" is a number and not an inference from how often something ran.
function trackTimers() {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  let armed = 0;
  globalThis.setTimeout = ((
    fn: (...args: unknown[]) => void,
    ms?: number,
    ...rest: unknown[]
  ) => {
    armed += 1;
    const handle = originalSet(() => {
      live.delete(handle);
      fn(...rest);
    }, ms);
    live.add(handle);
    return handle;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    originalClear(handle);
  }) as typeof clearTimeout;
  return {
    live,
    armed: () => armed,
    restore: () => {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
    },
  };
}

describe("runLanes", () => {
  test("a claim failure stops every lane from claiming more, without cutting off a sibling lane already running its item", async () => {
    const runStarted = signal();
    const release = signal();
    let claimCount = 0;
    const claim = async (): Promise<string | undefined> => {
      claimCount += 1;
      // NOTE: the first call hands lane 0 an item to run; the second (lane 1's) stands in for the
      // database going away mid-round.
      if (claimCount === 1) return "A";
      throw new Error("claim: database unreachable");
    };
    const ran: string[] = [];
    const run = async (item: string): Promise<void> => {
      ran.push(item);
      runStarted.resolve();
      await release.promise;
    };

    const lanes = runLanes(2, claim, run);
    await runStarted.promise;

    // NOTE: the bug this guards against: `Promise.all` rejects the instant any lane throws, without
    // waiting for the rest. If the claim failure above escaped its lane, `runLanes` would already
    // have rejected here, before lane 0 (still running "A") ever got a chance to finish.
    let settled = false;
    lanes.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await drainMicrotasks();
    expect(settled).toBe(false);
    expect(ran).toEqual(["A"]);

    release.resolve();
    await lanes;
    expect(ran).toEqual(["A"]);
    expect(claimCount).toBe(2);
  });

  test("claim() returning undefined stops every lane cleanly, once", async () => {
    let claimCount = 0;
    const claim = async (): Promise<number | undefined> => {
      claimCount += 1;
      return claimCount <= 3 ? claimCount : undefined;
    };
    const ran: number[] = [];
    await runLanes(2, claim, async (item) => {
      ran.push(item);
    });
    expect(ran.sort()).toEqual([1, 2, 3]);
  });
});

describe("jobs runtime", () => {
  const enabledBefore = config.jobs.enabled;
  let timers: ReturnType<typeof trackTimers>;

  beforeEach(() => {
    timers = trackTimers();
  });
  afterEach(() => {
    stopJobs();
    timers.restore();
    config.jobs.enabled = enabledBefore;
  });

  test("the test suite runs with JOBS_ENABLED=false, and then startJobs() arms no timer at all", () => {
    expect(process.env.JOBS_ENABLED).toBe("false");
    expect(config.jobs.enabled).toBe(false);
    let ticks = 0;
    startJobs({
      firstDelayMs: 0,
      tick: async () => {
        ticks += 1;
      },
    });
    expect(timers.armed()).toBe(0);
    expect(jobsRuntimeState().armed).toBe(false);
    expect(ticks).toBe(0);
  });

  test("two startJobs() in a row, as a hot reload does, leave one timer: the newest generation's", async () => {
    config.jobs.enabled = true;
    const calls: string[] = [];
    const aTicking = signal();
    const releaseA = signal();
    startJobs({
      firstDelayMs: 0,
      tickMs: 5,
      tick: async () => {
        calls.push("A");
        aTicking.resolve();
        await releaseA.promise;
      },
    });
    const first = jobsRuntimeState().generation;
    // NOTE: A's first tick is in flight, parked on an await. That is the window `bun --hot` hits: the
    // module is re-evaluated and started again while the old tick holds no clearable handle.
    await aTicking.promise;

    let released = false;
    let bAfterRelease = 0;
    const bTickedAfterRelease = signal();
    startJobs({
      firstDelayMs: 0,
      tickMs: 5,
      tick: async () => {
        calls.push("B");
        if (released && ++bAfterRelease === 3) bTickedAfterRelease.resolve();
      },
    });
    expect(jobsRuntimeState().generation).toBeGreaterThan(first);
    expect(timers.live.size).toBe(1);

    // NOTE: A's tick now returns into a generation that was stopped. Re-arming would put a second
    // loop beside B's, ticking with the OLD module's code.
    released = true;
    releaseA.resolve();
    await bTickedAfterRelease.promise;
    // NOTE: B's third tick resolved the signal before returning, so its loop has not armed the next
    // round yet. Draining the microtasks lets it.
    await drainMicrotasks();

    expect(calls.filter((c) => c === "A")).toHaveLength(1);
    expect(timers.live.size).toBe(1);
    stopJobs();
    await drainMicrotasks();
    expect(timers.live.size).toBe(0);
    expect(jobsRuntimeState().armed).toBe(false);
  });

  test("a reload that re-evaluates the module stops the loop the previous instance left running", async () => {
    config.jobs.enabled = true;
    // NOTE: what `bun --hot` really produces: a second instance of the module, with module-level
    // state of its own, on the same globalThis. Only the handles under `Symbol.for` connect the two.
    const reloaded = (await import(
      `${RUNTIME_MODULE}?reload=${Date.now()}`
    )) as typeof import("@/api/features/core/jobs/jobs.runtime");
    expect(reloaded.startJobs).not.toBe(startJobs);

    const calls: string[] = [];
    const oldTicking = signal();
    const releaseOld = signal();
    startJobs({
      firstDelayMs: 0,
      tickMs: 5,
      tick: async () => {
        calls.push("old");
        oldTicking.resolve();
        await releaseOld.promise;
      },
    });
    await oldTicking.promise;

    let released = false;
    let newAfterRelease = 0;
    const newTickedAfterRelease = signal();
    reloaded.startJobs({
      firstDelayMs: 0,
      tickMs: 5,
      tick: async () => {
        calls.push("new");
        if (released && ++newAfterRelease === 3) {
          newTickedAfterRelease.resolve();
        }
      },
    });
    expect(timers.live.size).toBe(1);

    released = true;
    releaseOld.resolve();
    await newTickedAfterRelease.promise;
    await drainMicrotasks();
    expect(calls.filter((c) => c === "old")).toHaveLength(1);
    expect(timers.live.size).toBe(1);

    // NOTE: and either instance stops the one loop there is.
    stopJobs();
    await drainMicrotasks();
    expect(timers.live.size).toBe(0);
    expect(reloaded.jobsRuntimeState().armed).toBe(false);
  });

  test("a tick that throws is logged and the loop arms the next one", async () => {
    config.jobs.enabled = true;
    let calls = 0;
    const second = signal();
    startJobs({
      firstDelayMs: 0,
      tickMs: 1,
      tick: async () => {
        calls += 1;
        if (calls === 1) throw new Error("database unreachable");
        second.resolve();
      },
    });
    await second.promise;
    expect(calls).toBe(2);
  });

  test("stopJobs() disarms a pending tick before it fires", () => {
    config.jobs.enabled = true;
    let ticks = 0;
    startJobs({
      firstDelayMs: 60_000,
      tick: async () => {
        ticks += 1;
      },
    });
    expect(timers.live.size).toBe(1);
    expect(jobsRuntimeState().armed).toBe(true);
    stopJobs();
    expect(timers.live.size).toBe(0);
    expect(ticks).toBe(0);
  });
});
