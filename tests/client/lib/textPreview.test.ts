import { describe, expect, test } from "bun:test";
import {
  JSON_MAX_ENTRIES,
  type JsonSource,
  jsonOpenOnArrival,
  MARKDOWN_PARSE_MAX_BYTES,
  MARKDOWN_PARSE_MAX_LINES,
  markdownBudgetStats,
  markdownTooLarge,
  parseDelimited,
  parseJsonSource,
  RENDER_BUDGET,
} from "@/client/lib/textPreview";

// NOTE: fazer-ai/projects#294 and Codex r1 on #299: the render budget's pure side.

describe("parseDelimited", () => {
  test("keeps at most maxColumns fields per row and reports the widest row", () => {
    const { rows, total, width } = parseDelimited(
      `${",".repeat(9999)}\nx\n"a,b",c\n`,
      ",",
      10,
      50,
    );
    expect(width).toBe(10_000);
    expect(total).toBe(3);
    expect(rows[0]?.length).toBe(50);
    expect(rows[2]).toEqual(["a,b", "c"]);
  });
});

describe("parseJsonSource", () => {
  test("keeps each number and literal as written and decodes strings as JSON.parse does", () => {
    expect(
      parseJsonSource(
        ' [9007199254740993, -0, 1e400, 1.0, true, null, "a\\u0041\\"b"] ',
      ),
    ).toEqual({
      type: "array",
      items: [
        { type: "number", source: "9007199254740993" },
        { type: "number", source: "-0" },
        { type: "number", source: "1e400" },
        { type: "number", source: "1.0" },
        { type: "literal", source: "true" },
        { type: "literal", source: "null" },
        { type: "string", value: 'aA"b' },
      ],
    });
  });

  test("an object keeps every entry in the file's order, a repeated key included", () => {
    expect(parseJsonSource('{"a":1,"k:\\"":{},"a":[false],"":"x"}')).toEqual({
      type: "object",
      entries: [
        ["a", { type: "number", source: "1" }],
        ['k:"', { type: "object", entries: [] }],
        ["a", { type: "array", items: [{ type: "literal", source: "false" }] }],
        ["", { type: "string", value: "x" }],
      ],
    });
  });

  test("reads JSON's four whitespace characters anywhere between tokens", () => {
    expect(parseJsonSource('\t{\r\n  "a" :\t[ 1 ,\n2 ]\r}\n')).toEqual({
      type: "object",
      entries: [
        [
          "a",
          {
            type: "array",
            items: [
              { type: "number", source: "1" },
              { type: "number", source: "2" },
            ],
          },
        ],
      ],
    });
  });

  test("a top-level scalar is its own document", () => {
    expect(parseJsonSource("-1.5E+3")).toEqual({
      type: "number",
      source: "-1.5E+3",
    });
    expect(parseJsonSource('"só"')).toEqual({ type: "string", value: "só" });
  });

  test("refuses what JSON.parse refuses", () => {
    for (const bad of ["", "{", '{"a":1,}', "[01]", "NaN", "'a'", "[1] x"]) {
      expect(() => parseJsonSource(bad)).toThrow(SyntaxError);
    }
  });

  test("a nesting deeper than any call stack is read without recursion", () => {
    const depth = 200_000;
    let node = parseJsonSource(`${"[".repeat(depth)}${"]".repeat(depth)}`);
    let levels = 1;
    while (node.type === "array" && node.items[0]) {
      node = node.items[0];
      levels++;
    }
    expect(levels).toBe(depth);
  });
});

function array(items: JsonSource[]): JsonSource {
  return { type: "array", items };
}

function zeros(count: number): JsonSource {
  return array(
    Array.from({ length: count }, () => ({ type: "number", source: "0" })),
  );
}

describe("jsonOpenOnArrival", () => {
  test("a small document opens two levels deep and folds nothing", () => {
    const c: JsonSource = {
      type: "object",
      entries: [["d", { type: "number", source: "1" }]],
    };
    const a = zeros(2);
    const b: JsonSource = { type: "object", entries: [["c", c]] };
    const value: JsonSource = {
      type: "object",
      entries: [
        ["a", a],
        ["b", b],
      ],
    };
    const { open, folded } = jsonOpenOnArrival(value);
    expect(open.has(value)).toBe(true);
    expect(open.has(a)).toBe(true);
    expect(open.has(b)).toBe(true);
    expect(open.has(c)).toBe(false);
    expect(folded).toBe(false);
  });

  test("opens children only while the values they draw fit the budget", () => {
    const children = Array.from({ length: 500 }, () => zeros(1000));
    const value = array(children);
    const { open, folded } = jsonOpenOnArrival(value);
    const opened = children.filter((child) => open.has(child)).length;
    expect(folded).toBe(true);
    expect(open.has(value)).toBe(true);
    expect(1 + 501 + opened * (JSON_MAX_ENTRIES + 1)).toBeLessThanOrEqual(
      RENDER_BUDGET,
    );
    expect(opened).toBeGreaterThan(0);
  });
});

describe("markdownTooLarge", () => {
  // NOTE: #298 (fazer-ai/projects#289) made every bare address a link in MarkdownView; the budget is
  // counted on the same parse, so a line of addresses draws as many links as it holds.
  test("bare addresses count as the links MarkdownView draws for them", () => {
    const addresses = "www.a.co ".repeat(RENDER_BUDGET + 1);
    expect(addresses.length).toBeLessThan(MARKDOWN_PARSE_MAX_BYTES);
    expect(markdownTooLarge(addresses)).toBe(true);
    expect(markdownTooLarge("www.a.co ".repeat(100))).toBe(false);
    expect(
      markdownTooLarge(`${"a@b.example ".repeat(RENDER_BUDGET + 1)}`),
    ).toBe(true);
  });

  test("a document with more marks than the budget is too large; ordinary prose is not", () => {
    expect(markdownTooLarge("- a\n".repeat(RENDER_BUDGET + 1))).toBe(true);
    expect(markdownTooLarge("*a* ".repeat(RENDER_BUDGET))).toBe(true);
    // NOTE: Codex r5 on #299: a table's rows are padded to its header, so a short file draws many cells.
    const padded = `${"|a".repeat(200)}|\n${"|-".repeat(200)}|\n${"|x\n".repeat(200)}`;
    expect(padded.length).toBeLessThan(2000);
    expect(markdownTooLarge(padded)).toBe(true);
    expect(
      markdownTooLarge(
        `${"|a".repeat(20)}|\n${"|-".repeat(20)}|\n${"|x\n".repeat(20)}`,
      ),
    ).toBe(false);
    // NOTE: table rows across many small tables add up, and are refused before the (superlinear) parse.
    const tables = Array.from(
      { length: 200 },
      () => `| a | b |\n| - | - |\n${"| 1 | 2 |\n".repeat(60)}\n`,
    ).join("");
    expect(markdownTooLarge(tables)).toBe(true);
    // NOTE: a row of pipes with no separator is one paragraph, not a table.
    expect(markdownTooLarge("| a ".repeat(RENDER_BUDGET + 1))).toBe(false);
    expect(markdownTooLarge(`# Título\n\n${"palavra ".repeat(10_000)}\n`)).toBe(
      false,
    );
  });
});

// NOTE: mutation round on the Codex r5 budget: what is counted, at the edge, with a small budget.
describe("markdownTooLarge, counted exactly", () => {
  test("a paragraph is one element; its text is none; the budget itself is still within", () => {
    expect(markdownTooLarge("palavras simples", 1)).toBe(false);
    expect(markdownTooLarge("palavras simples\n\noutro parágrafo", 1)).toBe(
      true,
    );
  });

  test("each mention in text is an element of its own", () => {
    expect(markdownTooLarge("@ana @bia @caio", 4)).toBe(false);
    expect(markdownTooLarge("@ana @bia @caio", 3)).toBe(true);
  });

  test("a row with more cells than the header is not counted as fewer than it holds", () => {
    const table = `| a |\n| - |\n${"| 1 | 2 | 3 | 4 |\n".repeat(3)}`;
    expect(markdownTooLarge(table, 18)).toBe(false);
    expect(markdownTooLarge(table, 17)).toBe(true);
  });

  test("a markdown MarkdownView would refuse to parse is too large, without throwing", () => {
    expect(markdownTooLarge(`${"> ".repeat(30_000)}a`)).toBe(true);
    // NOTE: few elements once parsed (one code block), but past MarkdownView's own bracket guard, so
    // MarkdownView would not format it either.
    expect(markdownTooLarge(`\`\`\`\n${"[".repeat(600)}\n\`\`\`\n`)).toBe(true);
  });
});

// NOTE: Codex r6 on #299: the parse's input is bounded without reading its syntax, and a file past the
// bound never reaches the parser (counted, not timed).
describe("markdownTooLarge, parse bound", () => {
  const parses = () => markdownBudgetStats.parses;

  test("the bound is the render budget in non-blank lines and 128 KiB, the sizes measured to parse fast", () => {
    expect(MARKDOWN_PARSE_MAX_LINES).toBe(RENDER_BUDGET);
    expect(MARKDOWN_PARSE_MAX_BYTES).toBe(128 * 1024);
  });

  test("Codex's repro, a table without leading pipes of 120,000 rows, is too large and is never parsed", () => {
    const repro = `a | b\n--- | ---\n${"1 | 2\n".repeat(120_000)}`;
    expect(repro.length).toBeLessThan(1024 * 1024);
    const before = parses();
    expect(markdownTooLarge(repro)).toBe(true);
    expect(parses()).toBe(before);
  });

  test("more non-blank lines than the bound, or more bytes, is refused unparsed; blank lines do not count", () => {
    const before = parses();
    expect(markdownTooLarge("a\n".repeat(MARKDOWN_PARSE_MAX_LINES + 1))).toBe(
      true,
    );
    expect(markdownTooLarge("a".repeat(MARKDOWN_PARSE_MAX_BYTES + 1))).toBe(
      true,
    );
    // NOTE: bytes, not characters: 2-byte characters reach the bound at half the length.
    expect(markdownTooLarge("é".repeat(MARKDOWN_PARSE_MAX_BYTES / 2 + 1))).toBe(
      true,
    );
    expect(parses()).toBe(before);
    expect(
      markdownTooLarge(`a\n\n${"\n".repeat(MARKDOWN_PARSE_MAX_LINES)}`),
    ).toBe(false);
    expect(markdownTooLarge("a\n".repeat(MARKDOWN_PARSE_MAX_LINES))).toBe(
      false,
    );
    expect(markdownTooLarge("a".repeat(MARKDOWN_PARSE_MAX_BYTES))).toBe(false);
    expect(parses()).toBe(before + 3);
  });
});
