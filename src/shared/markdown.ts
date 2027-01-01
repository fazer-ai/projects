// The two things the server derives from a markdown description: its plain text (what search
// indexes, `descriptionText`) and the `@handle`s it mentions. `markdownToText` is still a handful
// of regular expressions (the text only has to be good enough to search, not exact), but
// `extractMentionHandles`'s notion of "code" is not: see the NOTE above it for why that one is a
// real parse now, not another regex.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmStrikethroughFromMarkdown } from "mdast-util-gfm-strikethrough";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfm } from "micromark-extension-gfm";
import {
  autolinkLiteralLinks,
  autolinkLiteralSyntax,
} from "@/shared/autolinkLiteral";

// NOTE: Characters a backslash makes literal in CommonMark. They are swapped for private-use
// placeholders first and put back last, so an escaped `\*` survives the emphasis pass as a star.
const ESCAPABLE = /\\([\\`*_{}[\]()#+\-.!>~|])/g;
const PLACEHOLDER_BASE = 0xe000;

function protectEscapes(text: string): string {
  return text.replace(ESCAPABLE, (_match, char: string) =>
    String.fromCharCode(PLACEHOLDER_BASE + char.charCodeAt(0)),
  );
}

function restoreEscapes(text: string): string {
  return text.replace(/[-]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - PLACEHOLDER_BASE),
  );
}

const FENCE = /^ {0,3}(```|~~~).*$/gm;

// NOTE: How many characters each hand-written scan below reads, for the tests that prove they stay
// linear by counting instead of timing (fazer-ai/projects#174). Production passes none.
export type ScanMeter = {
  step: (scan: "code span" | "html tag", characters: number) => void;
};

// NOTE: CommonMark's code-span rule: a run of N backticks opens a span, and it closes on the FIRST
// subsequent run of EXACTLY N backticks (a run of a different length is content, not a close). If
// no run of the same length exists anywhere after it, the opener is literal text and the search
// resumes at the very next backtick run, which gets its own chance to pair with something further
// on. No single JS regex expresses this: matching any run of one-or-more backticks on both ends
// (`` `+…`+ ``) lets a longer opener close on a shorter run, corrupting `markdownToText`'s own text
// (`` ``x` `` closed early on the lone backtick after `x`, truncating the span's own content). A
// backreference to the opener fixes single, unambiguous cases, but ordinary regex backtracking can
// still choose a SHORTER
// capture for the SAME `(`+)` group at the SAME starting position when the longer one fails
// downstream (`` `` `code` @lucas `` `` let the engine re-open on just the FIRST of the two opening
// backticks, pairing it with the second one as an empty span, then correctly closing the
// now-exposed `` `code` `` on its own single-backtick pair while leaving `@lucas` and the real
// closing `` `` `` outside any span the regex ever matched). JS has neither atomic groups nor
// possessive quantifiers to pin a captured run against that backtrack. A manual scan of backtick
// RUNS sidesteps both problems.
//
// It reads every character once: the runs are collected in one pass, then each opener finds its
// closer through a list of the runs of its own length and a position in that list that only moves
// forward. The scan this replaced searched forward from each opener with the regex, so an opener
// with no partner re-read everything after it: on runs of distinct lengths (1, 2, 3, ...) that is
// O(k²) runs compared, linear in the input, but O(k³) characters read, the input's length to the
// power 1.5 (measured 70 characters read per input character at 5,883 and 400 at 181,500,
// fazer-ai/projects#174).

const BACKTICK = 96;

// NOTE: the next run of backticks at or after `from`, counting what it read on the way.
function nextBacktickRun(
  text: string,
  from: number,
  meter?: ScanMeter,
): { start: number; end: number } | undefined {
  const start = text.indexOf("`", from);
  if (start === -1) {
    meter?.step("code span", text.length - from);
    return undefined;
  }
  let end = start + 1;
  while (text.charCodeAt(end) === BACKTICK) end++;
  meter?.step("code span", end - from);
  return { start, end };
}

function replaceCodeSpans(
  text: string,
  replace: (content: string) => string,
  meter?: ScanMeter,
): string {
  const runs: Array<{ start: number; end: number }> = [];
  for (
    let run = nextBacktickRun(text, 0, meter);
    run;
    run = nextBacktickRun(text, run.end, meter)
  )
    runs.push(run);
  const runsOfLength = new Map<number, number[]>();
  runs.forEach((run, index) => {
    const length = run.end - run.start;
    const same = runsOfLength.get(length);
    if (same) same.push(index);
    else runsOfLength.set(length, [index]);
  });
  const nextOfLength = new Map<number, number>();
  let result = "";
  let cursor = 0;
  let index = 0;
  while (index < runs.length) {
    const opener = runs[index] as { start: number; end: number };
    const length = opener.end - opener.start;
    const same = runsOfLength.get(length) as number[];
    let next = nextOfLength.get(length) ?? 0;
    while (next < same.length && (same[next] as number) <= index) {
      next++;
      meter?.step("code span", 1);
    }
    nextOfLength.set(length, next);
    const closerIndex = same[next];
    if (closerIndex === undefined) {
      // NOTE: nothing after this opener matches its length, so it is literal text. The NEXT run
      // still gets its own chance: it may pair with one further on, even though this one couldn't.
      index++;
      continue;
    }
    const closer = runs[closerIndex] as { start: number; end: number };
    result += text.slice(cursor, opener.start);
    result += replace(text.slice(opener.end, closer.start));
    cursor = closer.end;
    index = closerIndex + 1;
  }
  result += text.slice(cursor);
  return result;
}

// NOTE: An HTML tag, `<` then an optional `/`, a letter, and everything up to a `>`, which goes. A
// manual scan so the tests can count what it reads; it does what `/<\/?[a-zA-Z][^><]*>/g` did. The
// scan for the `>` stops at the next `<` too, and a tag that does not close resumes there: no `<`
// lies in between, so no tag can start there. Scanning on past that `<`, as `[^>]*` did, made a run
// of unclosed tags (`"<a".repeat(n)`) re-read the rest of the string from every one of them,
// quadratic (measured 6.5/24.7/150ms for 10k/20k/50k chars on Bun 1.4.2).
function stripHtmlTags(text: string, meter?: ScanMeter): string {
  let result = "";
  let cursor = 0;
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf("<", from);
    if (open === -1) {
      meter?.step("html tag", text.length - from);
      break;
    }
    meter?.step("html tag", open + 1 - from);
    let name = open + 1;
    if (text[name] === "/") name++;
    if (!/[a-zA-Z]/.test(text[name] ?? "")) {
      from = open + 1;
      continue;
    }
    let end = name + 1;
    while (end < text.length && text[end] !== ">" && text[end] !== "<") end++;
    meter?.step("html tag", end - open - 1);
    if (text[end] === ">") {
      result += text.slice(cursor, open);
      cursor = end + 1;
      from = end + 1;
    } else {
      from = end;
    }
  }
  return result + text.slice(cursor);
}

// NOTE: A manual scan, not `/[ \t]+$/`: run per line, a regex with no `#`-like anchor to fail fast
// on backtracks the SAME way the closing-hash one above did (a line that is nothing but spaces
// backs the `+` off one character at a time from every starting position), measured ~1.07s on a
// single 50,000-character line on Bun 1.4.2, the larger of the two contributors this function's own
// perf test pins. A plain backward scan is linear in the line's length.
function stripTrailingSpaceTab(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return line.slice(0, end);
}

export function markdownToText(markdown: string, meter?: ScanMeter): string {
  let text = protectEscapes(markdown.replace(/\r\n?/g, "\n"));
  // NOTE: fences go, the code inside them stays: it is searchable content. The code-span pass
  // keeps its content too (see `replaceCodeSpans`'s own note on why it isn't a `.replace()` call).
  text = replaceCodeSpans(text.replace(FENCE, ""), (content) => content, meter);
  text = text
    // NOTE: The content classes exclude their own opening delimiter (`[` and `(`), not only the
    // closing one. Without that, a description of unclosed brackets or parens (`"[".repeat(n)`, one
    // `!`-less `[` at every position) makes the backtracker retry the SAME greedy scan from every
    // position in turn: `n` positions each redoing up to `n` steps of backtracking is quadratic
    // (measured: ~900ms for n=50,000 on Bun 1.4.2), on every task create and description update,
    // synchronously on the event loop. Excluding the opener means the scan starting at a `[` that is
    // immediately followed by another `[` fails in one step, with nothing to back up from.
    .replace(/!\[([^\][]*)\]\(([^)(]*)\)/g, "$1")
    .replace(/\[([^\][]*)\]\(([^)(]*)\)/g, "$1")
    // NOTE: `[^>\s<]+`, not `[^>\s]+`: a run of unclosed autolinks (`"<http://".repeat(n)`) let the
    // greedy scan consume into the NEXT `<http://`'s own text looking for a `>` that never comes,
    // then back off one character at a time before failing, at every one of the `n` starting
    // positions in turn, quadratic (measured ~125ms at n=50,000 on Bun 1.4.2, same shape as the
    // other fixes in this function). Excluding `<` from the content class stops the scan at the
    // next autolink's own opener instead of past it.
    .replace(/<(https?:\/\/[^>\s<]+)>/g, "$1");
  text = stripHtmlTags(text, meter)
    .replace(/^ {0,3}#{1,6}[ \t]+/gm, "")
    // NOTE: A lookbehind instead of consuming `[ \t]+` before the closing hashes: a run of
    // whitespace with no `#` anywhere after it (a 50,000-character description of nothing but
    // spaces, say) made `[ \t]+` back off one character at a time from every one of the ~50,000
    // starting positions in turn, quadratic (measured ~475ms on Bun 1.4.2). Starting the match AT
    // the `#` instead means a line with no `#` fails every position in one step. Any whitespace this
    // leaves behind (the lookbehind checks one space, not the whole run) is swept by the
    // trailing-whitespace pass at the end of this function.
    .replace(/(?<=[ \t])#+[ \t]*$/gm, "")
    .replace(/^ {0,3}(?:>[ \t]?)+/gm, "")
    .replace(/^ {0,3}(?:[-*_][ \t]*){3,}$/gm, "")
    .replace(/^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "$1")
    // NOTE: `[^*\n]`/`[^_\n]`/`[^~\n]`, not `[\s\S]`: the same quadratic shape as the link/image,
    // autolink, tag and heading fixes above, just with a backreferenced closing delimiter instead
    // of a literal one. `[\s\S]*?\S` lets the lazy content swallow the NEXT `**`/`__`/`~~` as
    // ordinary characters, so an unclosed run (`"**a ".repeat(12500)`, ~330ms measured at 50,000
    // chars vs ~49ms at 20,000, clearly quadratic) makes every subsequent opener ALSO scan to the
    // end of the string before failing, since none of them can find a real close either. Excluding
    // the delimiter's own character from the content class means the scan stops at the very next
    // occurrence of it, so a starting position with no matching close two or three characters away
    // fails immediately instead of exhausting the rest of the string. Splitting `**`/`__` into two
    // regexes (one content class per literal delimiter) is what lets each one exclude only its own
    // character, matching the single-`*`/`_` emphasis regexes just below, which were never
    // vulnerable for the same reason.
    .replace(/\*\*(?=\S)([^*\n]*?\S)\*\*/g, "$1")
    .replace(/__(?=\S)([^_\n]*?\S)__/g, "$1")
    .replace(/~~(?=\S)([^~\n]*?\S)~~/g, "$1")
    .replace(/\*(?=\S)([^*\n]*?\S)\*/g, "$1")
    // NOTE: `_` emphasis only at word boundaries, so `snake_case_name` is left alone.
    .replace(
      /(^|[^\p{L}\p{N}_])_(?=\S)([^_\n]*?\S)_(?![\p{L}\p{N}_])/gu,
      "$1$2",
    );
  return restoreEscapes(text)
    .split("\n")
    .map(stripTrailingSpaceTab)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// NOTE: `@` preceded by a word character is an email address, not a mention. The candidate follows
// the handle alphabet (`^[a-z0-9][a-z0-9._-]{1,31}$`, see `shared/handles.ts`) and loses a trailing
// period, so "valeu @lucas." mentions `lucas`. `_` and `-` are NOT stripped even though the greedy
// capture can end on one: unlike `.`, neither one is a natural sentence-ending mark in prose, and
// the handle alphabet allows a handle to end in either (`ops-`, `ops_`), so stripping them turned a
// real handle into a different, shorter one, or dropped it below the two-character floor entirely
// (`@a-` vanished instead of mentioning `a-`).
const MENTION = /(^|[^\p{L}\p{N}_.@-])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})/gu;

// NOTE: Three review rounds in a row (r12-r14) each found another CommonMark construct the
// regex-based code exclusion below didn't know about: a fence's closer had to match its opener's
// full length, not just 3 characters; CRLF left a stray `\r` that broke that same length check;
// four-space/tab-indented code was never excluded at all. Each fix was correct and each one was
// also just the next entry on a list that doesn't end: block HTML, lists inside blockquotes inside
// fences, and so on — every rule CommonMark actually has, one at a time. A hand-rolled parser only
// gets safer by becoming a real parser, so this now IS one: `fromMarkdown` (with the same GFM
// extension `remark-gfm` uses client-side, `micromark-extension-gfm` + `mdast-util-gfm`) builds the
// actual syntax tree, and a mention only counts when it comes from a node the screen renders as
// plain text — never `code` (fenced OR indented; CommonMark's tokenizer, not a length-matching
// regex, decides where either one starts and ends) or `inlineCode`, and never a raw `html` node's
// markup. That is "by construction": every one of r12-r14's bugs, and every rule neither round
// tried yet, is the tokenizer's problem now, not a regex this file has to keep re-deriving.
type MdNode = {
  type: string;
  value?: string;
  alt?: string;
  children?: MdNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
};

const EMPTY_TREE: MdNode = { type: "root", children: [] };

// NOTE: `fromMarkdown` recurses per nesting level (blockquotes, list items, and combinations of
// either), and neither it nor micromark bounds that recursion. `"> ".repeat(24_995) + "@lucas"` is
// 49,990 characters, comfortably inside the 50,000-character description limit `tasks.controller.ts`
// / `projects.controller.ts` already enforce, but its ~25,000 levels of blockquote nesting overflow
// the call stack (measured: still fine at 18,000 repeats, `RangeError: Maximum call stack size
// exceeded` by 24,995, and ~1.5s of blocked event loop before it throws either way on Bun 1.4.2) —
// every task create or description update runs this synchronously, so an authenticated writer could
// turn a schema-valid write into a request that stalls everyone else's and then 500s.
//
// Two layers, not one: `BLOCKQUOTE_MARKER_LIMIT` rejects the CHEAP way (one regex pass, no parse at
// all) before the expensive parse ever starts, which is what actually stops the ~1.5s stall, not
// just the crash. 1,000 `>` characters is a two-order-of-magnitude margin below the ~18-25k that
// measurably overflows, comfortably clears anything a person would ever actually nest by hand, and
// counting them is a correct upper bound on blockquote nesting DEPTH specifically (each level needs
// its own `>`, so depth can never exceed this count) without this file re-deriving the general rule
// for what counts as a nesting level, which is exactly the class of "regex re-deriving the parser's
// own rules" it moved away from over r12-r15. It does not, and cannot, enumerate every possible
// shape of adversarial nesting (list items nest too, in principle) — which is what the `try`/`catch`
// underneath is for: a stack overflow is a property of the INPUT's shape, not a bug in the tree
// walk, so catching it and treating the description as having no extractable mentions is the same
// defensible default `shared/ids.ts` uses for an impossible id, as a backstop for whatever the cheap
// check does not name.
const BLOCKQUOTE_MARKER_LIMIT = 1000;

// NOTE: r21's repro is `"1. ".repeat(16_000) + "@lucas"` — 48,006 characters, ALL ONE LINE, no `>`
// anywhere, so the blockquote guard above never sees it either. It looks flat, but it isn't: a list
// item's own first line can itself start ANOTHER list with no line break of its own (that is how a
// compact `1. 2. 3. item` nests three levels on one line in ordinary CommonMark), so every `"1. "`
// after the first opens one more nested list inside the previous item, ~16,000 levels deep. That
// depth overflows the CALL STACK, not a resolver's own algorithm — measured throwing `RangeError:
// Maximum call stack size exceeded` after ~6.4s of CPU on Bun 1.4.2, which the `try`/`catch` below
// already catches (the same backstop `BLOCKQUOTE_MARKER_LIMIT`'s note describes), but only AFTER
// paying the 6.4s, which is the actual stall a synchronous task create/update blocks everyone else
// on. `-`/`*`/`+` bullets nest the exact same way but degrade differently: measured 2000 markers at
// ~340ms, 4000 at ~1.3s, 8000 (16,000 characters) at ~6.3s with NO crash at all, i.e. some part of
// the same pipeline (tree construction or GFM's own postprocessing) pays a QUADRATIC cost for bullet
// nesting specifically, gated on nothing catchable, before ever reaching a stack limit. Either way,
// the safe fix is the same shape as the blockquote guard: count marker-like substrings ANYWHERE in
// the text (a marker cannot begin a nested list without consuming one), and skip the parse entirely
// above a measured-safe count, rather than depending on which of the two failure modes a given
// marker character happens to hit. Measured at `LIST_MARKER_LIMIT` markers: ordered dot ~94ms,
// ordered paren ~94ms, a 9-digit ordinal ~92ms, dash ~81ms, plus ~81ms, asterisk (the slowest
// spelling measured) ~203ms — all comfortably under the 500ms budget with margin to spare.
const LIST_MARKER_LIMIT = 1500;
const LIST_MARKER = /(?:[-*+]|\d{1,9}[.)])[ \t]/g;

// NOTE: r22's repro is `"![".repeat(4000) + "@ana" + "](x)".repeat(4000)` — 24,004 characters,
// comfortably under the 50,000-character limit, and MATCHED (every `![` has a real `](x)` closer
// later on, unlike r17's unmatched-bracket row in the performance table below, which never resolves
// anything and stays fast for that reason). Once every opener genuinely closes, `labelStartImage` /
// `labelStartLink` / `labelEnd` — micromark's own constructs for resolving `[`/`![…](…)` into real
// link/image nodes — pay a quadratic cost walking back through the open list of unresolved labels
// per close, the same shape as `attention`'s r17 bug, just for brackets instead of emphasis markers.
// Measured on the image spelling (the more expensive of the two: `!` makes BOTH `labelStartImage`
// and `labelStartLink` attempt a match at each position): 400 nested pairs ~88ms, 500 ~119ms, 600
// ~171ms, 1000 ~376ms — the curve is steep enough that, unlike the emphasis/list guards, there is no
// safe higher threshold worth chasing: 500 real links or images in one task description is not a
// shape any person types by hand, at any size this file's limits allow. Counting `[` is a correct
// upper bound on how many labels can even attempt to open (an image's `![` still has exactly one),
// so this guard skips the parse the same hard way as the blockquote and list guards above it, rather
// than the emphasis guard's partial-disable — no legitimate content is expected to need the parse
// back once past this count, so there's nothing worth degrading gracefully into.
const BRACKET_MARKER_LIMIT = 500;

// NOTE: `"*a ".repeat(8000) + "a* ".repeat(8000)` is 48,000 characters (inside the 50k limit) of
// nothing but unresolved emphasis openers and closers, and took ~14.25s to parse (measured on Bun
// 1.4.2) — the blockquote guard above never sees it (no `>` at all). The cost is in `attention`,
// micromark's own construct for resolving `*`/`_` into emphasis/strong: pairing up N openers against
// N closers with no valid pairing forces it to re-scan its own candidate list per opener, an
// O(n²) resolution over the WHOLE run once nothing closes cleanly. `strikethrough` (`~~`) is the
// same shape, its own resolver hunting for a matching close the same way, and is disabled for the
// same reason. Mention extraction never needed either construct in the first place: it only cares
// about separating code from not-code, and text inside `*emphasis*` or `~~strikethrough~~` is still
// exactly as much "text a viewer reads" as it is outside it, so disabling both just means those `*`,
// `_` and `~` characters come back as literal text in one plain `text` node instead of a formatting
// wrapper around a nested one — which `inlineText` already reads identically either way. Disabling
// them removes the entire resolver, not merely the case that overflows it: this closes the quadratic
// CLASS for both constructs, not just the one adversarial shape r17 happened to construct.
const DISABLE_QUADRATIC_RESOLVERS = {
  disable: { null: ["attention", "strikethrough"] },
};

// NOTE: r18 found what disabling both outright, unconditionally, costs: since `_` is legal INSIDE a
// handle, not just around one (`shared/handles.ts` allows it anywhere, including last), a literal
// `_` left over from disabled emphasis is indistinguishable from a real handle character.
// `extractMentionHandles("_@lucas_")` returned `[]` (the leading `_` isn't itself part of any
// handle — handles never START with `_` — but it still failed the MENTION pattern's own boundary
// check, which excludes a preceding word character on purpose, to avoid reading an email address's
// local part as a mention) and `extractMentionHandles("_hello @lucas_")` returned `["lucas_"]` (the
// trailing `_` extended the handle, since `_` is one of the characters a handle can genuinely end
// on). Neither is fixable by adjusting the MENTION regex alone: `_` legitimately means both things,
// and only knowing whether THIS `_` closed an emphasis span (real markup) or is a real handle
// character (real content) tells them apart — which is exactly what `attention` computes.
//
// Fully re-enabling `attention` would undo r17's fix outright, but the O(n²) cost only shows up
// with a LARGE number of unresolved candidates: measured 1500 combined `*`/`_`/`~` characters at
// ~167ms, 2000 at ~234-244ms, ~14.25s only at r17's ~16,000. `EMPHASIS_MARKER_LIMIT` is a cheap
// count (the same `>`-count-guard shape as `BLOCKQUOTE_MARKER_LIMIT` above) that parses WITH both
// resolvers enabled — correct `_`-vs-emphasis disambiguation, matching what a viewer's renderer
// actually does — for anything below it, and only falls back to r17's disabled-resolver, degraded
// (but safe and fast) behavior once the input looks adversarial. 1500 leaves a ~3x margin under the
// 500ms budget the performance table asserts, comfortably above any legitimate amount of emphasis a
// person would type by hand, and the fallback for the constructed-adversarial case above it is r17's
// already-shipped, already-tested behavior, not new code.
const EMPHASIS_MARKER_LIMIT = 1500;

// NOTE: r23's repro is `".".repeat(50_000)` — the description-length ceiling itself, no `>`, list
// marker, `[` or `*`/`_`/`~` anywhere, so none of the guards above ever see it. `gfmFromMarkdown()`
// bundles `mdast-util-gfm-autolink-literal`'s own tree pass, which re-scans EVERY text node with its
// own regex hunting for bare `www.`/protocol/email autolinks, independent of what micromark itself
// already tokenized — disabling micromark's `wwwAutolink`/`protocolAutolink`/`emailAutolink`
// constructs (confirmed empirically) does nothing to it, since it isn't gated by the `disable`
// mechanism at all. Isolated it by timing each of `gfmFromMarkdown()`'s five mdast extensions alone:
// only the autolink-literal one reproduced the cost (~985ms on a 50,000-character run of dots vs
// ~15-20ms for the other four, and ~10ms with none at all), confirming it as the sole quadratic
// contributor rather than a diffuse cost across the whole bundle. It resolves NO domain-like
// substring in `"."`.repeat(n)`; whatever its regex is doing, it burns time proportional to the
// square of the run without ever finding an autolink to wrap.
//
// Dropping it does change one thing (found in fazer-ai/projects#289): the micromark constructs still
// mark a bare URL or e-mail address as a `literalAutolink*` token (since fazer-ai/projects#296 the
// linear port's, `LINEAR_LITERAL_AUTOLINKS` below, same tokens), and with no handler for it the
// address's text never reaches the tree, so `inlineText` does not read it. A mention before or after
// an address is unaffected; an `@` glued inside one (`https://fazer.ai/@ana`, up to the next
// whitespace) is not read as a mention, and `tests/shared/markdown.test.ts` pins that as it is. The
// MENTION regex's own leading-word-character exclusion (see the note above `MENTION`) is what keeps
// an e-mail's local part from being read as a mention. `markdownToText` is regex-based and keeps
// every address in the search text. So instead of importing
// the bundled `gfmFromMarkdown()`, this file assembles the same four mdast extensions it needs
// (footnote, strikethrough, table, task-list-item) and leaves `mdast-util-gfm-autolink-literal` out
// entirely — not a threshold, because there is no size at which this file wants the wrap.
//
// Exported (round 37 review, finding 2): `MarkdownView`'s own pipeline (`react-markdown` +
// `remark-gfm`) bundled the FULL `gfmFromMarkdown()`, autolink-literal included, so the SAME
// `".".repeat(50_000)` input this array exists to protect against still cost ~900ms client-side --
// `markdownTooComplexToRender` never saw it (no blockquote/list/bracket/emphasis marker at all,
// exactly like here). `MarkdownView` now assembles its own `unified` plugin from this SAME array
// instead of `remark-gfm`, so the client and the server can never drift onto two different notions
// of "safe GFM" again. Since fazer-ai/projects#289 the client also swaps micromark's literal
// autolink constructs for the linear port in `src/shared/autolinkLiteral.ts` (same tokens) and
// links what they mark; this file swaps them too, see `LINEAR_LITERAL_AUTOLINKS` below.
export const GFM_MDAST_EXTENSIONS = [
  gfmFootnoteFromMarkdown(),
  gfmStrikethroughFromMarkdown(),
  gfmTableFromMarkdown(),
  gfmTaskListItemFromMarkdown(),
];

// NOTE: fazer-ai/projects#296. micromark's own literal autolink constructs (part of `gfm()`) ask, at
// every punctuation mark of a domain or path, whether the trail that starts there reaches the end of
// the address, and each ask walks the rest of the run: `https://fazer.ai/` and 50,000 dots before an
// `x` took 17.2s to parse, `www.` and 50,000 dots 18.4s (measured on Bun 1.4.2), synchronously on
// every task create, description PATCH and comment, past every marker guard below (no `>`, list
// marker, `[` or emphasis character). Inside a create's transaction it outlived Prisma's 5s budget
// and the request failed with a 500 after blocking the event loop that long. This swaps them, by
// name, for the linear port in `src/shared/autolinkLiteral.ts`, which makes the same tokens. No
// mdast handler is registered for those tokens, on purpose: their text stays out of the tree, as it
// always has here (the note above `GFM_MDAST_EXTENSIONS`), so a mention glued inside an address or
// an e-mail address (`https://fazer.ai/u/@ana`, `a+@ana.example`) is still not read, and what is
// extracted is identical; `tests/shared/markdown.test.ts` pins it. Turning the constructs off
// instead would have put that text back in the tree and changed who is notified.
const LINEAR_LITERAL_AUTOLINKS = autolinkLiteralSyntax();

// NOTE: the same cheap, measured-safe marker-count guards `parseMarkdownTree` uses below, exported
// for `MarkdownView` (round 28 review): the CLIENT'S renderer is `react-markdown` + a local `unified`
// plugin built from `GFM_MDAST_EXTENSIONS` above (round 37 review, no longer `remark-gfm` itself), a
// separate pipeline (`unified`, not this file's own `fromMarkdown` call) this file's own guards never
// protected on their own. It recurses per nesting level exactly the same way (same underlying
// micromark/mdast-util-gfm machinery), so the identical adversarial inputs (r16's blockquote nesting,
// r21's list nesting, r22's bracket/label blowup) crash it with the SAME `RangeError: Maximum call
// stack size exceeded`, or, for emphasis/strikethrough, hang the tab for many seconds. Unlike the
// server's OWN `fromMarkdown` call, `react-markdown` has no exposed switch to keep parsing with the
// quadratic emphasis/strikethrough resolvers disabled (`DISABLE_QUADRATIC_RESOLVERS` only applies to
// this file's own `mdast-util-from-markdown` extensions array), so the client's only safe option
// above any of these four thresholds is to skip the real parse entirely, the same hard "reject" this
// file's blockquote/list/bracket guards already do below, extended to emphasis too since there is no
// softer path available client-side.
export function markdownTooComplexToRender(markdown: string): boolean {
  if ((markdown.match(/>/g)?.length ?? 0) > BLOCKQUOTE_MARKER_LIMIT)
    return true;
  if ((markdown.match(LIST_MARKER)?.length ?? 0) > LIST_MARKER_LIMIT)
    return true;
  if ((markdown.match(/\[/g)?.length ?? 0) > BRACKET_MARKER_LIMIT) return true;
  if ((markdown.match(/[*_~]/g)?.length ?? 0) > EMPHASIS_MARKER_LIMIT)
    return true;
  return false;
}

// NOTE: A test seam: how many times the full parse has run. The guards below exist to never start
// it on the pathological shapes, and a count is how a test tells "rejected before parsing" from
// "parsed, overflowed and caught" without timing either (fazer-ai/projects#96).
export const markdownParseStats = { parses: 0 };

// NOTE: fazer-ai/projects#948. The tree a rewrite walks: the same parse and guards, with the literal
// autolinks as link nodes, as `MarkdownView` draws them, so a bare address of the app is a link the
// import's rewrite can map. Null when a guard refused the parse, which leaves the text as it is.
export type MarkdownTreeNode = MdNode & {
  url?: string;
  identifier?: string;
};

export function parseMarkdownForRewrite(
  markdown: string,
): MarkdownTreeNode | null {
  const tree = parseMarkdownTree(markdown, true);
  return tree === EMPTY_TREE ? null : tree;
}

function parseMarkdownTree(markdown: string, links = false): MdNode {
  if ((markdown.match(/>/g)?.length ?? 0) > BLOCKQUOTE_MARKER_LIMIT)
    return EMPTY_TREE;
  if ((markdown.match(LIST_MARKER)?.length ?? 0) > LIST_MARKER_LIMIT)
    return EMPTY_TREE;
  if ((markdown.match(/\[/g)?.length ?? 0) > BRACKET_MARKER_LIMIT)
    return EMPTY_TREE;
  const withinEmphasisBudget =
    (markdown.match(/[*_~]/g)?.length ?? 0) <= EMPHASIS_MARKER_LIMIT;
  markdownParseStats.parses += 1;
  try {
    // NOTE: `fromMarkdown` only normalizes `\r\n`/`\r` to `\n` internally for its own
    // line-splitting; it does not need this file's own normalization first (unlike the old
    // `withoutCode`'s manual line scan, which broke on a `\r` left on a closing fence line — see
    // the r13 note this replaced).
    return fromMarkdown(markdown, {
      extensions: withinEmphasisBudget
        ? [gfm(), LINEAR_LITERAL_AUTOLINKS]
        : [gfm(), LINEAR_LITERAL_AUTOLINKS, DISABLE_QUADRATIC_RESOLVERS],
      mdastExtensions: links
        ? [...GFM_MDAST_EXTENSIONS, autolinkLiteralLinks()]
        : GFM_MDAST_EXTENSIONS,
    }) as MdNode;
  } catch {
    return EMPTY_TREE;
  }
}

// NOTE: A node's own inline text. A FORMATTING wrapper (link, and — for input within
// `EMPHASIS_MARKER_LIMIT`, see the note above `EMPHASIS_MARKER_LIMIT` — emphasis, strong and
// strikethrough) joins its children with NO separator: it splits text into sibling `text` nodes at
// each formatting boundary, and "@" immediately followed by a link-wrapped "lucas"
// (`@[lucas](url)`) has to read back as "@lucas", not "@ lucas". Everything this function does NOT
// read as real text — a hard line break,
// `inlineCode`, a raw `html` node's own markup, or any future node type this walk never learns
// about — falls through to the final `return " "` instead, which is deliberately NOT an empty
// string: `code`/`inlineCode` hold their content as a plain string on `.value` with no `text`
// children (so are excluded from mention scanning simply by never matching one of the cases above),
// but "" for the WHOLE excluded node turns it into a splice point, not a gap, silently welding the
// real text on either side together ("@lucas" + a hard break + "please" => "@lucasplease",
// corrupting the handle; "word" + `` `code` `` + "@lucas" => "word@lucas", losing the mention
// outright since the character now immediately before "@" is a word character, not whitespace). A
// single space can only ever ADD a word boundary, never remove a real one, so it cannot invent a
// mention that was not there — CommonMark already treats a run of surrounding whitespace as
// insignificant to what counts as "the same word". An image's alt text is a string property
// (`.alt`), not a `text` child, so it needs its own case ahead of the generic children-join one.
function inlineText(node: MdNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.type === "image" || node.type === "imageReference")
    return node.alt ?? "";
  if (node.children) return node.children.map(inlineText).join("");
  return " ";
}

// NOTE: Each "phrasing container" (a paragraph, a heading, a GFM table cell) gets its OWN call to
// `inlineText`, collected as a separate string rather than joined into one for the whole document:
// two adjacent blocks with no separator between them could otherwise glue the end of one paragraph
// to the start of the next ("cc @lucas" + "next paragraph" => "cc @lucasnext paragraph", extending
// the handle with the next paragraph's own first characters). None of these three node types nests
// another one of them, so recursing INTO one and stopping is correct: a list item's content is
// paragraphs, a blockquote's is paragraphs (or more blockquotes/lists), a table cell's is inline
// content directly.
function collectPhrasingText(node: MdNode, out: string[]): void {
  if (
    node.type === "paragraph" ||
    node.type === "heading" ||
    node.type === "tableCell"
  ) {
    out.push(inlineText(node));
    return;
  }
  if (node.children) {
    for (const child of node.children) collectPhrasingText(child, out);
  }
}

// NOTE: Lowercase, deduplicated, in order of first appearance. Resolving them to users (and
// leaving an unknown handle as plain text) is the caller's job.
export function extractMentionHandles(markdown: string): string[] {
  const blocks: string[] = [];
  collectPhrasingText(parseMarkdownTree(markdown), blocks);
  const found: string[] = [];
  for (const block of blocks) {
    for (const match of block.matchAll(MENTION)) {
      const handle = (match[2] ?? "").replace(/\.+$/, "").toLowerCase();
      if (handle.length >= 2 && !found.includes(handle)) found.push(handle);
    }
  }
  return found;
}

// NOTE: fazer-ai/projects#961 (docs/deletion.md, section 8). `inlineText` with, for each character,
// where it sits in the source (-1 where the walk adds it or cannot tell). The same walk, so the same
// reading.
type Spanned = { text: string; at: number[] };

const ENTITY =
  /^&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/;

function decodedEntity(body: string): string | null {
  if (!body.startsWith("#")) return null;
  const hex = body.startsWith("#x") || body.startsWith("#X");
  const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
  // NOTE: what CommonMark reads for a code point that is none (zero, a surrogate, past U+10FFFF):
  // the replacement character, never a throw (Codex r1 on #975).
  if (
    !Number.isFinite(code) ||
    code === 0 ||
    code > 0x10ffff ||
    (code >= 0xd800 && code <= 0xdfff)
  )
    return "\uFFFD";
  return String.fromCodePoint(code);
}

// NOTE: reads `value` back against `markdown[from, until)`, moving forward. At each character the
// source is consumed as written: the character itself, a backslash escape of it, or an entity
// (numeric ones checked, a named one taken for a non-alphanumeric character). Only when none of those
// is there does it look ahead (Codex r2 on #964: a decoded character never lands on a later, unrelated
// occurrence when its own spelling is right there), which is how what the parser dropped (a literal
// URL the linear autolinks take out) is skipped.
export function align(
  value: string,
  markdown: string,
  from: number,
  until: number,
): number[] {
  let src = from;
  const at: number[] = [];
  for (const ch of value) {
    if (markdown.startsWith(ch, src)) {
      at.push(src);
      src += ch.length;
      continue;
    }
    if (markdown[src] === "\\" && markdown.startsWith(ch, src + 1)) {
      at.push(src + 1);
      src += 1 + ch.length;
      continue;
    }
    const entity =
      markdown[src] === "&" ? ENTITY.exec(markdown.slice(src, src + 40)) : null;
    if (entity) {
      const decoded = decodedEntity(entity[1] as string);
      if (decoded === ch || (decoded === null && !/[\p{L}\p{N}]/u.test(ch))) {
        at.push(-1);
        src += entity[0].length;
        continue;
      }
    }
    const found = markdown.indexOf(ch, src);
    if (found < 0 || found + ch.length > until) {
      at.push(-1);
      continue;
    }
    at.push(found);
    src = found + ch.length;
  }
  return at;
}

const unmapped = (text: string): Spanned => ({
  text,
  at: [...text].map(() => -1),
});

// NOTE: a text node the GFM extensions split or rebuild may carry no position: it is read from where
// the previous one ended (`cursor`), which only ever moves forward. A link whose label is its own
// destination (an autolink, a literal URL) and a reference link (whose label is also its key) are
// read but never mapped, so no edit lands in a URL or breaks a reference (Codex r2 on #964).
function inlineSpans(
  node: MdNode & { url?: string },
  markdown: string,
  cursor: { at: number },
): Spanned {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const move = () => {
    if (end !== undefined) cursor.at = Math.max(cursor.at, end);
  };
  if (node.type === "text") {
    const value = node.value ?? "";
    const at = align(
      value,
      markdown,
      start ?? cursor.at,
      end ?? markdown.length,
    );
    const last = [...at].reverse().find((o) => o >= 0);
    cursor.at = Math.max(
      cursor.at,
      end ?? (last === undefined ? cursor.at : last + 1),
    );
    return { text: value, at };
  }
  if (node.type === "image") {
    const alt = node.alt ?? "";
    const at =
      start === undefined || end === undefined
        ? alt.split("").map(() => -1)
        : align(alt, markdown, start + 2, end);
    move();
    return {
      text: alt,
      at: [...alt].length === at.length ? at : unmapped(alt).at,
    };
  }
  if (node.type === "imageReference") {
    move();
    return unmapped(node.alt ?? "");
  }
  if (node.children) {
    const parts = node.children.map((child) =>
      inlineSpans(child, markdown, cursor),
    );
    move();
    const text = parts.map((p) => p.text).join("");
    const ownLabel =
      node.type === "linkReference" ||
      (node.type === "link" &&
        typeof node.url === "string" &&
        [text, `mailto:${text}`, `http://${text}`, `https://${text}`].includes(
          node.url,
        ));
    return ownLabel ? unmapped(text) : { text, at: parts.flatMap((p) => p.at) };
  }
  move();
  return { text: " ", at: [-1] };
}

function collectPhrasingSpans(
  node: MdNode,
  markdown: string,
  out: Spanned[],
): void {
  if (
    node.type === "paragraph" ||
    node.type === "heading" ||
    node.type === "tableCell"
  ) {
    out.push(
      inlineSpans(node, markdown, { at: node.position?.start.offset ?? 0 }),
    );
    return;
  }
  if (node.children)
    for (const child of node.children)
      collectPhrasingSpans(child, markdown, out);
}

// NOTE: what may not touch the run in the source: a letter or digit (`_` and `-` may be emphasis or
// other markup there).
const WORD_CHAR = /[\p{L}\p{N}]/u;

// NOTE: fazer-ai/projects#961 (docs/deletion.md, section 8). `markdown` with every mention of one of
// `handles` (lowercase, no `@`) naming `replacement` instead, and nothing else changed. A mention is
// exactly what `extractMentionHandles` reads as one (the same walk over the same tree): never in code
// or an address, the whole handle (`@ana.maria` is not `@ana`), a trailing period left out, and
// `@[ana](url)` or `&#64;ana` is a mention of `ana`. Only the handle's characters are replaced, where
// they are written, so the `@` and any markup around them stay. A handle split by markup (`@a**na**`) has
// the replacement split at the same places, so none of the markup is left empty, and the backslashes
// that escape it (`@ana\_b`) go. One that is not a whole word in the source is left alone.
export function replaceMentions(
  markdown: string,
  handles: ReadonlySet<string>,
  replacement: string,
): string {
  // NOTE: Codex r1 on #964. An `@` may be written as an entity (`&#64;ana`).
  if (
    handles.size === 0 ||
    (!markdown.includes("@") && !markdown.includes("&"))
  )
    return markdown;
  const blocks: Spanned[] = [];
  collectPhrasingSpans(parseMarkdownTree(markdown), markdown, blocks);
  const edits: Array<[number, number, string]> = [];
  for (const block of blocks) {
    // NOTE: `at` is per code point; a match index is per UTF-16 unit. One pass builds the map
    // (Codex r2 on #964: no rescan per mention).
    const pointAt = new Map<number, number>();
    let unit = 0;
    let point = 0;
    for (const ch of block.text) {
      pointAt.set(unit, point);
      unit += ch.length;
      point += 1;
    }
    for (const match of block.text.matchAll(MENTION)) {
      const written = (match[2] ?? "").replace(/\.+$/, "");
      if (written.length < 2 || !handles.has(written.toLowerCase())) continue;
      const first = pointAt.get(
        (match.index ?? 0) + (match[1] ?? "").length + 1,
      );
      if (first === undefined) continue;
      const offsets = block.at.slice(first, first + written.length);
      const mapped =
        offsets.length === written.length &&
        offsets.every(
          (o, i) =>
            o > (offsets[i - 1] ?? -1) &&
            markdown[o]?.toLowerCase() === written[i]?.toLowerCase(),
        );
      if (!mapped) continue;
      const runs: Array<[number, number]> = [];
      for (const o of offsets) {
        const run = runs.at(-1);
        const start = run && markdown[o - 1] === "\\" ? o - 1 : o;
        if (run?.[1] === start) run[1] = o + 1;
        else runs.push([start, o + 1]);
      }
      const from = offsets[0] as number;
      const to = (offsets.at(-1) as number) + 1;
      // NOTE: Codex r2 on #964. The run is a whole word in the source too, so an edit never lands
      // inside another handle.
      const before = markdown[from - 1] ?? "";
      const after = markdown[to] ?? "";
      const afterNext = markdown[to + 1] ?? "";
      if (WORD_CHAR.test(before)) continue;
      if (WORD_CHAR.test(after) || (after === "." && WORD_CHAR.test(afterNext)))
        continue;
      // NOTE: one character to each run but the last: emphasis that opened between two letters still does.
      runs.forEach(([start, end], i) => {
        const text =
          i < runs.length - 1 ? replacement.charAt(i) : replacement.slice(i);
        edits.push([start, end, text]);
      });
    }
  }
  if (edits.length === 0) return markdown;
  edits.sort((a, b) => a[0] - b[0]);
  const parts: string[] = [];
  let last = 0;
  for (const [from, to, text] of edits) {
    parts.push(markdown.slice(last, from), text);
    last = to;
  }
  parts.push(markdown.slice(last));
  return parts.join("");
}
