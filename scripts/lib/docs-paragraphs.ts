// The length of a prose paragraph in the product guides (`docs/site/<locale>/`, fazer-ai/projects#1091):
// at most 3 sentences and 60 words. A longer one is split into smaller paragraphs, turned into a
// numbered list when it is a sequence of steps, or folded into a collapsible block when it is detail.
// Lists, tables, code blocks and headings are not paragraphs here, and neither is a paragraph inside
// a list item (the "It worked if..." line of a step): only prose that stands on its own counts.

import { compile } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";
import { splitFrontmatter } from "./docs-site";

export const MAX_SENTENCES = 3;
export const MAX_WORDS = 60;

interface MdNode {
  type: string;
  value?: string;
  name?: string;
  children?: MdNode[];
  position?: { start: { line: number } };
}

export interface LongParagraph {
  line: number;
  sentences: number;
  words: number;
  text: string;
}

// NOTE: these never hold a paragraph that counts; a list item's paragraphs belong to its step.
const SKIPPED = new Set(["list", "table", "code", "heading"]);

// NOTE: a code span is one word, whatever it holds: `docker compose up -d --wait` is a single thing the
// reader copies, and its dots (`v1.25.0`, `~/.env`) end no sentence.
function proseText(node: MdNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.type === "inlineCode") return "CODE";
  if (node.type === "break") return " ";
  // NOTE: a screen name in bold ends no sentence of its own: "**Esqueceu a senha?** precisa de e-mail" is one.
  if (node.type === "strong")
    return (node.children ?? [])
      .map(proseText)
      .join("")
      .replace(/[.!?…]/g, "");
  return (node.children ?? []).map(proseText).join("");
}

// NOTE: an abbreviation's dot ends no sentence. A dot glued to the next character (`fazer.ai`, `3.5`)
// never counted, since a sentence end is a terminator followed by a space or the end.
const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs|ex|p\.ex|Sr|Sra|Dr|Dra)\./gi;
// NOTE: "a.m." and "p.m." end no sentence when the sentence goes on ("at 3 a.m. and deletes"), and do end
// one when a capital or the end follows ("at 3 a.m. Then"). No `i` flag: under it `\p{Ll}` matches capitals too.
const TIME_ABBREVIATION = /\b[aApP]\.[mM]\.(?=\s+[\p{Ll}\p{N}(])/gu;
const TERMINATOR = /[.!?…]+["”’)\]*_]*(?=\s|$)/g;

export function countSentences(text: string): number {
  const cleaned = text
    .replace(ABBREVIATIONS, "ABBR")
    .replace(TIME_ABBREVIATION, "ABBR")
    .trim();
  if (!cleaned) return 0;
  const ends = cleaned.match(TERMINATOR)?.length ?? 0;
  // NOTE: a paragraph whose last sentence has no final dot (a line ending in a colon before a block)
  // still holds that sentence.
  return /[.!?…]["”’)\]*_]*$/.test(cleaned) ? ends : ends + 1;
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token))
    .length;
}

export async function longParagraphs(text: string): Promise<LongParagraph[]> {
  const { body } = splitFrontmatter(text);
  const found: LongParagraph[] = [];
  await compile(body, {
    remarkPlugins: [
      remarkGfm,
      () => (tree: MdNode) => {
        const visit = (node: MdNode) => {
          if (SKIPPED.has(node.type)) return;
          if (node.type === "paragraph") {
            const prose = proseText(node).replace(/\s+/g, " ").trim();
            const sentences = countSentences(prose);
            const words = countWords(prose);
            if (sentences > MAX_SENTENCES || words > MAX_WORDS) {
              found.push({
                line: node.position?.start.line ?? 0,
                sentences,
                words,
                text: prose,
              });
            }
            return;
          }
          for (const child of node.children ?? []) visit(child);
        };
        visit(tree);
      },
    ],
  });
  return found;
}
