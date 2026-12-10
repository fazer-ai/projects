import { isInsideCode } from "@/client/lib/mentions";

// NOTE: fazer-ai/projects#571 and #576. What is being typed after a `#` (a task) or a `##` (a
// project) at the caret, and the `#id` or `##id` the pick writes. Pure, with no dependency on the
// app, so its complexity is measured in a worker (tests/client/lib/projectCompletion.test.ts). The
// marker follows the same rule as a reference (`TASK_REFERENCE_RE`, `PROJECT_REFERENCE_RE`): not
// after a letter, a digit, `_`, `/`, `#` or `&`.

export interface TaskQuery {
  // Index of the `#` in the text.
  start: number;
  // Index just past the query characters that follow the caret.
  end: number;
  query: string;
}

// NOTE: what follows the `#` is an id (digits, and the list ends at the space after it, so `#12 e
// depois` is prose) or a title, which may have several words and start with a digit (`#2FA`, Codex r7) (`#Revisar contrato`, the verifier on
// #572): up to 40 characters on the line, no `#` or backtick, and markdown that closes the text
// around it (`*`, `~`, `)`, `]`, `>`) only at its end, so `**#Review** notes` is not a query that
// would take the prose after the bold with it (Codex r9). The list shows only while the search
// answers something, so prose after a `#` closes it as soon as nothing matches.
// NOTE: the same reading after `##`, the project's marker (fazer-ai/projects#576).
export type ReferenceMarker = "#" | "##";
const QUERY_BEFORE_CARET_RE: Record<ReferenceMarker, RegExp> = {
  "#": /(?<![\p{L}\p{N}_/#&`])#([0-9]{1,19}|(?![0-9]+(?:[^\p{L}\p{N}_-]|$))[\p{L}\p{N}_-][^\n#`*~[\]()<>]{0,39}[*~\])>]*)?$/u,
  "##": /(?<![\p{L}\p{N}_/#&`])##([0-9]{1,19}|(?![0-9]+(?:[^\p{L}\p{N}_-]|$))[\p{L}\p{N}_-][^\n#`*~[\]()<>]{0,39}[*~\])>]*)?$/u,
};
// NOTE: what carries the word on after the caret: letters and digits, and a `_` or `-` only when
// more of the word follows it (`#foo|_bar`, Codex r8 on #572). One with nothing of the word after it
// closes the text around (`__ver #Revisar|__`, Codex r6), and so does `*`.
const QUERY_CHARS_AFTER_CARET_RE = /^[\p{L}\p{N}]*(?:[_-]+[\p{L}\p{N}]+)*/u;
// NOTE: where the text of a line starts once its block markers are read: up to three spaces before
// each quote (`>`, and one space after it) or list marker (`-`, `*`, `+`, `1.`, `1)`, and the spaces
// after it). A scan that reads each character once: as a regex the spaces between two markers could
// belong to either, and a line of `> > > ...` backtracked exponentially (Codex r2 on #577).
const LIST_MARKER_RE = /(?:[-*+]|[0-9]{1,9}[.)])[ \t]+/y;
function afterBlockMarkers(line: string): number {
  let at = 0;
  for (;;) {
    let next = at;
    while (next - at < 3 && (line[next] === " " || line[next] === "\t"))
      next += 1;
    if (line[next] === ">") {
      next += 1;
      if (line[next] === " " || line[next] === "\t") next += 1;
      at = next;
      continue;
    }
    LIST_MARKER_RE.lastIndex = next;
    if (LIST_MARKER_RE.test(line)) {
      at = LIST_MARKER_RE.lastIndex;
      continue;
    }
    return next;
  }
}
// NOTE: a heading's closing `#`s follow a space after its opening ones and its text.
const HEADING_OPEN_RE = /^#{1,6}[ \t]/;
const ENDS_IN_SPACE_RE = /[ \t]$/;

export function findReferenceQuery(
  text: string,
  caret: number,
  marker: ReferenceMarker,
): TaskQuery | null {
  const match = QUERY_BEFORE_CARET_RE[marker].exec(text.slice(0, caret));
  if (!match) return null;
  if (isInsideCode(text, caret)) return null;
  const typed = match[1] ?? "";
  // NOTE: a bare `##` after a heading's opening `#`s and its text (`## Title ##`, `> ## Title ##`) is
  // the heading's closing sequence, not a project being cited, so it opens nothing (Codex r1 on
  // #577). Where a heading can start (`##` alone on its line, or after a quote or list marker) the
  // list opens, since that is also how a project is cited at the start of a line, and the space that
  // makes it a heading (`## `) closes it, as it closes any query (holdout s12 and s17 on #577).
  if (marker === "##" && typed === "") {
    const line = text.slice(
      text.lastIndexOf("\n", match.index - 1) + 1,
      match.index,
    );
    const rest = line.slice(afterBlockMarkers(line));
    if (HEADING_OPEN_RE.test(rest) && ENDS_IN_SPACE_RE.test(rest)) return null;
  }
  // NOTE: what closes the text around the reference (`**#Revisar**`, `(#Revisar)`) and the spaces
  // before the caret are not part of the query, and the pick leaves them where they are (Codex r5 on
  // #572). The word under the caret is replaced whole only when the query reaches the caret.
  const continues = /^[\p{L}\p{N}]/u.test(text.slice(caret));
  const query = continues ? typed : typed.replace(/[^\p{L}\p{N}]+$/u, "");
  const tail =
    query.length === typed.length
      ? (QUERY_CHARS_AFTER_CARET_RE.exec(text.slice(caret))?.[0] ?? "")
      : "";
  return {
    start: match.index,
    end:
      query.length === typed.length
        ? caret + tail.length
        : match.index + marker.length + query.length,
    query,
  };
}

export function applyReference(
  text: string,
  query: TaskQuery,
  marker: ReferenceMarker,
  id: string,
): { text: string; caret: number } {
  const after = text.slice(query.end);
  // NOTE: a space only before more text: one before whitespace doubles it, and one before what
  // closes the text around (`**`, `__`, `)`, `.`) would break it, `**#12 **` is not bold (Codex r5 on #572).
  // NOTE: before a following mention or reference too: `#12@ana` is no longer a mention, on the
  // server either, and `ana` would silently stop being notified (Codex r14 on #572).
  const spacer = /^[\p{L}\p{N}@#]/u.test(after) || after === "" ? " " : "";
  const inserted = `${marker}${id}${spacer}`;
  return {
    text: text.slice(0, query.start) + inserted + after,
    caret: query.start + inserted.length + (/^\s/.test(after) ? 1 : 0),
  };
}
