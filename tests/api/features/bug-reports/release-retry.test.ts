import { expect, test } from "bun:test";
import {
  RELEASE_RECONCILE_DELAYS_MS,
  RELEASE_RETRY_DELAYS_MS,
  resolveAwaitingReleaseUntilDone,
} from "@/api/features/bug-reports/bug-reports.service";
import { eventsOf } from "@/tests/utils/error-events";

// NOTE: #524. The boot's resolution of reports awaiting this version survives a database that is down
// when the server starts: a failed attempt is tried again, waiting longer each time, until one works,
// then the sweep runs a few more times while the previous version may still be draining, and a draining
// server stops trying.

async function drive(
  failures: number,
  stopAfter = Number.POSITIVE_INFINITY,
  failure = new Error("db down"),
) {
  const versions: string[] = [];
  const waits: number[] = [];
  const tracked: Promise<unknown>[] = [];
  let pending: (() => void) | null = null;
  let draining = false;
  resolveAwaitingReleaseUntilDone("3.1.0", {
    run: async (version) => {
      versions.push(version);
      if (versions.length <= failures) throw failure;
    },
    track: (work) => tracked.push(work),
    wait: (ms, next) => {
      waits.push(ms);
      pending = next;
    },
    stopped: () => draining,
  });
  for (let step = 0; step < 20; step += 1) {
    await Promise.all(tracked);
    const next = pending as (() => void) | null;
    if (!next) break;
    pending = null;
    if (waits.length >= stopAfter) draining = true;
    next();
  }
  return { versions, waits, tracked: tracked.length };
}

test("a failed attempt is tried again, each wait longer up to the cap, until one gets through", async () => {
  const { versions, waits, tracked } = await drive(5);
  expect(versions).toEqual(Array(9).fill("3.1.0"));
  // NOTE: the last retry wait repeats once the list runs out; after the attempt that works come the
  // reconciling sweeps.
  expect(waits).toEqual([
    ...RELEASE_RETRY_DELAYS_MS,
    300_000,
    ...RELEASE_RECONCILE_DELAYS_MS,
  ]);
  // NOTE: every attempt is handed to the graceful shutdown while it runs.
  expect(tracked).toBe(9);
});

test("a sweep that works runs again while the old version may drain, then stops for good", async () => {
  expect(await drive(0)).toEqual({
    versions: Array(1 + RELEASE_RECONCILE_DELAYS_MS.length).fill("3.1.0"),
    waits: RELEASE_RECONCILE_DELAYS_MS,
    tracked: 1 + RELEASE_RECONCILE_DELAYS_MS.length,
  });
});

test("a draining server stops trying, whether retrying or reconciling", async () => {
  expect((await drive(10, 2)).versions).toHaveLength(2);
  expect((await drive(0, 1)).versions).toHaveLength(1);
});

// NOTE: fazer-ai/projects#1692. It tries again for as long as it fails, so a failure that no retry mends
// would repeat with nobody told.
test("each attempt that fails is one event, and a database briefly away is none", async () => {
  const events = await eventsOf(() => drive(2));
  expect(events.map((event) => event.tags)).toEqual([
    { path: "bug reports awaiting release" },
    { path: "bug reports awaiting release" },
  ]);
  const away = Object.assign(new Error("away"), {
    name: "PrismaClientKnownRequestError",
    code: "P1001",
  });
  expect(await eventsOf(() => drive(2, undefined, away))).toEqual([]);
});
