import {
  checklistMarkdown,
  commentMarkdown,
} from "@/shared/portability/clickup/markdown";
import type { GrowthCase } from "@/tests/utils/growth";

// NOTE: The adversarial comments of `markdown.test.ts`, in a module of their own because each one is
// measured in a worker (`measureGrowthInWorker`), which imports this file by path and runs a case by
// name. `expected` is the exact result at a size, compared at both sizes of the measurement.
export type ClickUpGrowthCase = GrowthCase & {
  expected: (size: number) => unknown;
};

export const growthCases: Record<string, ClickUpGrowthCase> = {
  "a bold address followed by a run of dots": {
    size: 1_500,
    input: (n) => `${".".repeat(n)}x`,
    run: (dots) =>
      commentMarkdown([
        { text: "https://example.com/", attributes: { bold: true } },
        { text: dots },
      ]),
    expected: (n) => `**https://example.com/**${".".repeat(n)}x`,
  },
  "a checklist titled with a long run of hashes": {
    size: 1_500,
    input: (n) => `Etapa ${"#".repeat(n)}`,
    run: (name) => checklistMarkdown([{ id: "c", name, items: [] }]),
    expected: (n) => `### Etapa ${"\\#".repeat(n)}`,
  },
  "a long run of spaces inside a bold run": {
    size: 1_500,
    input: (n) => `a${" ".repeat(n)}b`,
    run: (text) => commentMarkdown([{ text, attributes: { bold: true } }]),
    expected: (n) => `**a${" ".repeat(n)}b**`,
  },
  "many code segments in a row": {
    size: 1_500,
    input: (n) => "x".repeat(n),
    run: (xs) =>
      commentMarkdown(
        [...xs].map((x) => ({ text: x, attributes: { code: true } })),
      ),
    expected: (n) => `\`${"x".repeat(n)}\``,
  },
  "many runs that switch emphasis": {
    size: 1_500,
    input: (n) => "x".repeat(n),
    run: (xs) =>
      commentMarkdown(
        [...xs].map((x, i) => ({
          text: `${x} `,
          attributes: i % 2 ? { bold: true } : {},
        })),
      ),
    expected: (n) =>
      Array.from({ length: n }, (_, i) => (i % 2 ? "**x**" : "x")).join(" "),
  },
};
