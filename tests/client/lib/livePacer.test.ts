import { describe, expect, test } from "bun:test";
import {
  createPacer,
  LIVE_MAX_HOLD_MS,
  LIVE_PACE,
  rateLimitedHoldMs,
  rateLimitResetMs,
} from "@/client/lib/livePacer";
import { DEFAULT_USER_RATE_LIMIT_PER_MIN } from "@/config";

// NOTE: fazer-ai/projects#288. The pacer's accounting on a clock the test owns: the bucket, the one
// run in flight with one trailing, and the hold a 429 sets. Nothing here waits on time: a run that
// would have to wait is armed for longer than the test lives, and disposed.

const FOREVER = 3_600_000;

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("createPacer", () => {
  test("starts at once while the bucket holds a token, and no further until it refills", async () => {
    let clock = 0;
    let started = 0;
    const pacer = createPacer(
      async () => void started++,
      { burst: 2, refillMs: FOREVER, rateLimitedMs: 1000 },
      () => clock,
    );
    await pacer.request();
    await pacer.request();
    expect(started).toBe(2);
    const third = pacer.request();
    await flush();
    expect(started).toBe(2);
    expect(pacer.pending()).toBe(true);
    clock += FOREVER;
    pacer.dispose();
    await third;
    expect(started).toBe(2);
  });

  test("asks while a run is in flight share one trailing run, which starts once it settled", async () => {
    let started = 0;
    let release = () => {};
    const pacer = createPacer(
      () => {
        started += 1;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      { burst: 100, refillMs: 1, rateLimitedMs: 1000 },
      () => 0,
    );
    const first = pacer.request();
    await flush();
    expect(started).toBe(1);
    const later = [pacer.request(), pacer.request(), pacer.request()];
    await flush();
    expect(started).toBe(1);
    release();
    await first;
    await flush();
    expect(started).toBe(2);
    release();
    await Promise.all(later);
    expect(started).toBe(2);
  });

  test("a hold keeps every run from starting, the asks in it waiting as one", async () => {
    let started = 0;
    const pacer = createPacer(
      async () => void started++,
      { burst: 100, refillMs: 1, rateLimitedMs: 1000 },
      () => 0,
    );
    pacer.hold(FOREVER);
    void pacer.request();
    void pacer.request();
    await flush();
    expect(started).toBe(0);
    expect(pacer.pending()).toBe(true);
    pacer.dispose();
  });
});

describe("rateLimitedHoldMs", () => {
  test("reads the reset the limiter sent, bounded by its window, and falls back when there is none", () => {
    expect(rateLimitedHoldMs(new Headers({ "RateLimit-Reset": "12" }), 7)).toBe(
      12_000,
    );
    expect(rateLimitedHoldMs(new Headers({ "Retry-After": "3" }), 7)).toBe(
      3000,
    );
    expect(
      rateLimitedHoldMs(new Headers({ "RateLimit-Reset": "900" }), 7),
    ).toBe(LIVE_MAX_HOLD_MS);
    expect(rateLimitedHoldMs(new Headers({ "RateLimit-Reset": "x" }), 7)).toBe(
      7,
    );
    expect(rateLimitedHoldMs(new Headers(), 7)).toBe(7);
    expect(rateLimitedHoldMs(undefined, 7)).toBe(7);
    // NOTE: a zero is a reset named, which holds nothing (Codex r2 on #1006).
    expect(rateLimitedHoldMs(new Headers({ "RateLimit-Reset": "0" }), 7)).toBe(
      0,
    );
  });
});

// NOTE: fazer-ai/projects#1002 (Codex r1 on #1006). The reset an answer named, zero included (the
// window ended as the limiter answered), apart from none at all.
describe("rateLimitResetMs", () => {
  test("a zero is a reset named, an empty or broken header none", () => {
    expect(rateLimitResetMs(new Headers({ "RateLimit-Reset": "0" }))).toBe(0);
    expect(rateLimitResetMs(new Headers({ "Retry-After": "2" }))).toBe(2000);
    expect(rateLimitResetMs(new Headers({ "RateLimit-Reset": "" }))).toBeNull();
    expect(
      rateLimitResetMs(new Headers({ "RateLimit-Reset": "x" })),
    ).toBeNull();
    expect(
      rateLimitResetMs(new Headers({ "RateLimit-Reset": "-1" })),
    ).toBeNull();
    expect(rateLimitResetMs(new Headers())).toBeNull();
  });
});

describe("LIVE_PACE", () => {
  test("a minute of continuous asks keeps the busiest person measured well inside their budget", () => {
    // NOTE: a full reread is about a dozen requests on the busiest screen (the panel, a list, the
    // counters, the tree, the reviews), about 7 in another tab on Today; the limit is
    // USER_RATE_LIMIT_PER_MIN a minute per signed-in person, across their tabs (fazer-ai/projects#300).
    const perMinute = LIVE_PACE.burst + 60_000 / LIVE_PACE.refillMs;
    // NOTE: the verifier's s6 minute: about 150 of navigation and 30 writes in the busy tab, rounds
    // of about 11 there and about 7 in a second tab of the same person.
    const busyTab = 150 + 30 + perMinute * 11;
    const otherTab = perMinute * 7;
    expect((busyTab + otherTab) * 1.5).toBeLessThanOrEqual(
      DEFAULT_USER_RATE_LIMIT_PER_MIN,
    );
    expect(busyTab + 2 * otherTab).toBeLessThan(
      DEFAULT_USER_RATE_LIMIT_PER_MIN,
    );
    // NOTE: and the rest of the screen no more than about 5 s behind a person's own edits, with a
    // few writes in a row shown everywhere at once.
    expect(LIVE_PACE.refillMs).toBeLessThanOrEqual(5_000);
    expect(LIVE_PACE.burst).toBeGreaterThanOrEqual(4);
  });
});
