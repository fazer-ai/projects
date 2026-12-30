import { describe, expect, mock, test } from "bun:test";
import {
  isAuthState,
  resolveWithRetries,
  retryAfterMs,
} from "@/client/lib/bootRetry";

const noSleep = async () => {};

describe("resolveWithRetries", () => {
  test("stops at the first definitive answer", async () => {
    const attempt = mock(async () => true);
    const outcome = await resolveWithRetries({
      attempt,
      isCancelled: () => false,
      sleep: noSleep,
    });
    expect(outcome).toBe("resolved");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  test("retries a transient failure and resolves when the server answers", async () => {
    const answers = [false, false, true];
    const attempt = mock(async () => answers.shift() ?? false);
    const outcome = await resolveWithRetries({
      attempt,
      isCancelled: () => false,
      sleep: noSleep,
    });
    expect(outcome).toBe("resolved");
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  // NOTE: the case that used to redirect to /login: no answer at all, offline or the server down.
  test("reports unreachable after one try per backoff step plus the first", async () => {
    const attempt = mock(async () => false);
    const sleeps: number[] = [];
    const outcome = await resolveWithRetries({
      attempt,
      isCancelled: () => false,
      backoffMs: [10, 20, 30],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(outcome).toBe("unreachable");
    expect(attempt).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([10, 20, 30]);
  });

  test("a provider unmounted mid-boot reports nothing", async () => {
    let cancelled = false;
    const outcome = await resolveWithRetries({
      attempt: async () => {
        cancelled = true;
        return false;
      },
      isCancelled: () => cancelled,
      sleep: noSleep,
    });
    expect(outcome).toBe("cancelled");
  });
});

// NOTE: fazer-ai/projects#1635.
describe("a session read refused for too many requests", () => {
  test("ends the short retries at once, with no answer about the session", async () => {
    const attempt = mock(async () => "throttled" as const);
    const outcome = await resolveWithRetries({
      attempt,
      isCancelled: () => false,
      sleep: noSleep,
    });
    expect(outcome).toBe("unreachable");
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  test("the wait comes from Retry-After, in seconds or as a date", () => {
    const wait = (value: string) =>
      retryAfterMs(new Headers({ "Retry-After": value }));
    expect(wait("17")).toBe(17_000);
    const dated = wait(new Date(Date.now() + 60_000).toUTCString());
    expect(dated).toBeGreaterThan(55_000);
    expect(dated).toBeLessThanOrEqual(60_000);
    expect(wait("-5")).toBe(0);
    expect(wait("soon")).toBe(0);
    expect(retryAfterMs(new Headers())).toBe(0);
    expect(retryAfterMs(undefined)).toBe(0);
  });
});

test("only the app's own answer says who is signed in", () => {
  expect(isAuthState({ user: null })).toBe(true);
  expect(isAuthState({ user: { id: "1" } })).toBe(true);
  for (const other of ["<!doctype html>", {}, { user: "1" }, null, undefined])
    expect(isAuthState(other)).toBe(false);
});
