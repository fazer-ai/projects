import type { QuickAddRange } from "@/shared/quick-add";

// A list pasted into the quick add's line (fazer-ai/projects#1558), split into one line per task.

// NOTE: tasks are created one by one, in order, so a page of text pasted by mistake stays bounded.
export const PASTED_LIST_MAX = 50;

const BREAK = /\r\n|[\n\r\u2028\u2029]/u;
// "- ", "* ", "• ", "1. ", "1) ", "[ ] " and "- [ ] ".
const MARKER = /^\s*(?:(?:[-*•]|\d{1,3}[.)])(?:\s+|$))?(?:\[ ?\](?:\s+|$))?/u;

export interface PastedLine {
  text: string;
  // The stretches the person had kept as text in the part of the line that was already there.
  ignored: QuickAddRange[];
}

export interface PastedList {
  lines: PastedLine[];
  // The same paste on one line, as the browser would have written it.
  single: { text: string; caret: number };
}

const written = (line: string) => line.replace(MARKER, "").trimEnd();

// NOTE: null when the paste has fewer than two lines with something in them: the browser pastes it.
export function splitPastedList(
  value: string,
  start: number,
  end: number,
  pasted: string,
  ignored: readonly QuickAddRange[] = [],
): PastedList | null {
  const raw = pasted.split(BREAK);
  const parts = raw.map(written);
  if (parts.filter(Boolean).length < 2) return null;
  const head = value.slice(0, start);
  const tail = value.slice(end);
  const last = parts.length - 1;
  // NOTE: the spaces at the two ends of the paste part it from the words already on the line.
  if (head) parts[0] = (raw[0]?.match(/^\s*/u)?.[0] ?? "") + parts[0];
  if (tail) parts[last] += raw[last]?.match(/\S(\s+)$/u)?.[1] ?? "";
  const lines = parts
    .map((part, index): PastedLine => {
      if (index === 0) {
        return {
          text: head + part,
          ignored: ignored.filter((range) => range.end <= start),
        };
      }
      if (index < last) return { text: part, ignored: [] };
      const shift = part.length - end;
      return {
        text: part + tail,
        ignored: ignored
          .filter((range) => range.start >= end)
          .map((range) => ({
            start: range.start + shift,
            end: range.end + shift,
          })),
      };
    })
    .filter((line) => line.text.trim() !== "");
  const joined =
    (head && /^\s/u.test(pasted) ? " " : "") +
    raw
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" ") +
    (tail && /\s$/u.test(pasted) ? " " : "");
  return {
    lines,
    single: {
      text: head + joined + tail,
      caret: head.length + joined.length,
    },
  };
}
