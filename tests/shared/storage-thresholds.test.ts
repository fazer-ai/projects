import { describe, expect, test } from "bun:test";
import {
  storageStillTold,
  storageThresholdOf,
} from "@/shared/storage-thresholds";

// NOTE: fazer-ai/projects#843.
describe("storageThresholdOf", () => {
  test("is the highest share reached, counted in whole bytes", () => {
    const reached = [0, 799, 800, 949, 950, 999, 1000, 1200].map((used) =>
      storageThresholdOf(used, 1000),
    );
    expect(reached).toEqual([0, 0, 80, 80, 95, 95, 100, 100]);
  });

  test("keeps the exact byte in sizes a double would round", () => {
    const allowed = 10n ** 17n;
    expect(storageThresholdOf((allowed * 80n) / 100n - 1n, allowed)).toBe(0);
    expect(storageThresholdOf((allowed * 80n) / 100n, allowed)).toBe(80);
  });

  test("a limit of nothing has no share", () => {
    expect(storageThresholdOf(0, 0)).toBe(0);
  });
});

describe("storageStillTold", () => {
  test("a threshold stays told until the use is more than 5 points below it", () => {
    expect(storageStillTold(100, 950, 1000)).toBe(100);
    expect(storageStillTold(100, 949, 1000)).toBe(95);
    expect(storageStillTold(100, 899, 1000)).toBe(80);
    expect(storageStillTold(95, 750, 1000)).toBe(80);
    expect(storageStillTold(80, 749, 1000)).toBe(0);
  });

  test("tells nothing that was not told", () => {
    expect(storageStillTold(0, 1000, 1000)).toBe(0);
    expect(storageStillTold(80, 1000, 1000)).toBe(80);
  });
});
