import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import {
  autolinkLiteralLinks,
  autolinkLiteralSyntax,
} from "@/shared/autolinkLiteral";
import {
  GFM_MDAST_EXTENSIONS,
  markdownTooComplexToRender,
} from "@/shared/markdown";

// NOTE: fazer-ai/projects#294. The pure side of the viewer's text previews: a CSV or TSV read into rows,
// as RFC 4180 says (a quoted field keeps its delimiters, line breaks and doubled quotes), and how much of
// a file the viewer draws before it says the rest is in the download.

// NOTE: One budget for every preview (Codex r1 on #299): the most lines, table cells or JSON values a
// preview mounts at once. The byte cap does not bound it: 11 KB of commas is a header of 10,000 columns,
// and 1 MiB of `[0,0,...]` half a million values.
export const RENDER_BUDGET = 10_000;
export const TEXT_MAX_LINES = RENDER_BUDGET;
export const TABLE_MAX_ROWS = 500;
export const TABLE_MAX_COLUMNS = 50;
export const JSON_MAX_ENTRIES = 1000;
export const JSON_OPEN_DEPTH = 2;

// NOTE: The first `maxRows` rows (the header among them), each cut to its first `maxColumns` fields,
// with how many rows the text holds and how many columns its widest row has. A last line with nothing
// on it is the file's final line break, not a row. Line endings arrive normalized to `\n`.
export function parseDelimited(
  text: string,
  delimiter: "," | "\t",
  maxRows: number,
  maxColumns = Number.POSITIVE_INFINITY,
): { rows: string[][]; total: number; width: number } {
  const rows: string[][] = [];
  let total = 0;
  let width = 0;
  let row: string[] = [];
  let fields = 0;
  let field = "";
  let quoted = false;
  let started = false;
  const endField = () => {
    if (fields < maxColumns) row.push(field);
    fields += 1;
    field = "";
  };
  const endRow = () => {
    endField();
    total += 1;
    width = Math.max(width, fields);
    if (rows.length < maxRows) rows.push(row);
    row = [];
    fields = 0;
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") {
      quoted = true;
      started = true;
    } else if (char === delimiter) {
      endField();
      started = true;
    } else if (char === "\n") {
      endRow();
    } else {
      field += char;
      started = true;
    }
  }
  if (started || field !== "" || fields > 0) endRow();
  return { rows, total, width };
}

// NOTE: The text's lines, a final line break not counting as an empty last line. Line endings arrive
// normalized to `\n` (`fetchAttachmentText`).
export function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// NOTE: A JSON document as the file writes it (Codex r7 on #299). `JSON.parse` loses what the tree must
// show: it rounds 9007199254740993, turns 1e400 into Infinity, drops the sign of -0, rewrites 1.0 and
// 1E2, and keeps only the last value of a key the file repeats. So a number or a literal keeps its
// source text and an object keeps every entry, repeated keys included, in the file's order.
export type JsonSource =
  | { type: "string"; value: string }
  | { type: "number" | "literal"; source: string }
  | { type: "array"; items: JsonSource[] }
  | { type: "object"; entries: [string, JsonSource][] };

const JSON_SCALAR =
  /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
const JSON_SPACE = " \t\n\r";

// NOTE: `JSON.parse` judges validity, so the walk that follows reads a valid document and only has to
// keep its spelling. The walk is iterative: 1 MiB of `[` nests deeper than any call stack. A string's
// value is `JSON.parse` of its own literal, so escapes decode exactly as the platform decodes them.
export function parseJsonSource(text: string): JsonSource {
  JSON.parse(text);
  const stack: { node: JsonSource; key: string | null }[] = [];
  let root: JsonSource | undefined;
  const place = (value: JsonSource) => {
    const top = stack[stack.length - 1];
    if (!top) root = value;
    else if (top.node.type === "array") top.node.items.push(value);
    else if (top.node.type === "object") {
      top.node.entries.push([top.key ?? "", value]);
      top.key = null;
    }
  };
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    if (char === "{" || char === "[") {
      const node: JsonSource =
        char === "{"
          ? { type: "object", entries: [] }
          : { type: "array", items: [] };
      place(node);
      stack.push({ node, key: null });
      at++;
    } else if (char === "}" || char === "]") {
      stack.pop();
      at++;
    } else if (char === '"') {
      let end = at + 1;
      while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      const value = JSON.parse(text.slice(at, end + 1)) as string;
      const top = stack[stack.length - 1];
      if (top?.node.type === "object" && top.key === null) top.key = value;
      else place({ type: "string", value });
      at = end + 1;
    } else if (char === "," || char === ":" || JSON_SPACE.includes(char)) {
      at++;
    } else {
      JSON_SCALAR.lastIndex = at;
      const source = JSON_SCALAR.exec(text)?.[0];
      if (!source) throw new SyntaxError(`Unexpected ${char} at ${at}`);
      const literal = char === "t" || char === "f" || char === "n";
      place({ type: literal ? "literal" : "number", source });
      at += source.length;
    }
  }
  return root as JsonSource;
}

// NOTE: Which objects and arrays of a JSON open on arrival: breadth first, down to `JSON_OPEN_DEPTH`,
// while the values they draw fit the budget; the rest arrive folded and open one at a time, each
// drawing at most `JSON_MAX_ENTRIES`. `folded` says the budget closed something.
export function jsonOpenOnArrival(
  value: JsonSource,
  budget = RENDER_BUDGET,
): { open: WeakSet<JsonSource>; folded: boolean } {
  const open = new WeakSet<JsonSource>();
  let drawn = 1;
  let folded = false;
  const queue: [JsonSource, number][] = [];
  if (value.type === "array" || value.type === "object") queue.push([value, 0]);
  for (let at = 0; at < queue.length; at++) {
    const [node, depth] = queue[at] as [JsonSource, number];
    const children = jsonChildren(node);
    const cost = Math.min(children.length, JSON_MAX_ENTRIES) + 1;
    if (drawn + cost > budget) {
      folded = true;
      continue;
    }
    drawn += cost;
    open.add(node);
    if (depth + 1 >= JSON_OPEN_DEPTH) continue;
    for (const child of children.slice(0, JSON_MAX_ENTRIES)) {
      if (child.type === "array" || child.type === "object") {
        queue.push([child, depth + 1]);
      }
    }
  }
  return { open, folded };
}

export function jsonChildren(node: JsonSource): JsonSource[] {
  if (node.type === "array") return node.items;
  if (node.type === "object") return node.entries.map(([, child]) => child);
  return [];
}

// NOTE: How much markdown the budget check parses at all (Codex r6 on #299). GFM's parse costs more
// per byte than its input suggests (measured on a loaded machine, logs in the round: 128 KiB of a
// 20-column table 380-500 ms, of `*a* _b_` lines 580-670 ms, of prose 60-80 ms; a 1 MiB table 13 s),
// and no table syntax check catches every shape (a table without leading pipes is still a table). So
// the bound is syntax-free: more non-blank lines than the render budget, or more bytes than this, is
// shown as its source without parsing. Every rendered block takes at least one line, so a file past
// the line bound could only fit the budget as a few very long paragraphs, which the source view shows
// just as well.
export const MARKDOWN_PARSE_MAX_LINES = RENDER_BUDGET;
export const MARKDOWN_PARSE_MAX_BYTES = 128 * 1024;

// NOTE: A test seam: how many times the budget check has parsed, so a test tells "refused before the
// parse" from "parsed and over the budget" without timing either (docs/testing.md).
export const markdownBudgetStats = { parses: 0 };

function withinParseBound(text: string): boolean {
  if (new TextEncoder().encode(text).byteLength > MARKDOWN_PARSE_MAX_BYTES) {
    return false;
  }
  let lines = 0;
  for (const line of text.split("\n")) {
    if (line.trim() !== "" && ++lines > MARKDOWN_PARSE_MAX_LINES) return false;
  }
  return true;
}

// NOTE: Whether a markdown would draw more than the budget, measured on the tree MarkdownView renders
// and not estimated from the source (Codex r5 on #299: GFM pads every table row to the header's width,
// so 1,200 bytes of `|a|a|...` draw 40,200 cells). The same parse as MarkdownView (micromark's GFM,
// `GFM_MDAST_EXTENSIONS` and the linear bare-address links of #298), walked without recursion, stopping as soon as the count passes the budget.
// Every node but text and the root becomes an element; a table row draws as many cells as its table
// has columns, whatever it holds; a mention in text is a span of its own. A markdown past the parse
// bound above, or one MarkdownView would refuse to parse (`markdownTooComplexToRender`), is too large
// without parsing. The viewer runs this after the text is on screen, never while rendering.
export function markdownTooLarge(
  text: string,
  budget = RENDER_BUDGET,
): boolean {
  if (!withinParseBound(text)) return true;
  if (markdownTooComplexToRender(text)) return true;
  markdownBudgetStats.parses += 1;
  const tree = fromMarkdown(text, {
    extensions: [gfm(), autolinkLiteralSyntax()],
    mdastExtensions: [GFM_MDAST_EXTENSIONS, autolinkLiteralLinks()],
  }) as MarkdownNode;
  let drawn = 0;
  const stack: { node: MarkdownNode; columns: number }[] = [
    { node: tree, columns: 0 },
  ];
  while (stack.length > 0) {
    const { node, columns } = stack.pop() as {
      node: MarkdownNode;
      columns: number;
    };
    if (node.type === "text") {
      drawn += node.value?.match(/@/g)?.length ?? 0;
    } else if (node.type !== "root") {
      drawn += 1;
    }
    const children = node.children ?? [];
    if (node.type === "tableRow") {
      drawn += Math.max(0, columns - children.length);
    }
    if (drawn > budget) return true;
    const width = node.type === "table" ? (node.align?.length ?? 0) : columns;
    for (const child of children) stack.push({ node: child, columns: width });
  }
  return false;
}

interface MarkdownNode {
  type: string;
  value?: string;
  align?: unknown[] | null;
  children?: MarkdownNode[];
}
