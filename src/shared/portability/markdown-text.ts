// NOTE: The markdown rules every importer writes a description with (docs/portability.md 5.1: the
// description arrives in GFM). Moved out of the Trello parser when ClickUp needed the same ones, so
// a field's value, a file's name or a cut title is escaped the same way whatever the source.

import { fromMarkdown } from "mdast-util-from-markdown";
import { markdownTooComplexToRender } from "@/shared/markdown";

export const IMPORT_TITLE_MAX = 500;

// NOTE: The destination measures a title in UTF-16 units (JavaScript's `length`), so the cut does
// too, whole code points only: an emoji is two units and is never split in half.
export function cutTitle(name: string): { title: string; cut: boolean } {
  const trimmed = name.trim();
  if (trimmed.length <= IMPORT_TITLE_MAX) return { title: trimmed, cut: false };
  let title = "";
  for (const char of trimmed) {
    if (title.length + char.length > IMPORT_TITLE_MAX) break;
    title += char;
  }
  return { title, cut: true };
}

// NOTE: Text that is data, not markdown (a field's name and value, a file's name), escaped so it reads
// back as typed: every backslash first, then the characters that open emphasis, code, links, HTML,
// strikethrough, a table cell or a character reference (`&copy;`).
export const escapeText = (text: string) =>
  text.replace(/[\\`*_[\]<>|~&]/g, "\\$&");

// NOTE: A description as written, without its blank lines at either end and its trailing spaces,
// but with the indentation of its first line, which can make it a code block.
export function markdownBody(text: string | undefined): string | null {
  if (!text?.trim()) return null;
  return closeOpenBlocks(text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd());
}

// NOTE: A description that ends inside an open block, a fenced code block or an HTML block (a
// comment, `<pre>`, `<?`, `<!X`, CDATA), gets it closed, so the checklist, the links and the field
// table written after it are not swallowed by it. Whether it does is asked of the CommonMark parser,
// not of a line scan: a sentinel paragraph is appended and, when it lands inside a code or HTML
// node, that block is the one left open. Only a top-level block can swallow what follows (one inside
// a list or a quote ends with its container at the next line not indented under it), so its closer
// goes at the margin: the fence's own marker, or the end condition of its kind of HTML block.
const OPEN_BLOCK_SENTINEL = "import-open-block-sentinel-5c1e9a";

export function closeOpenBlocks(markdown: string): string {
  // NOTE: Past the app's own complexity limits the viewer does not parse the text either (it shows
  // it plain), so an open block there swallows nothing, and the parse that would stall is never
  // started.
  if (markdownTooComplexToRender(markdown)) return markdown;
  const probe = `${markdown}\n\n${OPEN_BLOCK_SENTINEL}`;
  const tree = fromMarkdown(probe) as {
    children: {
      type: string;
      value?: string;
      position?: { start: { offset?: number } };
    }[];
  };
  const open = tree.children.find(
    (n) =>
      (n.type === "code" || n.type === "html") &&
      n.value?.includes(OPEN_BLOCK_SENTINEL),
  );
  const start = open?.position?.start.offset;
  if (!open || start === undefined) return markdown;
  const opening = probe.slice(start);
  const closer =
    open.type === "code"
      ? /^ {0,3}(`{3,}|~{3,})/.exec(opening)?.[1]
      : htmlBlockCloser(opening.trimStart());
  return closer ? `${markdown}\n${closer}` : markdown;
}

// NOTE: The end condition of CommonMark's HTML blocks 1 to 5; blocks 6 and 7 end at a blank line and
// never swallow what comes after one.
function htmlBlockCloser(opening: string): string | null {
  const raw = /^<(pre|script|style|textarea)\b/i.exec(opening);
  if (raw) return `</${(raw[1] ?? "pre").toLowerCase()}>`;
  if (opening.startsWith("<!--")) return "-->";
  if (opening.startsWith("<?")) return "?>";
  if (opening.startsWith("<![CDATA[")) return "]]>";
  if (/^<![A-Za-z]/.test(opening)) return ">";
  return null;
}

// NOTE: Text that is data, as a paragraph of its own: inline escapes, plus what would open a block at
// the start of the line (a heading, a quote, a list item, an ordered item, a setext underline).
export function escapeParagraph(text: string): string {
  return escapeText(text)
    .replace(/^([#>+=-])/, "\\$1")
    .replace(/^(\d{1,9})([.)])/, "$1\\$2");
}

export const escapeCell = (text: string) =>
  escapeText(text).replace(/\r?\n/g, " ");

// NOTE: A link to a file, its label escaped and its URL kept to what it was: what would end the
// destination (space, parenthesis, angle bracket, a line break) percent-encoded, and a backslash or
// an ampersand backslash-escaped, so `&copy;` in a query is not read as `©`.
const DESTINATION_ESCAPES: Record<string, string> = {
  " ": "%20",
  "(": "%28",
  ")": "%29",
  "<": "%3C",
  ">": "%3E",
  "\r": "%0D",
  "\n": "%0A",
};
export const fileLink = (name: string, url: string) =>
  `- [${escapeText(name).replace(/\r?\n/g, " ")}](${url.replace(/[ ()<>\r\n\\&]/g, (c) => DESTINATION_ESCAPES[c] ?? `\\${c}`)})`;

// NOTE: An item's name is markdown and may span lines: its continuation lines are indented by the
// list marker's width (`- `, two spaces: GFM's content indent, the checkbox being part of the first
// paragraph) and an open fence is closed, so nothing it holds reaches the next item or the sections
// after the list, and a second paragraph stays a paragraph instead of indented code.
export function listItemBody(name: string): string {
  const [first = "", ...rest] = closeOpenBlocks(name.trimEnd()).split(/\r?\n/);
  return [first, ...rest.map((line) => (line ? `  ${line}` : line))].join("\n");
}
