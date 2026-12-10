import { parseAsanaCsv } from "@/shared/portability/asana/csv";
import { asanaHtmlMarkdown } from "@/shared/portability/asana/html";
import type { GrowthCase } from "@/tests/utils/growth";

// NOTE: Adversarial rich text for `html.test.ts`, in a module of its own because each case is measured
// in a worker (`measureGrowthInWorker`), which imports this file by path and runs a case by name.
// `expected` is the exact result at a size, compared at both sizes of the measurement.
export type AsanaGrowthCase = GrowthCase & {
  expected: (size: number) => unknown;
};

export const growthCases: Record<string, AsanaGrowthCase> = {
  // NOTE: Not rich text, but the same measurement: a CSV whose tasks all share one name.
  "a CSV whose rows all share a name": {
    size: 1_500,
    input: (n) =>
      [
        "Task ID,Name",
        ...Array.from({ length: n }, (_, i) => `t${i},Mesma`),
      ].join("\n"),
    run: (csv) =>
      parseAsanaCsv(csv, { zone: "America/Sao_Paulo" }).tasks.length,
    expected: (n) => n,
  },
  "a CSV whose rows are each in a section of their own": {
    size: 1_500,
    input: (n) =>
      [
        "Task ID,Name,Section/Column",
        ...Array.from({ length: n }, (_, i) => `t${i},Tarefa,S${i}`),
      ].join("\n"),
    run: (csv) =>
      parseAsanaCsv(csv, { zone: "America/Sao_Paulo" }).workflows[0]?.statuses
        .length,
    expected: (n) => n + 1,
  },
  "a run of ampersands with no semicolon": {
    size: 1_500,
    input: (n) => `<body>${"&".repeat(n)}x</body>`,
    run: (html) => asanaHtmlMarkdown(html),
    expected: (n) => `${"\\&".repeat(n)}x`,
  },
  "tags nested past the depth cap": {
    size: 1_500,
    input: (n) => `<body>${"<em>".repeat(n)}x${"</em>".repeat(n)}</body>`,
    run: (html) => asanaHtmlMarkdown(html),
    expected: () => "*x*",
  },
  "many closing tags with nothing open": {
    size: 1_500,
    input: (n) => `<body>${"</strong>".repeat(n)}x</body>`,
    run: (html) => asanaHtmlMarkdown(html),
    expected: () => "x",
  },
  // NOTE: Smaller than the others: every styled line is read back by the GFM parser, linear but
  // costly, and at 32 times the size the ceiling of a loaded machine is close.
  "a long list of bold items": {
    size: 150,
    input: (n) =>
      `<body><ul>${"<li><strong>a</strong> b</li>".repeat(n)}</ul></body>`,
    run: (html) => asanaHtmlMarkdown(html),
    expected: (n) => Array.from({ length: n }, () => "- **a** b").join("\n"),
  },
  "tags whose quoted values hold a >": {
    size: 1_500,
    input: (n) => `<body>${'<a title="x>t">u</a>'.repeat(n)}</body>`,
    run: (html) => asanaHtmlMarkdown(html),
    expected: (n) => "u".repeat(n),
  },
  // NOTE: A quote that never closes makes the rest of the body text, read once.
  "a tag whose quote never closes, after many": {
    size: 1_500,
    input: (n) => `<body>${"<em>u</em>".repeat(n)}<a href="x>t</body>`,
    run: (html) => asanaHtmlMarkdown(html),
    expected: (n) => `*${"u".repeat(n)}*\\<a href="x\\>t\\</body\\>`,
  },
};
