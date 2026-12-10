import { describe, expect, test } from "bun:test";
import {
  GROWTH_FACTOR,
  HANG_TEST_TIMEOUT_MS,
  LINEAR_GROWTH,
  measureGrowthInWorker,
} from "@/tests/utils/growth";
import { growthCases } from "./project-query-growth-cases";

// NOTE: fazer-ai/projects#577, Codex r2. Telling a heading from a project being cited reads the
// line's block markers once each: as a regex, a line of `> > > ...` backtracked exponentially and
// stalled the editor on every key.
const CASES_MODULE = new URL("./project-query-growth-cases.ts", import.meta.url)
  .href;

describe("the ## query grows linearly with the line before it", () => {
  for (const [name, growthCase] of Object.entries(growthCases))
    test(
      name,
      async () => {
        const { ratio, outputs } = await measureGrowthInWorker(
          CASES_MODULE,
          name,
        );
        expect(ratio).toBeGreaterThan(LINEAR_GROWTH.min);
        expect(ratio).toBeLessThan(LINEAR_GROWTH.max);
        expect(outputs).toEqual([
          growthCase.expected(growthCase.size),
          growthCase.expected(growthCase.size * GROWTH_FACTOR),
        ]);
      },
      HANG_TEST_TIMEOUT_MS,
    );
});
