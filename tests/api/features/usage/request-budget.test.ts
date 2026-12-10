import { describe, expect, test } from "bun:test";
import { isBudgetedRestRequest } from "@/api/features/usage/budget-request";
import {
  retryAfterSeconds,
  WINDOW_MS,
  type WindowReading,
} from "@/api/features/usage/request-budget";

// NOTE: fazer-ai/projects#697 (docs/saas.md, sections 4.3 and 4.4). The sliding window's estimate is
// `current + previous × (1 - elapsed fraction)`, and `Retry-After` is the seconds until it admits one
// more request with nothing else arriving.

// NOTE: the estimate the window would make of one more request at `t` ms after the current minute
// started (past 60000, in the next minute, where the current one is the previous).
function admitsAt(reading: WindowReading, limit: number, t: number): boolean {
  if (t < WINDOW_MS) {
    return (
      reading.count + 1 + (reading.previous * (WINDOW_MS - t)) / WINDOW_MS <=
      limit
    );
  }
  const into = t - WINDOW_MS;
  if (into >= WINDOW_MS) return true;
  return 1 + (reading.count * (WINDOW_MS - into)) / WINDOW_MS <= limit;
}

// NOTE: the earliest whole millisecond the window admits, found by walking the clock.
function earliestByWalking(reading: WindowReading, limit: number): number {
  for (let t = Math.ceil(reading.elapsedMs); t <= 2 * WINDOW_MS; t++) {
    if (admitsAt(reading, limit, t)) return t;
  }
  return 2 * WINDOW_MS;
}

describe("retryAfterSeconds", () => {
  test("within the minute, once enough of the previous one has slid out", () => {
    // NOTE: 6 + 10 × 0.5 = 11 > 10 now; at 42 s, 7 + 10 × 0.3 = 10.
    expect(
      retryAfterSeconds({ count: 6, previous: 10, elapsedMs: 30_000 }, 10),
    ).toBe(12);
  });

  test("at the limit already, only in the next minute, once this one has slid enough", () => {
    // NOTE: 10 this minute: the next one admits 1 + 10 × (1 - x) <= 10 at x = 0.1, 6 s in.
    expect(
      retryAfterSeconds({ count: 10, previous: 0, elapsedMs: 0 }, 10),
    ).toBe(66);
  });

  test("never less than one second, the least Retry-After can say", () => {
    expect(
      retryAfterSeconds({ count: 6, previous: 10, elapsedMs: 41_999.5 }, 10),
    ).toBe(1);
  });

  test("agrees with walking the clock for every refused reading of a small budget", () => {
    const limit = 5;
    const mismatches: string[] = [];
    for (let count = 1; count <= 12; count++) {
      for (let previous = 0; previous <= 12; previous++) {
        for (const elapsedMs of [0, 1, 9_999, 30_000, 45_500, 59_999]) {
          const reading = { count, previous, elapsedMs };
          const estimate =
            count + (previous * (WINDOW_MS - elapsedMs)) / WINDOW_MS;
          if (estimate <= limit) continue;
          const expected = Math.max(
            1,
            Math.ceil((earliestByWalking(reading, limit) - elapsedMs) / 1000),
          );
          const got = retryAfterSeconds(reading, limit);
          if (got !== expected)
            mismatches.push(
              `${JSON.stringify(reading)}: ${got} != ${expected}`,
            );
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe("isBudgetedRestRequest", () => {
  const request = (path: string, headers: Record<string, string> = {}) =>
    new Request(`http://localhost${path}`, { headers });
  const bearer = { authorization: "Bearer fzp_x" };

  test("a Bearer request under /api/v1 counts, outside the export", () => {
    expect(isBudgetedRestRequest(request("/api/v1/tasks", bearer))).toBe(true);
    expect(isBudgetedRestRequest(request("/api/v1/exports", bearer))).toBe(
      false,
    );
    expect(isBudgetedRestRequest(request("/api/v1/exports/", bearer))).toBe(
      false,
    );
    expect(
      isBudgetedRestRequest(request("/api/v1/exports/9/download", bearer)),
    ).toBe(false);
    // NOTE: a route that only starts like the export's is not it.
    expect(isBudgetedRestRequest(request("/api/v1/exportsx", bearer))).toBe(
      true,
    );
  });

  test("a session, health and sign-in are never counted", () => {
    expect(isBudgetedRestRequest(request("/api/v1/tasks"))).toBe(false);
    expect(isBudgetedRestRequest(request("/api/health", bearer))).toBe(false);
    expect(isBudgetedRestRequest(request("/api/auth/login", bearer))).toBe(
      false,
    );
  });
});
