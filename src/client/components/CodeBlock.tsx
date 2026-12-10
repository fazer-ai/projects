import { Fragment, memo, type ReactNode, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useHighlight } from "@/client/hooks/useHighlight";
import {
  type HighlightedLines,
  type Language,
  type Segment,
  TONES,
} from "@/client/lib/codeLanguage";
import {
  lineChunks,
  useChunksShown,
  useSelectionInside,
} from "@/client/lib/highlightChunks";

// NOTE: fazer-ai/projects#304. Highlighted code drawn as React text: each segment is a string, in a
// span with its tone's token class when it has one. Selecting and copying it gives the text as it was.
export function CodeSegments({ segments }: { segments: Segment[] }) {
  return segments.map((segment, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a segment is its position on the line.
    <Fragment key={index}>
      {segment.tone ? (
        <span data-tone={segment.tone} className={TONES[segment.tone]}>
          {segment.text}
        </span>
      ) : (
        segment.text
      )}
    </Fragment>
  ));
}

// NOTE: a fence's lines as nodes, with everything that has no color between two colored segments
// joined into one string, line breaks included (Codex r2 on #324). Blank lines cost no segment and pass
// every bound, so a node per line made a fence of 120,000 empty lines 120,000 nodes on the page's
// thread; joined, a block is at most two nodes per colored segment, which `HIGHLIGHT_MAX_SEGMENTS`
// bounds.
function fenceNodes(lines: HighlightedLines, finalBreak: boolean): ReactNode[] {
  const nodes: ReactNode[] = [];
  let plain = "";
  lines.forEach((line, index) => {
    if (index > 0) plain += "\n";
    for (const segment of line) {
      if (!segment.tone) {
        plain += segment.text;
        continue;
      }
      if (plain !== "") nodes.push(plain);
      plain = "";
      nodes.push(
        <span
          key={nodes.length}
          data-tone={segment.tone}
          className={TONES[segment.tone]}
        >
          {segment.text}
        </span>,
      );
    }
  });
  if (finalBreak) plain += "\n";
  if (plain !== "") nodes.push(plain);
  return nodes;
}

// NOTE: one slice of a fence's colored lines, with the break after it when another line follows (or the
// fence's own final one). Memoized, so drawing the next slice does not draw this one again.
const FenceChunk = memo(function FenceChunk({
  lines,
  start,
  end,
  trailing,
}: {
  lines: HighlightedLines;
  start: number;
  end: number;
  trailing: string;
}) {
  return (
    <>
      {fenceNodes(lines.slice(start, end), false)}
      {trailing}
    </>
  );
});

// NOTE: the colored lines a slice at a time (`highlightChunks.ts`): the slices drawn so far, then the
// rest of the fence's text as one plain string, so the text is the fence's in every commit.
function FenceColors({
  text,
  lines,
  chunks,
  shown,
}: {
  text: string;
  lines: HighlightedLines;
  chunks: Array<[number, number]>;
  shown: number;
}) {
  const finalBreak = text.endsWith("\n");
  const source = useMemo(
    () => (finalBreak ? text.slice(0, -1) : text).split("\n"),
    [text, finalBreak],
  );
  if (source.length !== lines.length) return fenceNodes(lines, finalBreak);
  const rest = chunks[shown]?.[0];
  return (
    <>
      {chunks.slice(0, shown).map(([start, end], index) => (
        <FenceChunk
          // biome-ignore lint/suspicious/noArrayIndexKey: a slice is its position in the fence.
          key={index}
          lines={lines}
          start={start}
          end={end}
          trailing={end < lines.length || finalBreak ? "\n" : ""}
        />
      ))}
      {rest !== undefined &&
        `${source.slice(rest).join("\n")}${finalBreak ? "\n" : ""}`}
    </>
  );
}

// NOTE: a fenced block in MarkdownView: its text, and the same text colored once the highlighter
// answers. A final line break is kept, so the code's text is the fence's to the byte. A block past the
// bounds says so under itself.
export function FencedBlock({
  text,
  language,
  className,
  codeClassName,
}: {
  text: string;
  language: Language | null;
  className: string;
  codeClassName?: string;
}) {
  const { t } = useTranslation();
  const highlight = useHighlight(text, language);
  const code = useRef<HTMLElement>(null);
  const selecting = useSelectionInside(code);
  const lines = highlight.status === "done" ? highlight.lines : null;
  const chunks = useMemo(
    () => (lines ? lineChunks(lines, Infinity) : []),
    [lines],
  );
  const shown = useChunksShown(chunks.length, lines, selecting);
  return (
    <>
      <pre className={className}>
        <code
          ref={code}
          className={codeClassName}
          data-highlight={highlight.status}
        >
          {lines && shown > 0 ? (
            <FenceColors
              text={text}
              lines={lines}
              chunks={chunks}
              shown={shown}
            />
          ) : (
            text
          )}
        </code>
      </pre>
      {highlight.status === "tooLarge" && (
        <p className="-mt-1 mb-2 text-xs text-text-muted">
          {t(
            "common.highlightTooLarge",
            "Too large to highlight, so it is shown without colors.",
          )}
        </p>
      )}
    </>
  );
}
