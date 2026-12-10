import { extractMentionHandles, markdownToText } from "@/shared/markdown";
import type { GrowthCase } from "@/tests/utils/growth";

// NOTE: The adversarial inputs of `markdown.test.ts`, in a module of their own because each one is
// measured in a worker (`measureGrowthInWorker`), which imports this file by path and runs a case by
// name. `expected` is the exact result at a size, compared at both sizes of the measurement.
export type MarkdownGrowthCase = GrowthCase & {
  expected: (size: number) => unknown;
};

const toText = (input: string) => markdownToText(input);
const mentions = (input: string) => extractMentionHandles(input);

export const growthCases: Record<string, MarkdownGrowthCase> = {
  "text: unclosed [": {
    size: 6_250,
    input: (n) => "[".repeat(n),
    run: toText,
    expected: (n) => "[".repeat(n),
  },
  "text: unclosed ![x](": {
    size: 6_250,
    input: (n) => "![x](".repeat(n),
    run: toText,
    expected: (n) => "![x](".repeat(n),
  },
  "text: a run of spaces": {
    size: 6_250,
    input: (n) => `${" ".repeat(n - 1)}x`,
    run: toText,
    expected: () => "x",
  },
  "text: unclosed <a": {
    size: 6_250,
    input: (n) => "<a".repeat(n),
    run: toText,
    expected: (n) => "<a".repeat(n),
  },
  "text: unclosed <http://": {
    size: 6_250,
    input: (n) => "<http://".repeat(n),
    run: toText,
    expected: (n) => "<http://".repeat(n),
  },
  // NOTE: The strong strip pairs these up and leaves one star of each pair behind (`**a **a` reads
  // `*a *a`); what this pins is that every word survives, not how many stars do.
  "text: unclosed **": {
    size: 1_562,
    input: (n) => "**a ".repeat(n),
    run: toText,
    observe: (output) => String(output).replaceAll("*", ""),
    expected: (n) => "a ".repeat(n).trimEnd(),
  },
  "text: unclosed ~~": {
    size: 1_562,
    input: (n) => "~~a ".repeat(n),
    run: toText,
    expected: (n) => "~~a ".repeat(n).trimEnd(),
  },
  "mentions: runs of dots": {
    size: 6_250,
    input: (n) => `${".".repeat(n)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: dots inside an address": {
    size: 6_250,
    input: (n) => `https://fazer.ai/${".".repeat(n)}x @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: dots in a www domain": {
    size: 6_250,
    input: (n) => `www.${".".repeat(n)}x @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: trailing marks inside an address": {
    size: 6_250,
    input: (n) => `https://fazer.ai/${"!?,:;".repeat(n / 5)}x @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: character references inside an address": {
    size: 6_250,
    input: (n) => `https://fazer.ai/${"&amp".repeat(n / 4)}x @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: www.a_ runs": {
    size: 6_250,
    input: (n) => `${"www.a_".repeat(n / 6)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: e-mail domains of dots": {
    size: 6_250,
    input: (n) => `a@${"b.".repeat(n / 2)}1 @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: emphasis *": {
    size: 800,
    input: (n) => `${"*a ".repeat(n)}${"a*\n".repeat(n)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: emphasis _": {
    size: 800,
    input: (n) => `${"_a ".repeat(n)}${"a_ ".repeat(n)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: strikethrough ~~": {
    size: 500,
    input: (n) => `${"~~a ".repeat(n)}${"a~~ ".repeat(n)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  // NOTE: Past the bracket guard at both sizes, so the mention is dropped with the parse.
  "mentions: link/image brackets [": {
    size: 6_125,
    input: (n) => `${"[".repeat(n)} @ana`,
    run: mentions,
    expected: () => [],
  },
  "mentions: link brackets [a](": {
    size: 6_000,
    input: (n) => `${"[a](".repeat(n)} @ana`,
    run: mentions,
    expected: () => [],
  },
  "mentions: code spans `": {
    size: 1_000,
    input: (n) => `${"`a ".repeat(n)}${"a` ".repeat(n)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
  "mentions: autolink <": {
    size: 625,
    input: (n) => `${"<http://a".repeat(n)} @ana`,
    run: mentions,
    expected: () => ["ana"],
  },
};
