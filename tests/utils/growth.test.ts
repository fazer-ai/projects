import { describe, expect, test } from "bun:test";
import { GROWTH_FACTOR, growthRatio, LINEAR_GROWTH } from "./growth";

// NOTE: CPU work proportional to `units`, measured by the thread's CPU time like the real cases.
function burn(units: number): number {
  let x = 0;
  for (let i = 0; i < units * 200; i++) x = (x + i * 7) % 1_000_003;
  return x;
}

// NOTE: A linear run that pays one stall of `stallUnits` on its first call at `stallAt` times the
// size, the way one GC pause or one compilation lands on a single sample (fazer-ai/projects#448).
function linearWithOneStall(size: number, stallAt: number, stallUnits: number) {
  let stalled = false;
  return (at: number) => {
    burn(at);
    if (!stalled && at === size * stallAt) {
      stalled = true;
      burn(stallUnits);
    }
  };
}

describe("growthRatio", () => {
  test("reads linear work as linear and quadratic work as past the ceiling", () => {
    const linear = growthRatio((at) => burn(at), 20);
    expect(linear).toBeGreaterThan(LINEAR_GROWTH.min);
    expect(linear).toBeLessThan(LINEAR_GROWTH.max);
    expect(growthRatio((at) => burn(at * at), 20)).toBeGreaterThan(
      LINEAR_GROWTH.max,
    );
  });

  test("one stall on the first sample of a step does not end the climb as super-linear (#448)", () => {
    const ratio = growthRatio(linearWithOneStall(20, 4, 400_000), 20);
    expect(ratio).toBeLessThan(LINEAR_GROWTH.max);
  });

  test("one stall on the first sample at the large size does not decide the ratio (#448)", () => {
    const ratio = growthRatio(
      linearWithOneStall(20, GROWTH_FACTOR, 800_000),
      20,
    );
    expect(ratio).toBeLessThan(LINEAR_GROWTH.max);
  });
});
