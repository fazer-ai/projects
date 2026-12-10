// NOTE: Asana's rich text (`html_notes`, `html_text`) to GFM (docs/portability.md 6.3). Asana documents
// a closed subset inside a `<body>` (developers.asana.com/docs/rich-text): `strong`, `em`/`i`, `u`, `s`,
// `code`, `a`, `blockquote`, `pre`, `ol`/`ul`/`li`, and in a task description `h1`, `h2`, `hr`, `img`,
// `table`/`tr`/`td`. Only those are drawn; any other tag is read for its text, which is what "the rest
// becomes text" means, and Asana says to expect new ones. The tokenizer is ours and linear: one pass of
// `indexOf`, no regex that backtracks over the input, a depth cap, and no HTML ever reaches the output,
// since every piece of text goes through the same escaping as ClickUp's comments.

import { commentMarkdown } from "@/shared/portability/clickup/markdown";
import type { ClickUpCommentSegment } from "@/shared/portability/clickup/types";

type Attributes = NonNullable<ClickUpCommentSegment["attributes"]>;

interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
type Node = Element | string;

const VOID = new Set(["br", "hr", "img"]);
// NOTE: Deeper than any document a person writes; past it the rest is read as text of the last level.
const MAX_DEPTH = 64;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decode(text: string): string {
  if (!text.includes("&")) return text;
  let out = "";
  let at = 0;
  while (at < text.length) {
    const amp = text.indexOf("&", at);
    if (amp < 0) break;
    // NOTE: An entity is short, so its `;` is looked for only that far: a search to the end from every
    // `&` would read a run of them once per `&`.
    let semi = -1;
    for (let i = amp + 1; i < text.length && i <= amp + 10; i++)
      if (text[i] === ";") {
        semi = i;
        break;
      }
    out += text.slice(at, amp);
    const name = semi > amp ? text.slice(amp + 1, semi) : "";
    let value: string | undefined;
    if (/^#\d{1,7}$/.test(name)) value = codePoint(Number(name.slice(1)));
    else if (/^#x[0-9a-f]{1,6}$/i.test(name))
      value = codePoint(Number.parseInt(name.slice(2), 16));
    else value = Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : undefined;
    if (value === undefined) {
      out += "&";
      at = amp + 1;
    } else {
      out += value;
      at = semi + 1;
    }
  }
  return out + text.slice(at);
}

const codePoint = (n: number) =>
  n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff)
    ? String.fromCodePoint(n)
    : "�";

function attributesOf(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let at = 0;
  while (at < source.length) {
    while (at < source.length && /[\s/]/.test(source[at] ?? "")) at++;
    let end = at;
    while (end < source.length && !/[\s=/>]/.test(source[end] ?? "")) end++;
    const name = source.slice(at, end).toLowerCase();
    if (!name) break;
    at = end;
    while (at < source.length && /\s/.test(source[at] ?? "")) at++;
    let value = "";
    if (source[at] === "=") {
      at++;
      while (at < source.length && /\s/.test(source[at] ?? "")) at++;
      const quote = source[at];
      if (quote === '"' || quote === "'") {
        const close = source.indexOf(quote, at + 1);
        const stop = close < 0 ? source.length : close;
        value = source.slice(at + 1, stop);
        at = stop + 1;
      } else {
        let stop = at;
        while (stop < source.length && !/\s/.test(source[stop] ?? "")) stop++;
        value = source.slice(at, stop);
        at = stop;
      }
    }
    attrs[name] = decode(value);
  }
  return attrs;
}

// NOTE: A closing tag ends the nearest open element of its name and every one opened inside it; one
// with no open element of its name is dropped. Comments and declarations are skipped.
// NOTE: Where a tag that opens at `from` ends: the first `>` outside a quoted attribute value, which
// may hold one (`href="?q=a>b"`). A quote opens a value only after `=`; -1 when nothing closes it.
function tagEnd(html: string, from: number): number {
  let last = "";
  for (let i = from; i < html.length; i++) {
    const ch = html[i] as string;
    if (ch === ">") return i;
    if ((ch === '"' || ch === "'") && last === "=") {
      const close = html.indexOf(ch, i + 1);
      if (close < 0) return -1;
      i = close;
      last = ch;
      continue;
    }
    if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") last = ch;
  }
  return -1;
}

export function parseHtml(html: string): Element {
  const root: Element = { tag: "#root", attrs: {}, children: [] };
  const stack: Element[] = [root];
  let at = 0;
  while (at < html.length) {
    const lt = html.indexOf("<", at);
    const textEnd = lt < 0 ? html.length : lt;
    if (textEnd > at)
      (stack[stack.length - 1] as Element).children.push(
        decode(html.slice(at, textEnd)),
      );
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const close = html.indexOf("-->", lt + 4);
      at = close < 0 ? html.length : close + 3;
      continue;
    }
    const gt = tagEnd(html, lt + 1);
    if (gt < 0) {
      (stack[stack.length - 1] as Element).children.push(html.slice(lt));
      break;
    }
    const inner = html.slice(lt + 1, gt);
    at = gt + 1;
    if (inner.startsWith("!") || inner.startsWith("?")) continue;
    if (inner.startsWith("/")) {
      const name = inner.slice(1).trim().toLowerCase();
      for (let i = stack.length - 1; i > 0; i--)
        if ((stack[i] as Element).tag === name) {
          stack.length = i;
          break;
        }
      continue;
    }
    let nameEnd = 0;
    while (nameEnd < inner.length && !/[\s/>]/.test(inner[nameEnd] ?? ""))
      nameEnd++;
    const tag = inner.slice(0, nameEnd).toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(tag)) {
      (stack[stack.length - 1] as Element).children.push(decode(`<${inner}>`));
      continue;
    }
    const element: Element = {
      tag,
      attrs: attributesOf(inner.slice(nameEnd)),
      children: [],
    };
    (stack[stack.length - 1] as Element).children.push(element);
    const selfClosing = inner.trimEnd().endsWith("/") || VOID.has(tag);
    if (!selfClosing && stack.length <= MAX_DEPTH) stack.push(element);
  }
  return root;
}

const INLINE_MARK: Record<string, keyof Attributes> = {
  strong: "bold",
  b: "bold",
  em: "italic",
  i: "italic",
  s: "strike",
  strike: "strike",
  del: "strike",
  code: "code",
};

// NOTE: Only a web address becomes a link; anything else keeps its words. A mention (`data-asana-type`
// user) is its text, `@Name`, which the writer reads like any other mention.
const linkOf = (attrs: Record<string, string>) => {
  const href = attrs.href?.trim() ?? "";
  if (attrs["data-asana-type"] === "user") return undefined;
  return /^https?:\/\//i.test(href) ? href : undefined;
};

interface Context {
  inline: Attributes;
  block: Attributes;
  // NOTE: The list item being written, if any: once its first line ended (a line break, or a nested
  // list), every further line of it continues the item instead of starting another.
  item?: { block: Attributes; ended: boolean };
}

const lineBlock = (context: Context): Attributes =>
  context.item
    ? context.item.ended
      ? { ...context.item.block, continues: true }
      : context.item.block
    : context.block;

// NOTE: One flow of segments for the blocks `commentMarkdown` draws; a table and a rule end the flow
// and go in as markdown of their own, in order.
type Chunk = { flow: ClickUpCommentSegment[] } | { markdown: string };

class Converter {
  readonly chunks: Chunk[] = [];
  private flow: ClickUpCommentSegment[] = [];
  private open = false;
  // NOTE: Whether the line being written follows an explicit break (`<br>`, a newline) rather than the
  // start of a block, so it is drawn as a hard break inside that paragraph.
  private continuing = false;

  get lineOpen() {
    return this.open;
  }

  text(text: string, context: Context) {
    const pieces = text.split("\n");
    pieces.forEach((piece, i) => {
      if (piece) {
        this.flow.push({ text: piece, attributes: { ...context.inline } });
        this.open = true;
      }
      if (i < pieces.length - 1) this.lineBreak(context);
    });
  }

  lineBreak(context: Context) {
    if (context.item) {
      this.newline(lineBlock(context));
      context.item.ended = true;
      return;
    }
    // NOTE: Inside code every line is kept as it was, the empty ones too.
    if (context.block["code-block"]) {
      this.newline(context.block);
      return;
    }
    // NOTE: A break on an empty line is the end of a paragraph, the blank line it is in the source.
    if (!this.open) {
      this.continuing = false;
      return;
    }
    this.newline(context.block);
    this.continuing = true;
  }

  newline(block: Attributes) {
    const continues =
      this.continuing && !block.list && !block["code-block"] && !block.header;
    this.flow.push({
      text: "\n",
      attributes: continues ? { ...block, continues: true } : { ...block },
    });
    this.open = false;
  }

  endLine(block: Attributes = {}) {
    if (this.open) this.newline(block);
    this.continuing = false;
  }

  markdown(markdown: string) {
    this.endLine();
    if (this.flow.length) this.chunks.push({ flow: this.flow });
    this.flow = [];
    this.chunks.push({ markdown });
  }

  // NOTE: GFM reads `\|` in a table cell as a pipe even inside a code span, and has no spelling for a
  // backslash right before a pipe there, so code holding one comes over as text, which keeps it.
  plainCodeBeforePipes() {
    const flows = [
      this.flow,
      ...this.chunks.flatMap((c) => ("flow" in c ? [c.flow] : [])),
    ];
    for (const segment of flows.flat())
      if (segment.attributes?.code && /\\\|/.test(segment.text ?? "")) {
        const { code: _, ...rest } = segment.attributes;
        segment.attributes = rest;
      }
  }

  finish(): string | null {
    this.endLine();
    if (this.flow.length) this.chunks.push({ flow: this.flow });
    const parts = this.chunks
      .map((c) => ("markdown" in c ? c.markdown : commentMarkdown(c.flow)))
      .filter((p): p is string => !!p?.trim());
    return parts.length ? parts.join("\n\n") : null;
  }
}

function walk(
  node: Node,
  context: Context,
  out: Converter,
  listDepth: number,
): void {
  if (typeof node === "string") {
    out.text(node, context);
    return;
  }
  const children = (ctx: Context, depth = listDepth) => {
    for (const child of node.children) walk(child, ctx, out, depth);
  };
  const mark = INLINE_MARK[node.tag];
  if (mark) {
    children({ ...context, inline: { ...context.inline, [mark]: true } });
    return;
  }
  switch (node.tag) {
    case "a": {
      const link = linkOf(node.attrs);
      children(
        link ? { ...context, inline: { ...context.inline, link } } : context,
      );
      return;
    }
    case "br":
      out.lineBreak(context);
      return;
    case "h1":
    case "h2":
    case "blockquote":
    case "pre":
      if (context.item) {
        // NOTE: A block inside a list item stays in the item: its lines continue it, code as code. A
        // block that opens the item is its first line, so the item keeps its marker.
        if (out.lineOpen) {
          out.endLine(lineBlock(context));
          context.item.ended = true;
        }
        children(
          node.tag === "pre"
            ? { ...context, inline: { ...context.inline, code: true } }
            : context,
        );
        out.endLine(lineBlock(context));
        context.item.ended = true;
        return;
      }
      break;
    default:
      break;
  }
  switch (node.tag) {
    case "h1":
    case "h2":
      out.endLine(context.block);
      children({
        inline: context.inline,
        block: { header: node.tag === "h1" ? 1 : 2 },
      });
      out.endLine({ header: node.tag === "h1" ? 1 : 2 });
      return;
    case "blockquote":
      out.endLine(context.block);
      children({ ...context, block: { ...context.block, blockquote: true } });
      out.endLine({ ...context.block, blockquote: true });
      return;
    case "pre":
      out.endLine(context.block);
      children({ inline: {}, block: { "code-block": true } });
      out.endLine({ "code-block": true });
      return;
    case "ul":
    case "ol": {
      // NOTE: A list reached inside an item through another block (a quote) is nested in that item,
      // one level below it, as a list right under the item is.
      const depth = context.item
        ? Number(context.item.block.indent ?? 0) + 1
        : listDepth;
      if (context.item) {
        out.endLine(lineBlock(context));
        context.item.ended = true;
      } else out.endLine(context.block);
      for (const child of node.children) {
        if (typeof child === "string" && !child.trim()) continue;
        const block: Attributes = {
          list: node.tag === "ol" ? "ordered" : "bullet",
          indent: depth,
        };
        if (typeof child !== "string" && child.tag === "li") {
          // NOTE: In the order of the document: what comes after a nested list is still this item's.
          const item = { block, ended: false };
          const own: Context = { inline: context.inline, block, item };
          for (const part of child.children) {
            if (
              typeof part !== "string" &&
              (part.tag === "ul" || part.tag === "ol")
            ) {
              out.endLine(lineBlock(own));
              item.ended = true;
              walk(
                part,
                { inline: context.inline, block: context.block },
                out,
                depth + 1,
              );
            } else walk(part, own, out, depth);
          }
          out.endLine(lineBlock(own));
        } else walk(child, { inline: context.inline, block }, out, depth);
      }
      out.endLine(context.block);
      return;
    }
    case "hr":
      out.markdown("---");
      return;
    case "img":
      out.text("(imagem anexada)", context);
      return;
    case "table":
      out.markdown(table(node));
      return;
    default:
      children(context);
  }
}

function rowsOf(node: Element): Element[] {
  const rows: Element[] = [];
  for (const child of node.children) {
    if (typeof child === "string") continue;
    if (child.tag === "tr") rows.push(child);
    else rows.push(...rowsOf(child));
  }
  return rows;
}

// NOTE: A GFM table: the first row is the header, as Asana draws none of its own; a cell is one line
// of inline markdown, its line breaks read as spaces.
function table(node: Element): string {
  const rows = rowsOf(node).map((row) =>
    row.children
      .filter((c): c is Element => typeof c !== "string")
      .filter((c) => c.tag === "td" || c.tag === "th")
      .map((cell) => {
        const converter = new Converter();
        walk(cell, { inline: {}, block: {} }, converter, 0);
        converter.plainCodeBeforePipes();
        // NOTE: A hard break is a backslash an odd run of them ends, before the newline; it goes with it.
        return (converter.finish() ?? "")
          .replace(/(?<!\\)((?:\\\\)*)\\\n/g, "$1 ")
          .replace(/\n+/g, " ")
          .replace(/(?<!\\)\|/g, "\\|")
          .trim();
      }),
  );
  // NOTE: Only the header is padded to the widest row; GFM fills a short row's missing cells, and
  // padding every row would make a ragged table grow with its rows times its widest row.
  const width = Math.max(1, ...rows.map((r) => r.length));
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const [head = [], ...body] = rows;
  const header = Array.from({ length: width }, (_, i) => head[i] ?? "");
  return [
    line(header),
    `|${" --- |".repeat(width)}`,
    ...body.map((cells) => line(cells.length ? cells : [""])),
  ].join("\n");
}

export function asanaHtmlMarkdown(
  html: string | null | undefined,
): string | null {
  if (!html?.trim()) return null;
  const tree = parseHtml(html);
  const out = new Converter();
  walk(tree, { inline: {}, block: {} }, out, 0);
  return out.finish();
}
