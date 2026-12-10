import {
  cellText,
  escapeMarkdownText,
  isNumericCell,
  tableFromClipboard,
} from "@/client/lib/markdownTable";
import type { GrowthCase } from "@/tests/utils/growth";

// NOTE: Codex r3 on #525. The pasted inputs whose cost grew with the square of their size, in a
// module of their own because each one is measured in a worker (`measureGrowthInWorker`), which
// imports this file by path and runs a case by name.
export type TableGrowthCase = GrowthCase & {
  expected: (size: number) => unknown;
};

const fromTsv = (plain: string) => tableFromClipboard({ html: "", plain });

export const growthCases: Record<string, TableGrowthCase> = {
  "cell: a run of spaces": {
    size: 6_250,
    input: (n) => `a${" ".repeat(n)}b`,
    run: cellText,
    expected: (n) => `a${" ".repeat(n)}b`,
  },
  "cell: a run of spaces before a line break": {
    size: 6_250,
    input: (n) => `a${" ".repeat(n)}\nb`,
    run: cellText,
    expected: () => "a b",
  },
  "cell: a run of backslashes": {
    size: 6_250,
    input: (n) => "\\".repeat(n),
    run: cellText,
    expected: (n) => "\\".repeat(n),
  },
  "amount: digits, then a run of spaces": {
    size: 6_250,
    input: (n) => `1${" 1".repeat(n / 2)}${" ".repeat(n / 2)}x`,
    run: isNumericCell,
    expected: () => false,
  },
  "cell: one long word that is almost an address": {
    size: 6_250,
    input: (n) => `${"a.".repeat(n / 2)}@`,
    run: escapeMarkdownText,
    expected: (n) => `${"a.".repeat(n / 2)}@`,
  },
  "cell: an address that ends in closing parentheses": {
    size: 6_250,
    input: (n) => `https://x.com/${")".repeat(n)}`,
    run: escapeMarkdownText,
    expected: (n) => `https://x.com/${")".repeat(n)}`,
  },
  "selection: blank rows past the data": {
    size: 2_000,
    input: (n) => `a\tb\n${"\t\n".repeat(n)}`,
    run: fromTsv,
    expected: () => ({ rows: [["a", "b"]], aligns: [null, null] }),
  },
};
