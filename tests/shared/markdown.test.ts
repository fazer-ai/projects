import { describe, expect, test } from "bun:test";
import { autolinkLiteralStats } from "@/shared/autolinkLiteral";
import {
  extractMentionHandles,
  markdownParseStats,
  markdownToText,
  replaceMentions,
  type ScanMeter,
} from "@/shared/markdown";
import {
  GROWTH_FACTOR,
  HANG_TEST_TIMEOUT_MS,
  LINEAR_GROWTH,
  measureGrowthInWorker,
} from "@/tests/utils/growth";
import { growthCases } from "./markdown-growth-cases";

// NOTE: The complexity tests below assert how the cost GROWS (`growthRatio`, CPU time at n and 32n)
// or that the expensive parse never started (`markdownParseStats`), never a budget in milliseconds:
// a budget failed on a loaded machine however generous it was (fazer-ai/projects#96). Each growth
// case runs in a worker that is terminated past `HANG_CEILING_MS`, so an exponential blowup fails
// with a message instead of hanging the runner, and its exact result is compared at both sizes.
const CASES_MODULE = new URL("./markdown-growth-cases.ts", import.meta.url)
  .href;

function linearGrowthTest(title: string, name: string) {
  test(
    title,
    async () => {
      const growthCase = growthCases[name];
      if (!growthCase) throw new Error(`no growth case named ${name}`);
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
}

// NOTE: fazer-ai/projects#174. Where the code owns the loop (the code span and HTML tag scans), how it
// grows is proven by counting what it reads, which no load can change: through a `ScanMeter` each
// scan reports every character it reads, and at `size` and at `GROWTH_FACTOR * size` neither may pass
// `SCAN_STEPS_PER_CHARACTER` times the input's length (both read about one per character, measured).
// A scan that re-reads the rest of the input per opener passes that ceiling, and the meter throws
// there, so it fails at once instead of finishing the quadratic work. The floor, each scan reading at
// least as many characters as the result has, is what proves both are wired through `markdownToText`.
const SCAN_STEPS_PER_CHARACTER = 4;

function linearScanTest(
  title: string,
  size: number,
  input: (size: number) => string,
  expected: (size: number) => string,
) {
  test(title, () => {
    for (const at of [size, size * GROWTH_FACTOR]) {
      const text = input(at);
      const ceiling = SCAN_STEPS_PER_CHARACTER * text.length;
      const steps = { "code span": 0, "html tag": 0 };
      const meter: ScanMeter = {
        step: (scan, characters) => {
          steps[scan] += characters;
          if (steps[scan] > ceiling)
            throw new Error(
              `the ${scan} scan read more than ${SCAN_STEPS_PER_CHARACTER} characters per input character at ${text.length}: not linear`,
            );
        },
      };
      const output = markdownToText(text, meter);
      expect(output).toBe(expected(at));
      for (const read of Object.values(steps)) {
        expect(read).toBeGreaterThanOrEqual(output.length);
        expect(read).toBeLessThanOrEqual(ceiling);
      }
    }
  });
}

const codeSpanRuns = (size: number) => {
  let input = "";
  const count = Math.round(Math.sqrt(size));
  for (let length = 1; length <= count; length++)
    input += `${"`".repeat(length)}x `;
  return input;
};

function expectNoParse(run: () => void) {
  const before = markdownParseStats.parses;
  run();
  expect(markdownParseStats.parses).toBe(before);
}

describe("markdownToText", () => {
  test("strips headings, emphasis, code and list markers, keeping the words", () => {
    const text = markdownToText(
      [
        "# Título",
        "",
        "Texto com **negrito**, *itálico*, __outro__ e ~~riscado~~.",
        "",
        "- item um",
        "* item dois",
        "1. primeiro",
        "",
        "> citação",
        "",
        "Um `trecho` de código.",
        "",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n"),
    );
    expect(text).not.toContain("#");
    expect(text).not.toContain("*");
    expect(text).not.toContain("`");
    expect(text).not.toContain("~~");
    expect(text).not.toContain(">");
    for (const word of [
      "Título",
      "negrito",
      "itálico",
      "outro",
      "riscado",
      "item um",
      "item dois",
      "primeiro",
      "citação",
      "trecho",
      "const x = 1;",
    ]) {
      expect(text).toContain(word);
    }
  });

  test("links and images keep their text, not their target", () => {
    const text = markdownToText(
      "Veja [a doc](https://example.com/doc) e ![o logo](https://x/logo.png).",
    );
    expect(text).toBe("Veja a doc e o logo.");
  });

  test("underscores inside a word and escaped characters are content, not markup", () => {
    expect(markdownToText("use snake_case_name aqui")).toBe(
      "use snake_case_name aqui",
    );
    expect(markdownToText("preço \\*com\\* asterisco")).toBe(
      "preço *com* asterisco",
    );
  });

  test("an empty description has empty text", () => {
    expect(markdownToText("")).toBe("");
    expect(markdownToText("   \n\n  ")).toBe("");
  });

  // NOTE: each of these ran a regex whose required closing character never appears, retried at
  // every position of the input: unclosed link/image brackets (`[`/`![`, ~900ms measured for
  // 50,000 chars on Bun 1.4.2), a heading's closing-hash strip with no `#` to find (~475ms), the
  // per-line trailing-whitespace strip on a single long blank-ish line (~1.07s, the largest of the
  // five), unclosed HTML tags with no `>` to find (`"<a".repeat(50,000)`, ~887ms), unclosed
  // autolinks with no `>` to find (`"<http://".repeat(50,000)`, several SECONDS: 318/1238/5263ms
  // measured at 10k/20k/40k, clearly quadratic), and unclosed `**`/`__`/`~~` emphasis with no
  // matching close (`"**a ".repeat(12500)` ~330ms, `"~~a ".repeat(12500)` ~225ms, both at 50,000
  // chars). All run synchronously on every task create and description update. Each shape is
  // measured on its own, at 6,250 repetitions and 32 times that: the fixed versions grow about
  // 32 times, and reintroducing any ONE of the seven regressions grows it about 1,024 times.
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: unclosed [",
    "text: unclosed [",
  );
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: unclosed ![x](",
    "text: unclosed ![x](",
  );
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: a run of spaces",
    "text: a run of spaces",
  );
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: unclosed <a",
    "text: unclosed <a",
  );
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: unclosed <http://",
    "text: unclosed <http://",
  );
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: unclosed **",
    "text: unclosed **",
  );
  linearGrowthTest(
    "inputs that used to backtrack quadratically stay linear: unclosed ~~",
    "text: unclosed ~~",
  );

  test("a code span closes only on a backtick run the same length as its opener", () => {
    // NOTE: the lone opening backtick has no matching lone closer anywhere after it (the trailing
    // run is TWO backticks, a different length), so CommonMark says there is no code span here at
    // all: every backtick stays literal. A regex matching any run on either end (`` `+…`+ ``) would
    // instead let the opener close on just the FIRST of the two trailing backticks, inventing a
    // span that was never really delimited.
    expect(markdownToText("before `code`` after")).toBe("before `code`` after");
  });

  test("a code span's opener and closer must both be the same, matched run length", () => {
    // NOTE: the interior single backticks are content, not delimiters: the SPAN's own delimiter is
    // the two-backtick run on each side, so `code`'s surrounding single backticks survive untouched.
    expect(markdownToText("before `` `code` `` after")).toBe(
      "before  `code`  after",
    );
  });

  // NOTE: runs of DISTINCT lengths (1, 2, 3, ..., none matching any other) are the code span
  // scan's adversarial case: no opener has a partner, and a scan that searches forward from each one
  // re-reads everything after it, O(k³) characters for k runs in an input of about k²/2. 106² is 106
  // runs, about 5,900 characters, and 32 times that about 181,000.
  linearScanTest(
    "a code span search with many distinct, never-matching run lengths reads each character a bounded number of times",
    106 * 106,
    codeSpanRuns,
    (n) => codeSpanRuns(n).trimEnd(),
  );

  // NOTE: the opposite case, every run with a partner of the same length: each opener's search must
  // start where the last one of that length stopped, not from the first run of the length again.
  linearScanTest(
    "many code spans of one length read each character a bounded number of times",
    6_250,
    (n) => "`x".repeat(n),
    (n) => "x".repeat(n),
  );

  // NOTE: `"<a".repeat(n)` never closes any of its openers: a scan for the `>` that went past the
  // next `<` re-read the rest of the string from every opener, quadratic.
  linearScanTest(
    "an unclosed HTML tag reads each character a bounded number of times too",
    6_250,
    (n) => "<a".repeat(n),
    (n) => "<a".repeat(n),
  );
});

describe("extractMentionHandles", () => {
  test("finds @handles, lowercased, once each, in order of appearance", () => {
    expect(
      extractMentionHandles("Oi @lucas e @Ninguem, fala com @lucas depois"),
    ).toEqual(["lucas", "ninguem"]);
  });

  test("an email address is not a mention", () => {
    expect(extractMentionHandles("mande para lucas@example.com")).toEqual([]);
  });

  test("a handle followed by punctuation is still the handle", () => {
    expect(extractMentionHandles("valeu @lucas. E @gabriel!")).toEqual([
      "lucas",
      "gabriel",
    ]);
  });

  test("handles keep their inner dots, dashes and underscores", () => {
    expect(extractMentionHandles("cc @ops-bot e @a.b_c")).toEqual([
      "ops-bot",
      "a.b_c",
    ]);
    // NOTE: `silva.dev` and `lima.com` alone would be addresses (fazer-ai/projects#1406).
    expect(extractMentionHandles("@joao_silva.dev e @ana__lima.com")).toEqual([
      "joao_silva.dev",
      "ana__lima.com",
    ]);
  });

  test("a handle that ends in a dash or underscore is not shortened, or dropped when short", () => {
    // NOTE: the handle alphabet (`shared/handles.ts`) allows `-` and `_` anywhere, including last,
    // so "ops-" and "ops_" are handles someone could actually have, not `.`-style punctuation.
    expect(extractMentionHandles("segue com @ops- e @ops_")).toEqual([
      "ops-",
      "ops_",
    ]);
    expect(extractMentionHandles("valeu @a-")).toEqual(["a-"]);
  });

  // NOTE: r12-r14 each found another CommonMark code construct the old regex-based exclusion
  // didn't know about (fence-length matching, CRLF, indented code); see the NOTE above
  // `parseMarkdownTree` in `src/shared/markdown.ts` for why that got replaced with a real parse
  // instead of a fourth regex fix. Every row here is a regression case from those rounds, still
  // passing through the real tokenizer instead of through the construct-specific fix that used to
  // catch it, plus the new constructs the parse handles "for free": mentions inside a list item, a
  // blockquote, and a double-backtick inline-code span with a single-backtick pair nested in it.
  const codeExclusionCases: Array<[string, string[]]> = [
    // r12: a fence's closer must match its opener's LENGTH, not just have 3+ of the same character.
    ["~~~~\n~~~\n@lucas\n~~~~\n@ana", ["ana"]],
    ["````\n```\n@lucas\n````\n@ana", ["ana"]],
    // r13: a CRLF line ending must not stop a closing fence from closing.
    ["~~~\r\ncode\r\n~~~\r\n@lucas", ["lucas"]],
    // r14: an indented (4-space or tab) code block is excluded, but a lazy paragraph continuation
    // (an indented line right after a non-blank one, which can never START code) is not.
    ["Example:\n\n    @lucas\n\n@ana", ["ana"]],
    ["\t@lucas\n\n@ana", ["ana"]],
    [
      "@lucas normal paragraph\n    still same paragraph @ana",
      ["lucas", "ana"],
    ],
    // Pre-existing code-span cases (backtick length matching, multi-line spans): still correct
    // through the parser, with no length-matching logic of this file's own to maintain.
    ["`@lucas` e\n```\n@gabriel\n```\n e @ana", ["ana"]],
    // A one-line "```code```" is an inline code span followed by prose, not an unterminated fence
    // opener that swallows the whole line, mention included (CommonMark: a fence's info string
    // cannot itself contain a backtick, so this can never open one).
    ["```code``` @alice", ["alice"]],
    ["``x` @lucas ``", []],
    ["`` `code` @lucas ``", []],
    ["`primeira linha\n@lucas` e @ana", ["ana"]],
    ["```\n@lucas\n@ana", []],
    // New: mentions inside constructs no round had asked about yet, handled by the same tree walk.
    ["- item @lucas", ["lucas"]],
    ["> citação @lucas", ["lucas"]],
    ["texto com `` `codigo` @lucas `` normal", []],
    // A raw HTML comment's own content is markup, never text a viewer sees rendered.
    ["antes <!-- @lucas --> depois @ana", ["ana"]],
    // Two adjacent blocks must never bleed into each other: joining them with no separator would
    // extend "lucas" with the next paragraph's own first word ("lucasnext").
    ["cc @lucas\n\nnext paragraph", ["lucas"]],
    // r15: excluded content (a hard line break, an inline code span) must leave a GAP behind, not
    // weld its neighbors together. Two trailing spaces before a newline is a hard break; without a
    // space in its place, "@lucas" and "please" fuse into "@lucasplease".
    ["@lucas  \nplease review", ["lucas"]],
    // Without a space where the excluded code was, the character right before "@" is "d" (a word
    // character), which the mention pattern refuses as a boundary, losing the mention outright
    // rather than merely corrupting it.
    ["word`code`@lucas", ["lucas"]],
    // r18: `_` is both a legal emphasis delimiter AND a legal handle character (unlike `*`/`~`,
    // never part of the handle alphabet). With `attention` re-enabled for input under
    // `EMPHASIS_MARKER_LIMIT`, mdast's own flanking-delimiter rules tell markup underscores apart
    // from content ones the same way a viewer's renderer does, so the wrapping `_`s in both rows
    // are markup, not handle characters: the leading one no longer blocks the mention-start
    // boundary check, and the trailing one no longer gets absorbed as a continuing handle
    // character (which is what turned this into `["lucas_"]` while `attention` was flatly off).
    ["_@lucas_", ["lucas"]],
    ["_hello @lucas_", ["lucas"]],
    // A CRLF blank line is a paragraph break too, same as an LF one.
    ["cc @lucas\r\n\r\nnext paragraph", ["lucas"]],
    // A heading, blockquote, list item or thematic break interrupts a paragraph with NO blank line
    // needed (CommonMark's own interrupt rule): a dangling backtick left in the paragraph before
    // must not reach into the next block looking for its close.
    ["A literal `\n# @lucas review `code`", ["lucas"]],
    ["A literal `\n> @lucas review `code`", ["lucas"]],
    ["A literal `\n- @lucas review `code`", ["lucas"]],
    ["A literal `\n---\n@lucas review `code`", ["lucas"]],
  ];
  for (const [markdown, expected] of codeExclusionCases) {
    test(`excludes code and keeps ordinary text: ${JSON.stringify(markdown)}`, () => {
      expect(extractMentionHandles(markdown)).toEqual(expected);
    });
  }

  test("an ordinary blockquote still finds its mention", () => {
    expect(extractMentionHandles("> quote @lucas")).toEqual(["lucas"]);
  });

  test("pathological blockquote nesting degrades to no mentions instead of crashing", () => {
    // NOTE: r16's repro: 49,990 characters, inside the 50,000-character description limit, but its
    // ~25,000 levels of blockquote nesting overflow `fromMarkdown`'s own recursion. The cheap
    // `>`-count guard rejects this WITHOUT ever starting the expensive parse, which is what actually
    // keeps this fast rather than merely non-crashing (the `try`/`catch` underneath is a backstop
    // for shapes this specific count doesn't name, not the thing this test measures).
    const input = `${"> ".repeat(24_995)}@lucas`;
    expectNoParse(() => expect(extractMentionHandles(input)).toEqual([]));
  });

  test("pathological compact list nesting degrades to no mentions instead of stalling", () => {
    // NOTE: r21's repro: `"1. ".repeat(16_000) + "@lucas"` is 48,006 characters, all one line, with
    // no `>` for the blockquote guard to see. A list item's own first line can start ANOTHER list
    // with no line break (how `1. 2. 3. item` nests compactly in ordinary CommonMark), so this is
    // genuinely ~16,000 levels of nested list, overflowing the call stack (measured ~6.4s of CPU
    // before `RangeError: Maximum call stack size exceeded`, caught by the same `try`/`catch`
    // backstop as the blockquote guard, but only after paying that 6.4s). `LIST_MARKER_LIMIT`
    // rejects this the same way `BLOCKQUOTE_MARKER_LIMIT` rejects deep blockquote nesting: a cheap
    // count BEFORE the expensive parse starts, which is what actually keeps this fast.
    const input = `${"1. ".repeat(16_000)}@lucas`;
    expectNoParse(() => expect(extractMentionHandles(input)).toEqual([]));
  });

  // NOTE: Every marker spelling CommonMark accepts for a list item nests the same compact way, and
  // without the guard each degrades differently: the ordered spellings overflow the call stack like
  // the row above, while `-`/`*`/`+` never crash at all (measured ~6.3s at 8,000 markers with no
  // exception), a quadratic cost somewhere in tree construction or GFM's own postprocessing. The
  // guard's cheap count doesn't care which failure mode a given character hits — every spelling
  // below is rejected the same way, before the expensive parse ever starts.
  const listMarkerFamilies: Array<[string, string]> = [
    ["ordered dot", "1. "],
    ["ordered paren", "1) "],
    ["9-digit ordinal", "999999999. "],
    ["dash bullet", "- "],
    ["asterisk bullet", "* "],
    ["plus bullet", "+ "],
  ];
  for (const [name, marker] of listMarkerFamilies) {
    test(`pathological ${name} list nesting is rejected fast`, () => {
      const input = `${marker.repeat(2_000)}@lucas`;
      expectNoParse(() => expect(extractMentionHandles(input)).toEqual([]));
    });
  }

  // NOTE: r22's repro: `"![".repeat(4000) + "@ana" + "](x)".repeat(4000)` is only 24,004 characters,
  // and unlike r17's unmatched-bracket performance-table row, every `![` here genuinely closes on a
  // `](x)` later on. Once every label resolves, micromark's `labelStartImage`/`labelStartLink`/
  // `labelEnd` pay a quadratic cost walking back through the open label list per close (measured
  // ~5.8s at 4,000 nested pairs on Bun 1.4.2). `BRACKET_MARKER_LIMIT` rejects this the same hard way
  // as the blockquote and list guards, before the expensive parse starts.
  const bracketNestingFamilies: Array<[string, string, string]> = [
    ["image", "![", "](x)"],
    ["link", "[", "](x)"],
  ];
  for (const [name, opener, closer] of bracketNestingFamilies) {
    test(`pathological nested ${name} syntax is rejected fast`, () => {
      const input = `${opener.repeat(4_000)}@ana${closer.repeat(4_000)}`;
      expectNoParse(() => expect(extractMentionHandles(input)).toEqual([]));
    });
  }

  test("an ordinary link and image still find their mention", () => {
    expect(extractMentionHandles("check [this](http://x) @lucas")).toEqual([
      "lucas",
    ]);
    expect(extractMentionHandles("![alt](http://x) @lucas")).toEqual(["lucas"]);
  });

  test("a bare autolinked URL or email still finds its mention", () => {
    // NOTE: dropping `mdast-util-gfm-autolink-literal` (see the note above `GFM_MDAST_EXTENSIONS`)
    // must not change whether a bare, non-bracketed URL or email still lets the mention next to it
    // through: neither one wraps the surrounding "@lucas" in anything, and `inlineText` reads a
    // link's own children the same as plain text either way.
    expect(
      extractMentionHandles("check out http://example.com @lucas"),
    ).toEqual(["lucas"]);
    expect(extractMentionHandles("email me at foo@bar.example @lucas")).toEqual(
      ["lucas"],
    );
  });

  // NOTE: the fence for fazer-ai/projects#296. fazer-ai/projects#289 made bare addresses links in `MarkdownView` only: what the server
  // extracts from them (search text, mentions) is pinned here as it was before, an `@` glued inside
  // an address included (micromark's own tokens swallow it, so nobody is notified of it).
  test.each([
    [
      "veja https://fazer.ai/docs, @ana",
      ["ana"],
      "veja https://fazer.ai/docs, @ana",
    ],
    ["https://fazer.ai/@ana/post", [], "https://fazer.ai/@ana/post"],
    ["https://fazer.ai @ana", ["ana"], "https://fazer.ai @ana"],
    ["https://fazer.ai,@ana", [], "https://fazer.ai,@ana"],
    ["www.fazer.ai/@ana e @bia", ["bia"], "www.fazer.ai/@ana e @bia"],
    ["(https://fazer.ai)@ana", [], "(https://fazer.ai)@ana"],
    ["https://fazer.ai<@ana", ["ana"], "https://fazer.ai<@ana"],
    ["bia@example.com @ana", ["ana"], "bia@example.com @ana"],
    [
      "https://user@example.com/x @lu",
      ["lu"],
      "https://user@example.com/x @lu",
    ],
    ["`https://fazer.ai/@ana` @bia", ["bia"], "https://fazer.ai/@ana @bia"],
    ["xhttps://fazer.ai/@ana", ["ana"], "xhttps://fazer.ai/@ana"],
    ["www.@ana", [], "www.@ana"],
    [
      "veja https://fazer.ai/u/@ana teste",
      [],
      "veja https://fazer.ai/u/@ana teste",
    ],
    ["a+@ana.example", [], "a+@ana.example"],
    ["**https://fazer.ai/@ana** @bia", ["bia"], "https://fazer.ai/@ana @bia"],
  ])(
    "a bare address in %p extracts what it always did",
    (input, mentions, text) => {
      expect(extractMentionHandles(input)).toEqual(mentions);
      expect(markdownToText(input)).toBe(text);
    },
  );

  // NOTE: fazer-ai/projects#296. More of what the server extracts today, pinned the same way: the
  // text of an address or e-mail address that micromark's literal autolink tokens cover never
  // reaches the tree, so a mention glued inside one is not read (and only that one). The swap to
  // the linear constructs keeps every value here.
  test.each([
    ["https://fazer.ai/u/@ana", []],
    ["@ana.lucas@example.com", []],
    ["lucas@example.com", []],
    ["a+@ana.c1", ["ana.c1"]],
    ["x@y.example @ana", ["ana"]],
    ["www.x@y.example @ana", ["ana"]],
    ["bia@example.com. @ana", ["ana"]],
    ["@bia@example.com", []],
    ["ana@example.com/@bia", ["bia"]],
    ["ana.@bia.example", []],
    ["-@ana.example", []],
    ["_@ana.example", []],
    ["a@b.c_ @ana", ["ana"]],
    ["(bia@example.com)@ana", ["ana"]],
    ["[x](y) bia@example.com @ana", ["ana"]],
    ["~~www.fazer.ai/@ana~~ @bia", ["bia"]],
    ["https://fazer.ai/a~b~c@ana", []],
    ["https://fazer.ai/x&amp;@ana", []],
    ["www.𠮷.com/@ana @bia", ["bia"]],
  ])(
    "an address or e-mail address in %p extracts the mentions it always did",
    (input, mentions) => {
      expect(extractMentionHandles(input)).toEqual(mentions);
    },
  );

  // NOTE: fazer-ai/projects#296. micromark's literal autolink tokenizer, which this parse ran,
  // checks the trail from every character of a run of punctuation inside an address, quadratic
  // (`https://fazer.ai/` and 50,000 dots before an `x` took 17.2s, `www.` and 50,000 dots 18.4s,
  // measured on Bun 1.4.2), on every task create, description PATCH and comment. The parse now
  // reads addresses with the linear port in `src/shared/autolinkLiteral.ts`, which is what these
  // rows measure.
  for (const family of [
    "dots inside an address",
    "dots in a www domain",
    "trailing marks inside an address",
    "character references inside an address",
    "www.a_ runs",
    "e-mail domains of dots",
  ]) {
    linearGrowthTest(
      `resolves adversarial ${family} in linear time`,
      `mentions: ${family}`,
    );
  }

  // NOTE: the same inputs, counted: the parse reads them through the linear constructs, at least one
  // step per character and at most ten, at the 50,000-character ceiling and at 32 times that. The
  // last one carries more `*`/`_`/`~` than the emphasis budget, so the parse takes its other branch
  // (`DISABLE_QUADRATIC_RESOLVERS`), which swaps the constructs too.
  // NOTE: a ceiling of its own (fazer-ai/projects#505): past the 5 s default on a loaded machine.
  test("the parse reads addresses through the linear constructs, a bounded number of steps per character", () => {
    for (const input of [
      (n: number) => `https://fazer.ai/${".".repeat(n)}x @ana`,
      (n: number) => `www.${".".repeat(n)}x @ana`,
      (n: number) => `https://fazer.ai/${"!?,:;".repeat(n / 5)}x @ana`,
      (n: number) => `a@${"b.".repeat(n / 2)}1 @ana`,
      (n: number) =>
        `https://fazer.ai/${".".repeat(n)}x @ana ${"~".repeat(1501)}`,
    ]) {
      for (const size of [49_000, 49_000 * GROWTH_FACTOR]) {
        const text = input(size);
        const before = autolinkLiteralStats.steps;
        expect(extractMentionHandles(text)).toEqual(["ana"]);
        const steps = autolinkLiteralStats.steps - before;
        expect(steps).toBeGreaterThanOrEqual(size);
        expect(steps).toBeLessThanOrEqual(10 * text.length);
      }
    }
  }, 30_000);

  // NOTE: r23's repro: `".".repeat(50_000)` is exactly the description-length ceiling, with no
  // `>`, list marker, `[` or `*`/`_`/`~` for any guard above to see. `mdast-util-gfm-autolink-literal`
  // re-scans every text node with its own regex hunting for `www.`/protocol/email autolinks,
  // independent of micromark's own tokenizer (disabling micromark's constructs does nothing to
  // it), and pays a quadratic cost even when nothing ever resolves (measured ~985ms on this exact
  // input on Bun 1.4.2). Leaving it out of `GFM_MDAST_EXTENSIONS` entirely is what this measures,
  // up to four times the 50,000-character ceiling.
  linearGrowthTest(
    "pathological runs of dots stay fast with no autolink to resolve",
    "mentions: runs of dots",
  );

  // NOTE: r17's repro: `"*a ".repeat(8000) + "a* ".repeat(8000)` is 48,000 characters (inside the
  // 50,000-character limit) of nothing but unresolved emphasis openers and closers, and took
  // ~14.25s to parse (measured on Bun 1.4.2) — the blockquote guard above never sees it (no `>` at
  // all). The cost is `attention`, micromark's own construct for resolving `*`/`_` into
  // emphasis/strong: with nothing valid to pair, it re-scans its own candidate list per opener, an
  // O(n²) resolution over the whole run. `strikethrough` (`~~`) has its own resolver with the same
  // shape. Mention extraction never needed either: it only cares about separating code from
  // not-code, and text inside `*emphasis*` or `~~strikethrough~~` is exactly as much "text a viewer
  // reads" as text outside it, so `DISABLE_QUADRATIC_RESOLVERS` turns both constructs off entirely,
  // which is what these two rows exercise. Every other row is a family micromark ALSO resolves
  // after the initial tokenize pass (link/image brackets, code spans, autolinks) that r17's finding
  // named as needing the same check; none of them turned out to need a fix, and this table is what
  // proves that rather than assuming it. Each row grows from `size` repetitions to 32 times that,
  // and both sizes stay on the same side of every guard, so the ratio compares the same code path;
  // for the emphasis rows that puts the larger input past the 50,000-character limit, since half
  // the size would fall under the emphasis guard and parse down a different path. Each input ends
  // in a mention, found where the parse runs and dropped with it past the bracket guard. The `*` row closes with `a*` at the end of a
  // line: r17's `a* ` is also a list marker (`* `), so since r21's list guard it was rejected
  // before the parse and no longer reached the emphasis resolver it was written for.
  for (const family of [
    "emphasis *",
    "emphasis _",
    "strikethrough ~~",
    "link/image brackets [",
    "link brackets [a](",
    "code spans `",
    "autolink <",
  ]) {
    linearGrowthTest(
      `resolves adversarial ${family} input in linear time`,
      `mentions: ${family}`,
    );
  }
});

// NOTE: fazer-ai/projects#961 (docs/deletion.md, section 8). An erased account's `@handle` written as
// text becomes the tombstone's, only where it was a mention of theirs; everything else stays as it is.
describe("replaceMentions", () => {
  const theirs = new Set(["ana", "ana-bot"]);
  const swap = (text: string) => replaceMentions(text, theirs, "excluida-9");

  test("rewrites each mention of theirs and nothing else", () => {
    expect(swap("cc @ana e @Ana, valeu @ana.")).toBe(
      "cc @excluida-9 e @excluida-9, valeu @excluida-9.",
    );
    expect(swap("@ana-bot rodou")).toBe("@excluida-9 rodou");
  });

  test("leaves a longer handle with the same start alone", () => {
    expect(swap("@ana.maria e @anabela e @ana_b")).toBe(
      "@ana.maria e @anabela e @ana_b",
    );
  });

  test("leaves an address, code and a fenced block alone", () => {
    const text =
      "mande para ana@example.com, rode `@ana` e\n\n```\n@ana\n```\n\n**@ana** fim";
    expect(swap(text)).toBe(
      "mande para ana@example.com, rode `@ana` e\n\n```\n@ana\n```\n\n**@excluida-9** fim",
    );
  });

  // NOTE: Codex r1 on #964. The same reading as extractMentionHandles: a mention wrapped in a link
  // is one, and an `@` inside a URL is not.
  test("reads mentions the way extractMentionHandles does", () => {
    for (const text of [
      "cc @[ana](https://fazer.ai/u/ana) ok",
      "cc @ana https://fazer.ai/u/@ana obrigado",
      "**@ana**, _@ana_ e @ana.",
    ]) {
      const swapped = swap(text);
      expect(extractMentionHandles(swapped)).not.toContain("ana");
      expect(
        extractMentionHandles(swapped).filter((h) => h !== "excluida-9"),
      ).toEqual(extractMentionHandles(text).filter((h) => h !== "ana"));
    }
    expect(swap("cc @[ana](https://fazer.ai/u/ana) ok")).toBe(
      "cc @[excluida-9](https://fazer.ai/u/ana) ok",
    );
    expect(swap("cc @ana https://fazer.ai/u/@ana obrigado")).toBe(
      "cc @excluida-9 https://fazer.ai/u/@ana obrigado",
    );
    expect(swap("x \\*@ana\\* y")).toBe("x \\*@excluida-9\\* y");
    expect(swap("oi &#64;ana tudo")).toBe("oi &#64;excluida-9 tudo");
  });

  // NOTE: Codex r2 on #964. A decoded `@` never lands on a later handle, image alt text is read, and
  // a URL or a reference's key is never edited.
  test("maps each character to where it is written, and never edits a URL or a reference", () => {
    expect(swap("&#64;ana @banana")).toBe("&#64;excluida-9 @banana");
    expect(swap("![@ana](photo.png)")).toBe("![@excluida-9](photo.png)");
    expect(swap("<https://example.com/@ana>")).toBe(
      "<https://example.com/@ana>",
    );
    expect(swap("[@ana]\n\n[@ana]: https://example.com")).toBe(
      "[@ana]\n\n[@ana]: https://example.com",
    );
    expect(swap("_@ana_ e @ana")).toBe("_@excluida-9_ e @excluida-9");
  });

  // NOTE: fazer-ai/projects#1679.
  test.each([
    ["@a**na**, veja", "@e**xcluida-9**, veja"],
    ["@**an**a", "@**e**xcluida-9"],
    ["@a[na](https://fazer.ai/ana)", "@e[xcluida-9](https://fazer.ai/ana)"],
    ["@*a*~~n~~**a**", "@*e*~~x~~**cluida-9**"],
    ["@ana\\-bot e @ana", "@excluida-9 e @excluida-9"],
    ["@**ana**\\-bot", "@**e**xcluida-9"],
  ])("rewrites %s, split by markup, to %s", (text, expected) => {
    const theirMentions = extractMentionHandles(text);
    expect(theirMentions.every((h) => theirs.has(h))).toBe(true);
    expect(theirMentions).not.toEqual([]);
    expect(swap(text)).toBe(expected);
    expect(extractMentionHandles(expected)).toEqual(["excluida-9"]);
  });

  test("a longer handle split by markup, or in code, stays", () => {
    for (const text of [
      "@ana\\_maria",
      "@ana**maria**",
      "@a**na**.maria",
      "`@a**na**` e a**na**@example.com",
    ])
      expect(swap(text)).toBe(text);
  });

  test("returns the same text when nothing is theirs", () => {
    const text = "sem menção, só @bia";
    expect(swap(text)).toBe(text);
  });
});
