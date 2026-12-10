import { expect, test } from "bun:test";
import {
  GROWTH_FACTOR,
  HANG_TEST_TIMEOUT_MS,
  LINEAR_GROWTH,
  measureGrowthInWorker,
} from "@/tests/utils/growth";
import { growthCases } from "./growth-cases";

// NOTE: Asana's rich text is untrusted input, so the converter must stay linear on the shapes that
// would make a naive tokenizer quadratic. Measured as how the cost grows (docs/testing.md), never as a
// budget in milliseconds.
const CASES_MODULE = new URL("./growth-cases.ts", import.meta.url).href;

for (const [name, growthCase] of Object.entries(growthCases))
  test(
    `Asana rich text converts in linear time: ${name}`,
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
