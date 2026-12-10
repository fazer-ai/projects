import { useEffect, useMemo, useState } from "react";
import {
  type HighlightedLines,
  highlightFits,
  type Language,
} from "@/client/lib/codeLanguage";
import { highlightInWorker } from "@/client/lib/highlightWorker";

// NOTE: fazer-ai/projects#304. A text's highlighted lines, worked out off the page's thread: the plain
// text is on screen first, the highlighter's worker answers (`highlightInWorker`), and the colors arrive
// over the same text, which neither moves nor changes. `plain` has no grammar; `tooLarge` passed a bound
// (`highlightFits`, the segment count while it ran, or the worker's deadline) and stays plain with a
// note; a worker that fails to load (offline, a deploy that replaced it) leaves the text plain, without
// a note.
export type HighlightState =
  | { status: "plain" | "pending" | "tooLarge" }
  | { status: "done"; lines: HighlightedLines };

export function useHighlight(
  text: string,
  language: Language | null,
): HighlightState {
  const fits = useMemo(
    () => language !== null && highlightFits(text),
    [text, language],
  );
  const [result, setResult] = useState<{
    text: string;
    language: Language;
    lines: HighlightedLines | null;
  } | null>(null);
  useEffect(() => {
    if (language === null || !fits) return;
    let cancelled = false;
    const highlight = highlightInWorker(text, language);
    void highlight.result.then((outcome) => {
      if (cancelled || outcome.status === "failed") return;
      setResult({
        text,
        language,
        lines: outcome.status === "done" ? outcome.lines : null,
      });
    });
    return () => {
      cancelled = true;
      highlight.cancel();
    };
  }, [text, language, fits]);
  if (language === null) return { status: "plain" };
  if (!fits) return { status: "tooLarge" };
  if (result?.text !== text || result.language !== language) {
    return { status: "pending" };
  }
  return result.lines
    ? { status: "done", lines: result.lines }
    : { status: "tooLarge" };
}
