import { describe, expect, test } from "bun:test";
import {
  type AttemptKind,
  AttemptWindow,
  BURST_ATTEMPTS,
  BURST_QUIET_MS,
  BURST_WINDOW_MS,
  FAST_ACCOUNTS,
  FAST_WINDOW_MS,
} from "@/api/lib/attempt-window";

const IP = "203.0.113.7";

function scan(
  window: AttemptWindow,
  n: number,
  {
    from = 0,
    step = 1000,
    kind = "login" as AttemptKind,
    refused = true,
    account = (i: number): string | null => `a${i}`,
    ip = IP,
  } = {},
) {
  return Array.from({ length: n }, (_, i) =>
    window.record(ip, {
      kind,
      refused,
      account: account(i),
      at: from + i * step,
    }),
  ).filter((burst) => burst !== null);
}

describe("what makes a burst", () => {
  test("refused attempts reach it at the threshold, with how many, of what kind and when", () => {
    const window = new AttemptWindow();
    expect(scan(window, BURST_ATTEMPTS - 1)).toEqual([]);
    expect(scan(window, 1, { from: 60_000, kind: "signup" })).toEqual([
      {
        attempts: BURST_ATTEMPTS,
        kinds: { login: BURST_ATTEMPTS - 1, signup: 1 },
        since: 0,
        until: 60_000,
      },
    ]);
  });

  test("attempts spread wider than the window never reach it", () => {
    const step = Math.ceil(BURST_WINDOW_MS / (BURST_ATTEMPTS - 1));
    expect(scan(new AttemptWindow(), 200, { step })).toEqual([]);
  });

  test("codes for many accounts within seconds reach it before the threshold", () => {
    const options = { kind: "signup_code" as const, refused: false };
    const step = (FAST_WINDOW_MS - 1) / (FAST_ACCOUNTS - 1);
    const [burst] = scan(new AttemptWindow(), FAST_ACCOUNTS, {
      ...options,
      step,
    });
    expect(burst?.attempts).toBe(FAST_ACCOUNTS);
    expect(
      scan(new AttemptWindow(), FAST_ACCOUNTS, {
        ...options,
        step: FAST_WINDOW_MS / (FAST_ACCOUNTS - 1),
      }),
    ).toEqual([]);
  });

  test("one person asking for a code over and over is one attempt", () => {
    expect(
      scan(new AttemptWindow(), 100, {
        kind: "sign_in_code",
        refused: false,
        account: () => "me",
      }),
    ).toEqual([]);
  });

  test("an account that gets in takes its own misses out of the count, and nobody else's", () => {
    const window = new AttemptWindow();
    scan(window, BURST_ATTEMPTS - 1, {
      account: (i) => (i < 5 ? "colleague" : `a${i}`),
    });
    scan(window, 1, {
      from: 30_000,
      refused: false,
      account: () => "colleague",
    });
    expect(scan(window, 5, { from: 31_000 })).toEqual([]);
    expect(scan(window, 1, { from: 40_000 })).toHaveLength(1);
  });

  test("getting in without naming an account clears nobody's misses", () => {
    const window = new AttemptWindow();
    const unnamed = { account: () => null };
    scan(window, BURST_ATTEMPTS - 1, unnamed);
    scan(window, 1, { from: 30_000, refused: false, ...unnamed });
    expect(scan(window, 1, { from: 31_000, ...unnamed })).toHaveLength(1);
  });

  test("each address is counted alone", () => {
    const window = new AttemptWindow();
    for (let i = 0; i < 30; i++)
      expect(
        scan(window, 2, { from: i * 2000, ip: `198.51.100.${i}` }),
      ).toEqual([]);
  });
});

describe("one notice per burst", () => {
  test("a burst that goes on is silent for the hour, then speaks again", () => {
    const window = new AttemptWindow();
    expect(scan(window, 200)).toHaveLength(1);
    const reached = (BURST_ATTEMPTS - 1) * 1000;
    expect(
      scan(window, 100, { from: reached + BURST_QUIET_MS - 100_001 }),
    ).toEqual([]);
    expect(scan(window, 1, { from: reached + BURST_QUIET_MS })).toHaveLength(1);
  });

  test("the hour counts from the notice another process gave", () => {
    const window = new AttemptWindow();
    scan(window, BURST_ATTEMPTS, { from: BURST_QUIET_MS - 60_000 });
    window.alreadyTold(IP, 0);
    expect(scan(window, 1, { from: BURST_QUIET_MS - 1 })).toEqual([]);
    expect(scan(window, 1, { from: BURST_QUIET_MS })).toHaveLength(1);
  });
});

test("the oldest address is dropped when there are too many to hold", () => {
  const window = new AttemptWindow(2);
  scan(window, BURST_ATTEMPTS - 1);
  scan(window, 1, { ip: "198.51.100.1" });
  scan(window, 1, { ip: "198.51.100.2" });
  expect(scan(window, 1, { from: 30_000 })).toEqual([]);
});
