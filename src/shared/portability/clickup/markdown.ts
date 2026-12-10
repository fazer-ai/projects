// NOTE: ClickUp text into GFM (docs/portability.md 6.2): a comment's rich segments, a task's plain
// text (the CSV's Task Content and the API's `text_content` fallback) and a checklist. A comment's
// rich text is a Quill delta: runs of text with inline attributes (bold, italic, strike, code, link),
// and each line's block attributes (list, header, quote, code block) carried by the newline run
// that ends it. Everything the person typed is escaped, so it reads back as typed.

import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { MICROMARK_LITERAL_AUTOLINKS } from "@/shared/autolinkLiteral";
import {
  GFM_MDAST_EXTENSIONS,
  markdownTooComplexToRender,
} from "@/shared/markdown";
import type {
  ClickUpChecklist,
  ClickUpChecklistItem,
  ClickUpCommentSegment,
} from "@/shared/portability/clickup/types";
import {
  closeOpenBlocks,
  escapeParagraph,
  escapeText,
} from "@/shared/portability/markdown-text";

const DESTINATION_ESCAPES: Record<string, string> = {
  " ": "%20",
  "(": "%28",
  ")": "%29",
  "<": "%3C",
  ">": "%3E",
  "\r": "%0D",
  "\n": "%0A",
};
const destination = (url: string) =>
  url.replace(/[ ()<>\r\n\\&]/g, (c) => DESTINATION_ESCAPES[c] ?? `\\${c}`);

// NOTE: A run of inline code: the fence is one backtick longer than the longest run inside it, and
// padded when the text starts or ends with one, as CommonMark asks.
function inlineCode(text: string): string {
  const longest = Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((r) => r.length),
  );
  const fence = "`".repeat(longest + 1);
  // NOTE: CommonMark strips one space from each end of a code span that has one at both, so such a
  // span gets a pad of its own to keep them.
  const pad =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.startsWith(" ") && text.endsWith(" ") && text.trim() !== "")
      ? " "
      : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

type Mark = "bold" | "italic" | "strike";
const MARKS: Mark[] = ["bold", "italic", "strike"];
// NOTE: Asterisks, not underscores: `*` opens and closes inside a word (`file*name*.txt`), `_` does not.
const DELIMITER: Record<Mark, string> = {
  bold: "**",
  italic: "*",
  strike: "~~",
};

// NOTE: One run of a line: its markdown (escaped text, inline code or a link, drawn whole), the text
// it reads as, and the emphasis over it.
interface Run {
  content: string;
  raw: string;
  marks: Mark[];
  atomic: boolean;
  code?: boolean;
}

function runOf(segment: ClickUpCommentSegment, text: string): Run {
  const attrs = segment.attributes ?? {};
  const marks = MARKS.filter((m) => attrs[m] === true);
  if (attrs.code && text.trim())
    return {
      content: inlineCode(text),
      raw: text,
      marks,
      atomic: true,
      code: true,
    };
  const escaped = escapeText(text);
  if (typeof attrs.link === "string" && attrs.link && text.trim())
    return {
      content: `[${escaped.replace(/\r?\n/g, " ")}](${destination(attrs.link)})`,
      raw: text.replace(/\r?\n/g, " "),
      marks,
      atomic: true,
    };
  return { content: bangBeforeNext(escaped), raw: text, marks, atomic: false };
}

// NOTE: A text that ends in `!` before a link written right after it would turn the link into an
// image (`![label](url)`), so that last `!` is escaped; it reads back as the same `!`.
function bangBeforeNext(escaped: string): string {
  const end = escaped.length - trailingSpace(escaped);
  if (escaped[end - 1] !== "!") return escaped;
  return `${escaped.slice(0, end - 1)}\\!${escaped.slice(end)}`;
}

// NOTE: The whitespace at either end of a text, counted by a scan from each end: the regexes that
// did it (`\s*$`, a lazy middle before `(\s*)$`) re-read a run of spaces from every position in it,
// quadratic on a long one.
const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);
function trailingSpace(text: string): number {
  let n = 0;
  while (n < text.length && isSpace(text[text.length - 1 - n])) n++;
  return n;
}
function splitSpace(text: string): [string, string, string, string] {
  let lead = 0;
  while (lead < text.length && isSpace(text[lead])) lead++;
  const trail = lead === text.length ? 0 : trailingSpace(text);
  return [
    text,
    text.slice(0, lead),
    text.slice(lead, text.length - trail),
    text.slice(text.length - trail),
  ];
}

// NOTE: The emphasis of a line as one stack across its runs, so two neighbours with the same mark
// share one pair of delimiters (`**ab**`, never `**a****b**`), a mark is closed before the spaces
// that end a run and opened after the ones that start the next, since a delimiter must touch text.
function renderRuns(runs: Run[]): string {
  const parts: string[] = [];
  const open: Mark[] = [];
  // NOTE: The spaces that end the text so far are held apart until the next run, so a closing
  // delimiter goes before them without re-cutting what was already written.
  let spaces = "";
  const close = (from: number) => {
    for (const mark of open.splice(from).reverse()) parts.push(DELIMITER[mark]);
  };
  for (const run of runs) {
    const [, lead = "", core = "", trail = ""] = run.atomic
      ? ["", "", run.content, ""]
      : splitSpace(run.content);
    if (!core) {
      spaces += run.content;
      continue;
    }
    const keep = open.findIndex((m) => !run.marks.includes(m));
    if (keep >= 0) close(keep);
    parts.push(spaces, lead);
    for (const mark of run.marks)
      if (!open.includes(mark)) {
        open.push(mark);
        parts.push(DELIMITER[mark]);
      }
    parts.push(core);
    spaces = trail;
  }
  close(0);
  parts.push(spaces);
  return parts.join("");
}

// NOTE: Some emphasis CommonMark cannot draw where it falls (a bold run that ends on a full stop with
// a letter right after it, `**a.**b`, reads as literal asterisks). The line is parsed back, and when
// its text is not the text ClickUp had, the line comes over plain: the words are kept, the styling
// that would have garbled them is not.
function inlineLine(runs: Run[]): string {
  for (const run of runs) if (run.code) run.content = inlineCode(run.raw);
  const raw = runs.map((r) => r.raw).join("");
  const rendered = renderRuns(runs);
  if (!runs.some((r) => r.marks.length) || markdownTooComplexToRender(rendered))
    return rendered;
  // NOTE: Parsed without literal autolinks, micromark's and mdast's alike: they are quadratic on a
  // long run of punctuation after an address (docs/collaboration.md), and an address left as text
  // reads back as the same text, which is all this check compares.
  const tree = fromMarkdown(paragraphStart(rendered), {
    extensions: [gfm(), { disable: { null: MICROMARK_LITERAL_AUTOLINKS } }],
    mdastExtensions: GFM_MDAST_EXTENSIONS,
  });
  const plain = (node: {
    type: string;
    value?: string;
    children?: unknown[];
  }): string =>
    node.type === "text" || node.type === "inlineCode"
      ? (node.value ?? "")
      : (node.children ?? []).map((c) => plain(c as { type: string })).join("");
  return plain(tree).trim() === raw.trim() ? rendered : plainLine(runs);
}

// NOTE: The line without its emphasis: the same runs with no marks, so code runs that only their
// emphasis kept apart are merged into one span again, and text escaped as the styled line was.
function plainLine(runs: Run[]): string {
  const plain: Run[] = [];
  for (const run of runs)
    pushRun(plain, {
      ...run,
      marks: [],
      content: run.atomic ? run.content : bangBeforeNext(escapeText(run.raw)),
    });
  for (const run of plain) if (run.code) run.content = inlineCode(run.raw);
  return plain.map((r) => r.content).join("");
}

// NOTE: Two code runs side by side with the same emphasis would be two code spans touching
// (`` `foo``bar` ``), which CommonMark reads as one span with backticks inside, so they are one span.
function pushRun(runs: Run[], run: Run) {
  const last = runs[runs.length - 1];
  if (
    run.code &&
    last?.code &&
    last.marks.length === run.marks.length &&
    last.marks.every((m) => run.marks.includes(m))
  ) {
    // NOTE: The fence is drawn once per line (`inlineLine`), not per merge, so many code segments in a
    // row stay linear.
    last.raw += run.raw;
    return;
  }
  runs.push(run);
}

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "item"; marker: string; text: string; indent: number }
  | { kind: "continuation"; marker: string; text: string; indent: number }
  | { kind: "break"; quote: boolean; text: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "quote"; text: string }
  | { kind: "code"; text: string };

function blockOf(
  attrs: ClickUpCommentSegment["attributes"],
  text: string,
  raw: string,
): Block {
  const list = typeof attrs?.list === "string" ? attrs.list : attrs?.list?.list;
  if (attrs?.["code-block"]) return { kind: "code", text: raw };
  // NOTE: Capped, so a hostile depth cannot push an item past the indentation of a code block's worth
  // of levels into a wall of spaces.
  const indent = Math.min(
    Math.max(0, Math.trunc(Number(attrs?.indent) || 0)),
    MAX_INDENT,
  );
  const item = (marker: string) =>
    attrs?.continues
      ? ({ kind: "continuation", marker, text, indent } as const)
      : ({ kind: "item", marker, text, indent } as const);
  if (list === "bullet") return item("-");
  if (list === "ordered") return item("1.");
  if (list === "checked") return item("- [x]");
  if (list === "unchecked") return item("- [ ]");
  const level = Number(attrs?.header);
  if (Number.isInteger(level) && level >= 1 && level <= 6)
    return { kind: "heading", level, text };
  // NOTE: A line after an explicit line break goes on the paragraph (or quote) above it.
  if (attrs?.continues)
    return { kind: "break", quote: !!attrs.blockquote, text };
  if (attrs?.blockquote) return { kind: "quote", text };
  return { kind: "paragraph", text };
}

const MAX_INDENT = 8;

// NOTE: A line's text that opens a block by itself (a `#`, a `>`, a `-`, `1.`) is escaped at its start
// when it is a paragraph, so it stays the text it was.
const paragraphStart = (text: string) =>
  text.replace(/^([#>+=-])/, "\\$1").replace(/^(\d{1,9})([.)])/, "$1\\$2");

// NOTE: A line's text, whatever block it lands in, reads back as written: what would open a block at
// its start is escaped (so an item `---` is not a rule and `# x` not a heading), and its leading
// spaces and tabs become character references, so an indent never makes it a code block.
const lineText = (text: string) =>
  paragraphStart(text.replace(/\r?\n/g, " ")).replace(/^[ \t]+/, (ws) =>
    [...ws].map((c) => (c === "\t" ? "&#9;" : "&#32;")).join(""),
  );

// NOTE: A heading's closing `#` sequence is optional in CommonMark and dropped when present, so a
// heading that ends in hashes (`alpha #`) has them escaped to keep them.
const headingText = (text: string) => escapeTrailingHashes(lineText(text));

// NOTE: One scan from the end (a lookahead per `#` re-read the rest of the run at every one of them,
// quadratic on a long run of hashes): past the trailing spaces and tabs, every `#` of the run there
// is escaped.
function escapeTrailingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  let start = end;
  while (start > 0 && text[start - 1] === "#") start--;
  if (start === end) return text;
  return `${text.slice(0, start)}${"\\#".repeat(end - start)}${text.slice(end)}`;
}

function render(blocks: Block[]): string {
  const out: string[] = [];
  let previous: Block["kind"] | null = null;
  // NOTE: The source depths of the items the next one may hang from, outermost first; an item's drawn
  // level is its place here. A deeper item goes one level below the last, a sibling beside it, and
  // a list starts at the top whatever its first depth, so no level is left without the item it hangs
  // from and the items after a missing ancestor keep how they relate to each other.
  let open: number[] = [];
  const settle = (depth: number) => {
    while (open.length && (open[open.length - 1] ?? 0) > depth) open.pop();
    if ((open[open.length - 1] ?? -1) < depth) open.push(depth);
    return open.length - 1;
  };
  let code: string[] = [];
  const flushCode = () => {
    if (!code.length) return;
    const body = code.join("\n");
    const longest = Math.max(
      2,
      ...(body.match(/^ {0,3}(`{3,}|~{3,})/gm) ?? []).map(
        (r) => r.trim().length,
      ),
    );
    const fence = "`".repeat(longest + 1);
    out.push(`${fence}\n${body}\n${fence}`);
    code = [];
  };
  for (const block of blocks) {
    if (block.kind === "code") {
      code.push(block.text);
      previous = "code";
      continue;
    }
    flushCode();
    if (block.kind === "paragraph" && !block.text.trim()) {
      previous = null;
      continue;
    }
    if (block.kind === "break") {
      const after = block.quote ? "quote" : "paragraph";
      if (previous === after && out.length) {
        out[out.length - 1] +=
          `\\\n${block.quote ? "> " : ""}${lineText(block.text)}`;
        continue;
      }
      if (!block.text.trim()) continue;
      out.push(`${block.quote ? "> " : ""}${lineText(block.text)}`);
      previous = after;
      continue;
    }
    if (block.kind === "continuation") {
      const inList = previous === "item" || previous === "continuation";
      if (!inList || !out.length || !block.text.trim()) {
        if (!inList && block.text.trim()) {
          out.push(lineText(block.text));
          previous = "paragraph";
        }
        continue;
      }
      // NOTE: The item it belongs to is at most as deep as the last item drawn. On that item's own
      // line it is a hard break inside it; after deeper items it is a paragraph of its own, indented
      // to its item's content, which a blank line keeps out of the items above it.
      const sameItem = block.indent >= (open[open.length - 1] ?? 0);
      while (open.length > 1 && (open[open.length - 1] ?? 0) > block.indent)
        open.pop();
      const level = open.length - 1;
      const pad = " ".repeat(3 * level + (block.marker === "1." ? 3 : 2));
      out[out.length - 1] += sameItem
        ? `\\\n${pad}${lineText(block.text)}`
        : `\n\n${pad}${lineText(block.text)}`;
      previous = "continuation";
      continue;
    }
    let level = 0;
    if (block.kind === "item") {
      if (previous !== "item" && previous !== "continuation") open = [];
      level = settle(block.indent);
    }
    const line =
      block.kind === "item"
        ? // NOTE: Three spaces a level: past the content of a `- ` or a `1. ` above it, and short of
          // the four more that would make it code.
          `${"   ".repeat(level)}${block.marker} ${lineText(block.text)}`
        : block.kind === "heading"
          ? `${"#".repeat(block.level)} ${headingText(block.text)}`
          : block.kind === "quote"
            ? `> ${lineText(block.text)}`
            : lineText(block.text);
    const joins =
      (block.kind === "item" &&
        (previous === "item" || previous === "continuation")) ||
      (block.kind === "quote" && previous === "quote");
    if (joins && out.length) out[out.length - 1] += `\n${line}`;
    else out.push(line);
    previous = block.kind;
  }
  flushCode();
  return out.join("\n\n");
}

// NOTE: An emoticon segment's `code` is its code points in hex (`1f44d`, `1f44d-1f3fb`), or null when
// it is not one.
function emoticon(code: string | null | undefined): string | null {
  if (!code || !/^[0-9a-f]{1,6}(?:-[0-9a-f]{1,6})*$/i.test(code)) return null;
  const points = code.split("-").map((p) => Number.parseInt(p, 16));
  if (points.some((p) => p > 0x10ffff)) return null;
  return String.fromCodePoint(...points);
}

// NOTE: Null when the segments say nothing, or hold one this cannot draw, so the caller falls back
// to `comment_text`.
export function commentMarkdown(
  segments: ClickUpCommentSegment[] | undefined,
): string | null {
  if (!segments?.length) return null;
  const blocks: Block[] = [];
  let runs: Run[] = [];
  const raw = () => runs.map((r) => r.raw).join("");
  for (const segment of segments) {
    if (segment.type === "tag" && segment.user) {
      const name = `@${segment.user.username || segment.user.email || ""}`;
      runs.push({
        content: escapeText(name),
        raw: name,
        marks: [],
        atomic: true,
      });
      continue;
    }
    if (segment.text === undefined || segment.text === null) {
      const emoji =
        segment.type === "emoticon" ? emoticon(segment.emoticon?.code) : null;
      // NOTE: A segment with no text that is not one we can draw (an attachment, a task link, a kind
      // ClickUp adds later) would be dropped in silence; the caller falls back to `comment_text`,
      // ClickUp's own plain rendering of the whole comment, instead.
      if (emoji === null) return null;
      runs.push({ content: emoji, raw: emoji, marks: [], atomic: true });
      continue;
    }
    const pieces = segment.text.split("\n");
    pieces.forEach((piece, i) => {
      if (piece) pushRun(runs, runOf(segment, piece));
      if (i < pieces.length - 1) {
        // NOTE: The block attributes of a line ride on the newline that ends it.
        blocks.push(blockOf(segment.attributes, inlineLine(runs), raw()));
        runs = [];
      }
    });
  }
  if (runs.length) blocks.push({ kind: "paragraph", text: inlineLine(runs) });
  const markdown = render(blocks).trim();
  return markdown ? closeOpenBlocks(markdown) : null;
}

// NOTE: Plain text as typed: each line escaped as a paragraph's text, its leading spaces and tabs
// kept as character references (markdown would drop them, or read four as code), a line break kept
// as a hard break, and a blank line as the paragraph break it was.
export function plainTextMarkdown(
  text: string | null | undefined,
): string | null {
  if (!text?.trim()) return null;
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd()
    .split(/\n[ \t]*\n+/)
    .map((paragraph) =>
      paragraph
        .split("\n")
        .map((line) => {
          const body = line.trim();
          if (!body) return "";
          const lead = line.slice(0, line.length - line.trimStart().length);
          return `${[...lead].map((c) => (c === "\t" ? "&#9;" : "&#32;")).join("")}${escapeParagraph(body)}`;
        })
        .filter(Boolean)
        .join("\\\n"),
    )
    .filter(Boolean)
    .join("\n\n");
}

const byOrder = <T extends { orderindex?: number | string | null }>(
  a: T,
  b: T,
) => Number(a.orderindex ?? 0) - Number(b.orderindex ?? 0);

function itemLines(items: ClickUpChecklistItem[], depth: number): string[] {
  return [...items].sort(byOrder).flatMap((item) => {
    const indent = "  ".repeat(depth);
    // NOTE: A ClickUp checklist item is plain text, so it is escaped as data.
    const body = lineText(escapeText(item.name.trim()));
    return [
      `${indent}- [${item.resolved ? "x" : " "}] ${body}`,
      ...itemLines(item.children ?? [], depth + 1),
    ];
  });
}

// NOTE: Each checklist a `### name` with its items as a task list, nested items indented under their
// parent, ticked as they were.
export function checklistMarkdown(lists: ClickUpChecklist[]): string | null {
  if (!lists.length) return null;
  return [...lists]
    .sort(byOrder)
    .map((list) =>
      [
        `### ${headingText(escapeText(list.name.trim()))}`,
        ...itemLines(topLevel(list.items ?? []), 0),
      ].join("\n"),
    )
    .join("\n\n");
}

// NOTE: ClickUp gives a nested item inside its parent's `children`, and on some answers also in the
// flat list with `parent` set. Both are read into one tree, each item once, so none is written twice
// and none is lost when only one of the two shapes is there.
function topLevel(items: ClickUpChecklistItem[]): ClickUpChecklistItem[] {
  const byId = new Map<string, ClickUpChecklistItem>();
  const parentOf = new Map<string, string>();
  const visit = (item: ClickUpChecklistItem, parent: string | null) => {
    if (!byId.has(item.id)) byId.set(item.id, item);
    const owner = parent ?? item.parent ?? null;
    if (owner && owner !== item.id && !parentOf.has(item.id))
      parentOf.set(item.id, owner);
    for (const child of item.children ?? []) visit(child, item.id);
  };
  for (const item of items) visit(item, null);
  const childrenOf = new Map<string, ClickUpChecklistItem[]>();
  const roots: ClickUpChecklistItem[] = [];
  for (const item of byId.values()) {
    const parent = parentOf.get(item.id);
    if (parent && byId.has(parent) && !descends(parent, item.id, parentOf)) {
      const held = childrenOf.get(parent) ?? [];
      held.push(item);
      childrenOf.set(parent, held);
    } else roots.push(item);
  }
  const build = (item: ClickUpChecklistItem): ClickUpChecklistItem => ({
    ...item,
    children: (childrenOf.get(item.id) ?? []).map(build),
  });
  return roots.map(build);
}

// NOTE: Whether `node` sits under `ancestor`, so a loop of `parent` fields cannot nest forever.
function descends(
  node: string,
  ancestor: string,
  parentOf: Map<string, string>,
): boolean {
  const seen = new Set<string>();
  for (let at: string | undefined = node; at; at = parentOf.get(at)) {
    if (at === ancestor) return true;
    if (seen.has(at)) return false;
    seen.add(at);
  }
  return false;
}
