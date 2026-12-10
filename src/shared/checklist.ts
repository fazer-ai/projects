// NOTE: fazer-ai/projects#454. The task list items (`- [ ] item`, `- [x] item`) of a description or
// a comment, read by the same parser `MarkdownView` renders with, so the N-th box on screen is the
// N-th item here, on the client and on the server alike. Nothing is matched by regex: a `[ ]` inside
// a code block is code, one in a quote or a nested list is an item, exactly as the parser says.
import type { Nodes, Root } from "mdast";
import {
  type CompileContext,
  type Extension as FromMarkdownExtension,
  fromMarkdown,
  type Token,
} from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import {
  autolinkLiteralLinks,
  autolinkLiteralSyntax,
} from "@/shared/autolinkLiteral";
import {
  GFM_MDAST_EXTENSIONS,
  markdownTooComplexToRender,
} from "@/shared/markdown";

export interface ChecklistItem {
  index: number;
  checked: boolean;
  // NOTE: the item's own line as a reader sees it, without the markup: what names its box and what a
  // toggle sends back so the server can tell the item is still the one on screen.
  text: string;
  // NOTE: where what is between the brackets starts in the markdown, and how long it is (a line
  // ending and the next line's prefix is more than one character).
  offset: number;
  width: number;
}

export interface ChecklistToggle {
  index: number;
  // NOTE: the state the caller saw the box in, before the click.
  checked: boolean;
  text: string;
}

function plainText(node: Nodes): string {
  // NOTE: raw HTML is drawn as its literal text (`MarkdownView` never renders it), so it is part of
  // what the reader sees and of what a tick is checked against (Codex r10 on #459).
  if (
    node.type === "text" ||
    node.type === "inlineCode" ||
    node.type === "html"
  )
    return node.value;
  if (node.type === "image" || node.type === "imageReference")
    return node.alt ?? "";
  if (node.type === "break") return " ";
  if ("children" in node)
    return (node.children as Nodes[]).map(plainText).join("");
  return "";
}

// NOTE: visits in document order, which is the order the renderer stamps on the boxes
// (`remarkChecklistIndex` in `MarkdownView`). Both stamp the tree before anything moves a node (a
// footnote's items render at the end of the page and still count where they were written).
export function visitChecklistItems(
  tree: Root,
  visit: (node: Nodes & { type: "listItem" }, index: number) => void,
): void {
  let index = 0;
  const walk = (node: Nodes) => {
    if (node.type === "listItem" && typeof node.checked === "boolean") {
      visit(node, index);
      index += 1;
    }
    if ("children" in node)
      for (const child of node.children as Nodes[]) walk(child);
  };
  walk(tree);
}

// NOTE: what `MarkdownView` shows as plain text (too complex to format) has no boxes, so it has no
// items either.
export function checklistItems(markdown: string): ChecklistItem[] {
  // NOTE: no box without a `[` and a `]`, which is most descriptions and comments: those skip the
  // parse.
  if (!markdown.includes("[") || !markdown.includes("]")) return [];
  if (markdownTooComplexToRender(markdown)) return [];
  // NOTE: where each box is, as the parser read it: the span of its `taskListCheck` token, from `[`
  // to `]`, kept for the list item it belongs to. Codex r1, r3 and r4 on #459 each found a box a
  // pattern over the source missed (on the next line, a line ending inside the brackets, after an
  // empty nested list); the parser's own token is every box it takes, by construction.
  const spans = new WeakMap<object, { start: number; end: number }>();
  const recordCheck: FromMarkdownExtension = {
    enter: {
      taskListCheck(this: CompileContext, token: Token) {
        const item = [...this.stack]
          .reverse()
          .find((node) => node.type === "listItem");
        if (item)
          spans.set(item, {
            start: token.start.offset,
            end: token.end.offset,
          });
      },
    },
  };
  let tree: Root;
  try {
    tree = fromMarkdown(markdown, {
      extensions: [gfm(), autolinkLiteralSyntax()],
      mdastExtensions: [
        ...GFM_MDAST_EXTENSIONS,
        autolinkLiteralLinks(),
        recordCheck,
      ],
    });
  } catch {
    return [];
  }
  const bom = markdown.charCodeAt(0) === 0xfeff ? 1 : 0;
  const items: ChecklistItem[] = [];
  visitChecklistItems(tree, (node, index) => {
    const found = spans.get(node);
    if (!found) return;
    // NOTE: the parser drops a leading byte order mark before it counts offsets (Codex r17 on #459),
    // so the spans are shifted back onto the source; a span that does not land on the brackets is
    // not a box this function can flip.
    const span = { start: found.start + bom, end: found.end + bom };
    if (markdown[span.start] !== "[" || markdown[span.end - 1] !== "]") return;
    // NOTE: the item's text is its paragraph's, which is not always its first child (`- -\n  [ ]
    // item` opens with an empty list).
    const paragraph = node.children.find((child) => child.type === "paragraph");
    items.push({
      index,
      checked: node.checked === true,
      text: paragraph ? plainText(paragraph).replace(/\s+/g, " ").trim() : "",
      offset: span.start + 1,
      width: span.end - span.start - 2,
    });
  });
  return items;
}

// NOTE: the markdown with that one box flipped, or null when the item is not there as the caller saw
// it (another index, another state, another text): someone edited in between, and a toggle never
// lands on a different item than the one clicked.
export function toggleChecklistItem(
  markdown: string,
  toggle: ChecklistToggle,
): string | null {
  const item = checklistItems(markdown).find(
    (candidate) => candidate.index === toggle.index,
  );
  if (!item || item.checked !== toggle.checked || item.text !== toggle.text)
    return null;
  return `${markdown.slice(0, item.offset)}${item.checked ? " " : "x"}${markdown.slice(item.offset + item.width)}`;
}
