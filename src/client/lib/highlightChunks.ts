import { type RefObject, useEffect, useState } from "react";
import type { HighlightedLines } from "@/client/lib/codeLanguage";

// NOTE: fazer-ai/projects#304, the holdout verifier on #324. Drawing a block's colors is one span per
// colored segment, and `HIGHLIGHT_MAX_SEGMENTS` allows tens of thousands of them: drawn in one commit,
// a 9,000-line fence held a 4x-throttled page for over five seconds, Esc included. So the colors are
// drawn a slice at a time, one slice per task, and the page answers between slices. A slice is bounded
// by its colored segments (what costs) and by its lines (a viewer row is a node of its own even when
// plain). Counted, never timed, like the other bounds (`codeLanguage.ts`).
export const CHUNK_SEGMENTS = 500;
export const CHUNK_LINES = 500;

// NOTE: the lines as consecutive [start, end) ranges, each within both bounds. A line with more colored
// segments than a slice holds gets a slice of its own. A fence passes no line bound: its plain lines are
// joined into strings (`CodeBlock.tsx`), so only its colored segments cost.
export function lineChunks(
  lines: HighlightedLines,
  maxLines = CHUNK_LINES,
): Array<[number, number]> {
  const chunks: Array<[number, number]> = [];
  let start = 0;
  let segments = 0;
  lines.forEach((line, index) => {
    const own = line.reduce(
      (count, segment) => count + (segment.tone ? 1 : 0),
      0,
    );
    if (
      index > start &&
      (segments + own > CHUNK_SEGMENTS || index - start >= maxLines)
    ) {
      chunks.push([start, index]);
      start = index;
      segments = 0;
    }
    segments += own;
  });
  if (lines.length > start) chunks.push([start, lines.length]);
  return chunks;
}

// NOTE: how many of `count` slices are drawn: the first with the commit that brings the colors, then
// one more per task. A new `key` (other lines) starts over. While `paused` nothing new is drawn, the
// first slice included (Codex r8 on #324: drawing one replaces the text nodes a selection is in).
export function useChunksShown(
  count: number,
  key: unknown,
  paused = false,
): number {
  const [state, setState] = useState(() => ({ key, shown: paused ? 0 : 1 }));
  // NOTE: Codex r9 on #324. The count for new lines is decided once and kept, so a pause that comes
  // later (a selection on colors already drawn) never takes a slice back down.
  let shown = state.shown;
  if (state.key !== key) {
    shown = paused ? 0 : 1;
    setState({ key, shown });
  }
  useEffect(() => {
    if (paused || shown >= count) return;
    const timer = setTimeout(() => setState({ key, shown: shown + 1 }), 0);
    return () => clearTimeout(timer);
  }, [key, shown, count, paused]);
  return Math.min(shown, count);
}

// NOTE: whether a selection the person is making or holds reaches into `ref`'s element (Codex r8 on
// #324). Colors arrive by replacing text nodes, which collapses or cuts a selection inside them, so a
// block waits for it to leave before it draws the next slice.
export function useSelectionInside(ref: RefObject<Element | null>): boolean {
  const [inside, setInside] = useState(false);
  useEffect(() => {
    const read = () => {
      const element = ref.current;
      const selection = document.getSelection();
      setInside(
        !!element &&
          !!selection &&
          selection.rangeCount > 0 &&
          !selection.isCollapsed &&
          selection.getRangeAt(0).intersectsNode(element),
      );
    };
    read();
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [ref]);
  return inside;
}
