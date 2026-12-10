import { describe, expect, mock, test } from "bun:test";
import { resolveWithRetries } from "@/client/lib/bootRetry";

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
