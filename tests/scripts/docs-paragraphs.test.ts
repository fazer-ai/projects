import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  countSentences,
  countWords,
  longParagraphs,
  MAX_SENTENCES,
  MAX_WORDS,
} from "@/../scripts/lib/docs-paragraphs";

// NOTE: fazer-ai/projects#1091. A prose paragraph in the guides holds at most 3 sentences and 60
// words, in both locales and on every page. The sweep names each one over the rule by file, line,
// sentences and words; the unit tests pin what counts, so a counter that sees nothing (or everything)
// fails here before it passes the sweep.

const SITE = join(import.meta.dir, "../../docs/site");

const mdxFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return mdxFiles(path);
    return entry.name.endsWith(".mdx") ? [path] : [];
  });

const page = (body: string) =>
  `---\ntitle: A page\ndescription: What it covers.\neditions: [Free, Pro, Cloud]\n---\n\n${body}\n`;

describe("counting", () => {
  test("a sentence ends at a terminator followed by a space or the end", () => {
    expect(countSentences("One. Two! Three? Four.")).toBe(4);
    expect(countSentences("Open fazer.ai and set 3.5 there.")).toBe(1);
    expect(countSentences("Set it, e.g. the port, and go.")).toBe(1);
    expect(countSentences("Then run this:")).toBe(1);
    expect(countSentences("It runs at 3 a.m. and deletes old dumps.")).toBe(1);
    expect(countSentences("It runs at 3 a.m. Then it deletes old dumps.")).toBe(
      2,
    );
    expect(countSentences("It runs at 9 p.m.")).toBe(1);
  });

  test("words are tokens with a letter or a digit", () => {
    expect(countWords("Run CODE now - 3 times.")).toBe(5);
  });
});

describe("longParagraphs", () => {
  test("names a paragraph over the sentence limit by its line", async () => {
    const found = await longParagraphs(page("Short one.\n\nA. B. C. D."));
    expect(found).toEqual([expect.objectContaining({ line: 9, sentences: 4 })]);
  });

  test("names a paragraph over the word limit", async () => {
    expect(MAX_WORDS).toBe(60);
    const sixty = Array.from({ length: 60 }, () => "word").join(" ");
    expect(await longParagraphs(page(`${sixty}.`))).toEqual([]);
    const found = await longParagraphs(page(`${sixty} more.`));
    expect(found).toEqual([
      expect.objectContaining({ sentences: 1, words: 61 }),
    ]);
  });

  test("a code span is one word and its dots end nothing", async () => {
    const found = await longParagraphs(
      page(
        "Run `docker compose -f a.yml up -d --wait v1.2.3` first. Then wait. Done.",
      ),
    );
    expect(found).toEqual([]);
  });

  test("a bold screen name ends no sentence", async () => {
    const found = await longParagraphs(
      page("One. Two. **Forgot your password?** needs mail."),
    );
    expect(found).toEqual([]);
  });

  test("a bold sentence ends like any other", async () => {
    const found = await longParagraphs(
      page("**Back up first.** Stop the app. Then wait. Done."),
    );
    expect(found).toEqual([expect.objectContaining({ sentences: 4 })]);
  });

  test("a component on one line counts as a paragraph", async () => {
    for (const body of [
      "<Callout>A. B. C. D.</Callout>",
      "<p>A. B. **C.** D.</p>",
    ])
      expect(await longParagraphs(page(body))).toEqual([
        expect.objectContaining({ line: 7, sentences: 4 }),
      ]);
  });

  test("lists, tables, code and headings are not paragraphs", async () => {
    const long = "A. B. C. D. E.";
    const body = [
      `# ${long}`,
      `1. ${long}`,
      `- ${long}`,
      `| a |\n| - |\n| ${long} |`,
      "```sh\necho A. B. C. D. E.\n```",
    ].join("\n\n");
    expect(await longParagraphs(page(body))).toEqual([]);
  });

  test("a paragraph inside a collapsible block still counts", async () => {
    const found = await longParagraphs(
      page("<details>\n<summary>More</summary>\n\nA. B. C. D.\n\n</details>"),
    );
    expect(found).toHaveLength(1);
  });
});

test(`every guide paragraph has at most ${MAX_SENTENCES} sentences and ${MAX_WORDS} words`, async () => {
  const offenders: string[] = [];
  for (const file of mdxFiles(SITE)) {
    for (const p of await longParagraphs(readFileSync(file, "utf8"))) {
      offenders.push(
        `${relative(SITE, file)}:${p.line}: ${p.sentences} sentences, ${p.words} words`,
      );
    }
  }
  expect(offenders).toEqual([]);
});
