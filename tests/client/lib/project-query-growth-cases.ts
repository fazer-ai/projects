import { findReferenceQuery } from "@/client/lib/referenceQuery";
import type { GrowthCase } from "@/tests/utils/growth";

// NOTE: fazer-ai/projects#577, Codex r2. The lines a bare `##` is judged on, measured in a worker
// (`measureGrowthInWorker`) that imports this file by path. `expected` is the exact result at a size.
export type ProjectQueryGrowthCase = GrowthCase & {
  expected: (size: number) => unknown;
};

const atEnd = (input: string) => findReferenceQuery(input, input.length, "##");

export const growthCases: Record<string, ProjectQueryGrowthCase> = {
  "quote markers, then prose and ##": {
    size: 2_000,
    input: (n) => `${"> ".repeat(n)}text ##`,
    run: atEnd,
    expected: (n) => ({ start: 2 * n + 5, end: 2 * n + 7, query: "" }),
  },
  "quote markers, then ##": {
    size: 2_000,
    input: (n) => `${"> ".repeat(n)}##`,
    run: atEnd,
    expected: (n) => ({ start: 2 * n, end: 2 * n + 2, query: "" }),
  },
  "list markers, then a heading closed by ##": {
    size: 2_000,
    input: (n) => `${"- ".repeat(n)}## Título ##`,
    run: atEnd,
    expected: () => null,
  },
  "a long heading closed by ##": {
    size: 2_000,
    input: (n) => `## ${"a ".repeat(n)}##`,
    run: atEnd,
    expected: () => null,
  },
};
