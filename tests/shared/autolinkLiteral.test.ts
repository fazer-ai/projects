import { describe, expect, test } from "bun:test";
import type { Link, Root, Text } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  autolinkLiteralLinks,
  autolinkLiteralStats,
  autolinkLiteralSyntax,
  hasAutolinkLiteral,
} from "@/shared/autolinkLiteral";
import { GFM_MDAST_EXTENSIONS } from "@/shared/markdown";
import { GROWTH_FACTOR } from "@/tests/utils/growth";

type Found = { text: string; url: string; drawnAsText?: true };

function walkLinks(tree: Root): Link[] {
  const found: Link[] = [];
  const pending: Array<{ type: string; children?: unknown[] }> = [tree];
  for (let node = pending.shift(); node; node = pending.shift()) {
    if (node.type === "link") found.push(node as Link);
    if (node.children)
      pending.unshift(
        ...(node.children as Array<{ type: string; children?: unknown[] }>),
      );
  }
  return found;
}

function ours(markdown: string): Found[] {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm(), autolinkLiteralSyntax()],
    mdastExtensions: [...GFM_MDAST_EXTENSIONS, autolinkLiteralLinks()],
  });
  return walkLinks(tree).map((link) => ({
    text: (link.children[0] as Text | undefined)?.value ?? "",
    url: link.url,
    ...(link.data?.hName === "span" && { drawnAsText: true as const }),
  }));
}

const texts = (markdown: string) =>
  ours(markdown)
    .filter((found) => !found.drawnAsText)
    .map((found) => found.text);

describe("autolink literals", () => {
  test("http, https and www addresses in any case, www to https, and e-mail addresses to mailto", () => {
    expect(
      ours(
        "a https://fazer.ai/x b HTTP://Example.com c WwW.fazer.ai d bia@example.com",
      ),
    ).toEqual([
      { text: "https://fazer.ai/x", url: "https://fazer.ai/x" },
      { text: "HTTP://Example.com", url: "HTTP://Example.com" },
      { text: "WwW.fazer.ai", url: "https://WwW.fazer.ai" },
      { text: "bia@example.com", url: "mailto:bia@example.com" },
    ]);
  });

  test.each([
    ["fim https://fazer.ai/a.", ["https://fazer.ai/a"]],
    ["fim https://fazer.ai/a...!?", ["https://fazer.ai/a"]],
    ['"https://fazer.ai/a"', ["https://fazer.ai/a"]],
    ["'www.fazer.ai'", []],
    ["(www.fazer.ai)", ["www.fazer.ai"]],
    ["(https://fazer.ai/a_(b))", ["https://fazer.ai/a_(b)"]],
    ["https://fazer.ai/a)b", ["https://fazer.ai/a)b"]],
    ["https://fazer.ai/a.b", ["https://fazer.ai/a.b"]],
    ["https://fazer.ai/a?b=1&c=2", ["https://fazer.ai/a?b=1&c=2"]],
    ["https://fazer.ai/a&amp;", ["https://fazer.ai/a"]],
    ["https://fazer.ai/a~b~c", ["https://fazer.ai/a~b~c"]],
    ["https://fazer.ai/a]", ["https://fazer.ai/a"]],
    ["https://fazer.ai/a]b", ["https://fazer.ai/a]b"]],
    ["https://fazer.ai<b>", ["https://fazer.ai"]],
    ["https://fazer.ai:3000/t/1", ["https://fazer.ai:3000/t/1"]],
    ["http://localhost:3000/t/12", ["http://localhost:3000/t/12"]],
    ["https://fazer.ai/@ana/post", ["https://fazer.ai/@ana/post"]],
    ["https://fazer.ai,@ana", ["https://fazer.ai,@ana"]],
    ["www.點看.com", ["www.點看.com"]],
    ["linha\nwww.fazer.ai\noutra", ["www.fazer.ai"]],
    ["xhttps://fazer.ai", []],
    ["1https://fazer.ai", ["https://fazer.ai"]],
    ["awww.fazer.ai", []],
    ["/www.fazer.ai", []],
    ["www.", []],
    ["www. e", []],
    ["www.@ana", []],
    ["http://", []],
    ["https://.", []],
    ["https:// fazer.ai", []],
    ["https://-x", []],
    ["www.a_b.c", []],
    ["www.a.b_c", []],
    ["www.a_b.c.d", ["www.a_b.c.d"]],
    ["www.x_www.c", ["www.c"]],
    ["www.𠮷.com", ["www.𠮷.com"]],
    ["www._a.b.c", ["www._a.b.c"]],
    ["www.-a.com", ["www.-a.com"]],
    ["www..com", []],
    ["www.😀.com", ["www.😀.com"]],
    // NOTE: U+1002C, whose low 16 bits are a comma: read as a code point and narrowed to a char
    // code, it would pass for punctuation.
    ["www.𐀬.com", ["www.𐀬.com"]],
    ["https://𠮷.jp/𝟘", ["https://𠮷.jp/𝟘"]],
    ["(www.fazer.ai/𠮷)", ["www.fazer.ai/𠮷"]],
    ["https://fazer.ai/a.&ab!", ["https://fazer.ai/a.&ab"]],
    ["httpx://fazer.ai", []],
    ["`https://fazer.ai`", []],
    ["[https://fazer.ai](https://x.com)", ["https://fazer.ai"]],
    ["<https://fazer.ai>", ["https://fazer.ai"]],
    ["a+@ana.example", ["a+@ana.example"]],
    ["a+@ana.c1", []],
    ["a+@ana", []],
    ["/+@ana.example", []],
  ])("%p links %p", (input, expected) => {
    expect(texts(input)).toEqual(expected);
  });

  test("a www. with no domain after it keeps its text, drawn as text, not linked", () => {
    expect(ours("veja www. e WWW.!x")).toEqual([
      { text: "www", url: "https://www", drawnAsText: true },
      { text: "WWW.!x", url: "https://WWW.!x", drawnAsText: true },
    ]);
  });

  test("hasAutolinkLiteral says whether a line holds one", () => {
    expect(hasAutolinkLiteral("Docs em https://fazer.ai/docs")).toBe(true);
    expect(hasAutolinkLiteral("fale com bia@example.com")).toBe(true);
    expect(hasAutolinkLiteral("Contratos e propostas.")).toBe(false);
    expect(hasAutolinkLiteral("a/b: c (d)")).toBe(false);
  });
});

// NOTE: the constructs are a port of micromark's own, so on any document they must make the same
// tokens: compared here on 5,000 generated lines against micromark's tokenizer read through
// `mdast-util-gfm`'s own handlers with its quadratic tree pass taken out. Every link of the tree is
// compared, by its text and whether it is an e-mail address, so markdown around the addresses
// (emphasis, strikethrough, code, brackets, references) takes part too. This is what lets the
// server swap micromark's constructs for these and extract what it did (fazer-ai/projects#296).
describe("the constructs agree with micromark's GFM tokenizer", () => {
  const ALPHABET = [
    "www.",
    "WWW.",
    "http://",
    "https://",
    "HTTPS://",
    "a",
    "b",
    "ç",
    "1",
    "_",
    ".",
    ",",
    "-",
    "+",
    "(",
    ")",
    "@ana",
    "@a.b",
    " ",
    "!",
    "?",
    ":",
    ";",
    "'",
    '"',
    "~",
    "~~",
    "*",
    "`",
    "[",
    "]",
    "](x)",
    "<",
    ">",
    "&amp;",
    "/",
    "#",
    "=",
    "\n",
    "𠮷",
    "😀",
    "𝟘",
    "𐀬",
    "@𠮷.b",
  ];
  const LONE_AFTER = /^(?:|\.|\s|(?![-_])[\p{P}\p{S}])$/u;
  const REFERENCE_EXTENSIONS = gfmFromMarkdown().map((extension) => ({
    ...extension,
    transforms: [],
  }));

  function seeded(seed: number) {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
      return state / 2 ** 31;
    };
  }

  const shape = (link: Link) => ({
    text: (link.children[0] as Text | undefined)?.value ?? "",
    email: link.url.startsWith("mailto:"),
  });

  function micromark(markdown: string) {
    return walkLinks(
      fromMarkdown(markdown, {
        extensions: [gfm()],
        mdastExtensions: REFERENCE_EXTENSIONS,
      }),
    ).map(shape);
  }

  function construct(markdown: string) {
    return walkLinks(
      fromMarkdown(markdown, {
        extensions: [gfm(), autolinkLiteralSyntax()],
        mdastExtensions: [gfmFromMarkdown(), autolinkLiteralLinks()]
          .flat()
          .map((extension) => ({ ...extension, transforms: [] })),
      }),
    ).map(shape);
  }

  // NOTE: a ceiling of its own (fazer-ai/projects#496): past the 5 s default on a loaded machine.
  test("on 5,000 generated lines", () => {
    const random = seeded(289);
    for (let sample = 0; sample < 5_000; sample++) {
      let markdown = "";
      const length = 1 + Math.floor(random() * 14);
      for (let i = 0; i < length; i++)
        markdown += ALPHABET[Math.floor(random() * ALPHABET.length)];
      expect({ markdown, links: construct(markdown) }).toEqual({
        markdown,
        links: micromark(markdown),
      });
      // NOTE: a www token drawn as text is one with no domain after `www.`: what follows it is
      // nothing, a `.`, whitespace or punctuation other than `-` and `_`, read one UTF-16 unit at a
      // time as micromark reads it, so a character outside the BMP (a surrogate pair) is a domain
      // character, as it is to the tokenizer.
      for (const found of ours(markdown).filter((f) => f.drawnAsText)) {
        const after = found.text.charAt(4);
        expect({ markdown, after }).toEqual({
          markdown,
          after: LONE_AFTER.test(after) ? after : "(a domain character)",
        });
      }
    }
  }, 30_000);
});

// NOTE: how the constructs grow, counted, never timed (fazer-ai/projects#96, #174): at `size` and at
// `GROWTH_FACTOR` times that, the steps they take stay under `STEPS_PER_CHARACTER` times the input's
// length. micromark's own trail check walks a run of punctuation from every character of it, and its
// www candidates inside a failed domain rescan the rest of it, so either one, back, reads a multiple
// of the length that grows with it and passes the ceiling at the larger size.
const STEPS_PER_CHARACTER = 10;

const PATHOLOGICAL: Record<string, (size: number) => string> = {
  "a run of dots": (size) => ".".repeat(size),
  "a run of dots inside an address": (size) =>
    `https://fazer.ai/${".".repeat(size)}x`,
  "a run of dots in a www domain": (size) => `www.${".".repeat(size)}x`,
  "a run of dots ending an address": (size) =>
    `https://fazer.ai/${".".repeat(size)}`,
  "a run of trailing marks inside an address": (size) =>
    `https://fazer.ai/${"!?,:;".repeat(size / 5)}x`,
  "runs of www.": (size) => "www.".repeat(size / 4),
  "runs of www. with spaces": (size) => "www. ".repeat(size / 5),
  "runs of http://": (size) => "http://".repeat(size / 7),
  "runs of https:// with spaces": (size) => "https:// ".repeat(size / 9),
  "runs of @": (size) => "a@".repeat(size / 2),
  "runs of @ in an address": (size) =>
    `https://fazer.ai/${"@ana".repeat(size / 4)}`,
  "runs of (": (size) => `https://fazer.ai/${"(".repeat(size)}`,
  "runs of )": (size) => `https://fazer.ai/${")".repeat(size)}`,
  "unterminated character references": (size) =>
    `https://fazer.ai/${"&amp".repeat(size / 4)}x`,
  "a long domain that is not one": (size) =>
    `https://${"a.".repeat(size / 2)}_`,
  "domains of underscores and www": (size) => "www.a_".repeat(size / 6),
  "e-mail domains of dots": (size) => `a@${"b.".repeat(size / 2)}1`,
  "addresses back to back": (size) => "www.a.b ".repeat(size / 8),
  "open brackets before addresses": (size) => "[www.a.b ".repeat(size / 9),
  "closed brackets between addresses": (size) =>
    "[a] www.a.b ".repeat(size / 12),
};

describe("the constructs read in linear time", () => {
  // NOTE: the issue's fourth pathological input. No construct starts at an `@`, so this one takes no
  // step at either size, and the tree holds no link.
  test("a run of @", () => {
    for (const size of [50_000, 50_000 * GROWTH_FACTOR]) {
      const text = "@".repeat(size);
      const before = autolinkLiteralStats.steps;
      const tree = fromMarkdown(text, {
        extensions: [gfm(), autolinkLiteralSyntax()],
        mdastExtensions: [autolinkLiteralLinks()],
      });
      const steps = autolinkLiteralStats.steps - before;
      expect(steps).toBeLessThanOrEqual(STEPS_PER_CHARACTER * text.length);
      expect(steps).toBe(0);
      expect(walkLinks(tree)).toHaveLength(0);
    }
  });

  for (const [name, input] of Object.entries(PATHOLOGICAL)) {
    test(name, () => {
      for (const size of [10_000, 10_000 * GROWTH_FACTOR]) {
        const text = input(size);
        const before = autolinkLiteralStats.steps;
        fromMarkdown(text, {
          extensions: [gfm(), autolinkLiteralSyntax()],
          mdastExtensions: [autolinkLiteralLinks()],
        });
        const steps = autolinkLiteralStats.steps - before;
        expect(steps).toBeGreaterThan(0);
        expect(steps).toBeLessThanOrEqual(STEPS_PER_CHARACTER * text.length);
      }
    });
  }
});
