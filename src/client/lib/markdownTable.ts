import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import {
  autolinkLiteralLinks,
  autolinkLiteralSyntax,
  noDomainAfterWww,
} from "@/shared/autolinkLiteral";
import {
  GFM_MDAST_EXTENSIONS,
  markdownTooComplexToRender,
} from "@/shared/markdown";

// GFM tables written from a grid of cells: what a block pasted from a spreadsheet becomes in the
// markdown editor (fazer-ai/projects#523), and what the table grid writes back (#524). Pure, no
// React: the clipboard readers take the strings a paste event carries.

export type TableAlign = "left" | "center" | "right" | null;

export interface TableModel {
  rows: string[][];
  aligns: TableAlign[];
}

// NOTE: a cell is one line in GFM, and an unescaped `|` would end it. A cell is markdown source (the
// grid of #524 edits it as such), so a pipe the source already escapes stays as it is: the pipe gets
// a backslash only when an even number of them (none included) stands before it. A scan, not a
// regex (Codex r3 on #525): `\s*\n` and `(\\*)\|` retry from every position of a long run of
// spaces or backslashes, which a pasted cell can carry by the tens of thousands.
// NOTE: Codex r6 on #525. A lone CR breaks a line too, in a quoted cell as between rows.
export function oneLine(value: string): string {
  if (!/[\r\n]/.test(value)) return value;
  return value
    .split(/\r\n?|\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
}

export function cellText(value: string): string {
  const line = oneLine(value);
  let out = "";
  let slashes = 0;
  for (const ch of line) {
    if (ch === "|" && slashes % 2 === 0) out += "\\";
    out += ch;
    slashes = ch === "\\" ? slashes + 1 : 0;
  }
  // NOTE: only the padding GFM itself trims; a no-break or em space in a cell is its content and
  // survives a rewrite of the table (Codex r10 on #527).
  return gfmTrim(out);
}

// NOTE: Codex r1 on #525. What a spreadsheet holds is text, not markdown: `a\|b`, `<example>`,
// `*nota*` or `[1]` have to read back as typed, so each character markdown would act on inside a
// cell is escaped before the cell becomes source. `@` is left alone, a mention is wanted.
const MARKDOWN_IN_TEXT = /[\\`*_[\]<>&~]/g;

// NOTE: Codex r7 to r10 on #525. An address is left as it was: the preview's literal autolinks read
// a backslash inside one as part of it, so `https://x.com/my_file` escaped would link to `my\_file`.
// Which spans are addresses is asked of the preview's own parse (the pipeline `MarkdownView` draws
// with): a literal autolink or an `<...>` autolink, exactly as it bounds them, so where one starts
// and ends never drifts from what the preview links. A `|` in one goes in as `%7C`, the same
// address: in a table cell it needs a backslash, which the autolink would read as part of it too.
// Text past the preview's complexity guards is not parsed, and is escaped whole.
// NOTE: the last alternative is a domain typed with no scheme (fazer-ai/projects#1406).
const MAYBE_ADDRESS = /:\/\/|www\.|@|[a-z0-9]\.[a-z]{2}/i;

interface ParsedNode {
  type: string;
  value?: string;
  children?: ParsedNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

const isAddressSource = (source: string, shown: string) =>
  source === shown || source === `<${shown}>`;

// NOTE: Codex r19 and r20 on #525. The cell is parsed as the cell of a one-column table, which is
// what it will be: a leading `- `, `#` or `>` is text there, not a list, a heading or a quote. A `|`
// is read as a private-use character, one for one so offsets hold, or it would end the cell; the
// label reads it back. A cell that already holds that character is not parsed at all.
const CELL_OPEN = "| ";
const PIPE_STAND_IN = "\ue000";

function parseCell(text: string, escapedPaths = false): ParsedNode | null {
  if (
    !MAYBE_ADDRESS.test(text) ||
    text.includes(PIPE_STAND_IN) ||
    markdownTooComplexToRender(text)
  ) {
    return null;
  }
  try {
    const tree = fromMarkdown(
      `${CELL_OPEN}${text.replaceAll("|", PIPE_STAND_IN)} |\n| --- |`,
      {
        extensions: [gfm(), autolinkLiteralSyntax({ escapedPaths })],
        mdastExtensions: [...GFM_MDAST_EXTENSIONS, autolinkLiteralLinks()],
      },
    ) as ParsedNode;
    const shift = (node: ParsedNode) => {
      if (node.position?.start.offset !== undefined) {
        node.position.start.offset -= CELL_OPEN.length;
      }
      if (node.position?.end.offset !== undefined) {
        node.position.end.offset -= CELL_OPEN.length;
      }
      for (const child of node.children ?? []) shift(child);
    };
    shift(tree);
    return tree;
  } catch {
    return null;
  }
}

const label = (node: ParsedNode): string =>
  (node.value ?? (node.children ?? []).map(label).join("")).replaceAll(
    PIPE_STAND_IN,
    "|",
  );

function linkSpans(
  text: string,
  isAddress: (source: string, shown: string) => boolean,
  escapedPaths = false,
): Array<[number, number]> {
  const tree = parseCell(text, escapedPaths);
  if (!tree) return [];
  const spans: Array<[number, number]> = [];
  const walk = (node: ParsedNode) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "link" && start !== undefined && end !== undefined) {
      if (isAddress(text.slice(start, end), label(node))) {
        spans.push([start, end]);
      }
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  return spans;
}

const ESCAPED_IN_TEXT = "\\`*_[]<>&~";

// NOTE: an address can also become one only once the text around it is escaped: in
// `[site](https://x.com/a_b)` it is a link's destination, and with the brackets escaped the preview
// reads it as a literal autolink. So the escaped text is parsed too, and each literal autolink found
// there is mapped back onto the characters it covers in the cell as typed, with the character whose
// backslash it took in: trailing punctuation or a `&copy;` after an address is then written as
// typed, which the autolink leaves out as it does anywhere in the preview (a backslash there would be
// taken into the address). An e-mail and an `<...>` autolink are found in the text as typed, where
// no backslash splits them.
function addressSpans(value: string): Array<[number, number]> {
  const typed = linkSpans(value, isAddressSource);
  const starts: number[] = [];
  let escaped = "";
  for (let k = 0; k < value.length; k++) {
    const ch = value[k] ?? "";
    starts.push(escaped.length);
    escaped += ESCAPED_IN_TEXT.includes(ch) ? `\\${ch}` : ch;
  }
  starts.push(escaped.length);
  const firstAtOrPast = (offset: number) => {
    let low = 0;
    let high = value.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((starts[mid] ?? 0) < offset) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const fromEscaped = linkSpans(
    escaped,
    (source, shown) => source === shown,
    true,
  ).map(([start, end]): [number, number] => {
    const at = firstAtOrPast(start);
    return [(starts[at] ?? 0) === start ? at : at - 1, firstAtOrPast(end)];
  });
  const merged: Array<[number, number]> = [];
  for (const span of [...typed, ...fromEscaped].sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
    else merged.push([...span]);
  }
  return merged;
}

// NOTE: the characters markdown acts on, as named character references, for the stretch after an
// address that its link leaves out: a backslash there is taken into the address, and the autolink
// leaves a trailing reference out as it does punctuation. `~` has no ASCII name, so a stretch with
// one is written after a delimited address instead (`delimitedAddress`). `&` stays as typed:
// `&amp;` before letters would keep the autolink from leaving a `&copy;` out, which then reads `©`,
// as it does anywhere in the preview.
const NAMED: Record<string, string> = {
  "\\": "&bsol;",
  "`": "&grave;",
  "*": "&ast;",
  _: "&lowbar;",
  "[": "&lsqb;",
  "]": "&rsqb;",
  "<": "&lt;",
  ">": "&gt;",
};

type AddressSpan = { start: number; linked: number; end: number };

const escapeText = (text: string) =>
  text.replace(MARKDOWN_IN_TEXT, (ch) => `\\${ch}`);

// NOTE: fazer-ai/projects#526. A pair of `~` in the stretch an address's link leaves out strikes
// through what is between them (`https://x.com/~.~`), and neither escape of `~` survives there: a
// backslash is taken into the address, and `&#126;` is not left out of it. So the address is
// written delimited, which ends its link where it ended as typed and lets the stretch after it be
// escaped like any text: `<https://x.com/>` for one with a scheme, `[www.x.com/](<https://...>)`
// for a www one or a domain with no scheme, whose link the preview points at `https://`. An address with a `<`, a `>` or a
// control character in it fits neither (Codex r3 on #534) and is written as typed. So is one with
// an `@`, since a delimited link's text is read for mentions where a literal autolink's never is,
// and a `www.` with no domain after it, which the preview draws unlinked (Codex r2 on #534).
function delimitedAddress(address: string, after: string): string | null {
  if (!after.includes("~") || /[<>@\s\p{Cc}]/u.test(address)) return null;
  if (/^https?:/i.test(address)) return `<${address}>`;
  // NOTE: the destination is escaped like the label: a link's destination decodes `&copy;` and
  // backslash escapes, which the autolink keeps as typed (Codex r1 on #534).
  if (!/^www\./i.test(address) || !noDomainAfterWww(address)) {
    const escaped = escapeText(address);
    return `[${escaped}](<https://${escaped}>)`;
  }
  return null;
}

function writeCell(value: string, spans: AddressSpan[]) {
  let out = "";
  let at = 0;
  const placed: Array<[number, number]> = [];
  for (const { start, linked, end } of spans) {
    out += escapeText(value.slice(at, start));
    const from = out.length;
    const address = value.slice(start, linked).replaceAll("|", "%7C");
    const after = value.slice(linked, end);
    const delimited = delimitedAddress(address, after);
    out += delimited ?? address;
    placed.push([from, out.length]);
    out +=
      delimited === null
        ? after.replace(MARKDOWN_IN_TEXT, (ch) => NAMED[ch] ?? ch)
        : escapeText(after);
    at = end;
  }
  return { out: out + escapeText(value.slice(at)), placed };
}

// NOTE: what the cell should read once written: as typed, but for a `|` inside an address, which is
// written `%7C` and shows as such.
function shownAs(value: string, spans: AddressSpan[]): string {
  let shown = "";
  let at = 0;
  for (const { start, linked } of spans) {
    shown += value.slice(at, start);
    shown += value.slice(start, linked).replaceAll("|", "%7C");
    at = linked;
  }
  return shown + value.slice(at);
}

// NOTE: Codex r11 and r16 on #525. An address found in either parse is kept only as far as the cell
// as written links it: escaping the text around it can take away what made it one (`>www.x.com/_a_`
// is an autolink inside a blockquote, and not after `\>`), or end it sooner (the escaped parse reads
// `https://x.com/*.*` past where the written cell's link ends). A span that no longer links is
// dropped and escaped; one whose link ends inside it keeps the link as typed and writes the rest
// with named references (`https://x.com/&ast;.&ast;`), so it reads as typed and never as
// formatting. Each pass settles at least one span; past a few, the cell is escaped whole.
export function escapeMarkdownText(value: string): string {
  let spans: AddressSpan[] = addressSpans(value).map(([start, end]) => ({
    start,
    linked: end,
    end,
  }));
  for (let pass = 0; pass < 4 && spans.length > 0; pass++) {
    const { out, placed } = writeCell(value, spans);
    const tree = parseCell(out);
    if (tree && label(tree) === shownAs(value, spans)) return out;
    const linkEnd = new Map(
      linkSpans(
        out,
        (source, shown) =>
          isAddressSource(source, shown) || source.startsWith("["),
      ),
    );
    let settled = true;
    const next: AddressSpan[] = [];
    spans.forEach((span, k) => {
      const [from, to] = placed[k] ?? [-1, -1];
      const until = linkEnd.get(from);
      if (until === undefined) {
        settled = false;
        return;
      }
      if (until === to) {
        next.push(span);
        return;
      }
      settled = false;
      let at = span.start;
      for (let written = from; written < until && at < span.linked; at++) {
        written += value[at] === "|" ? 3 : 1;
      }
      next.push({ ...span, linked: at });
    });
    if (settled) return out;
    spans = next;
  }
  return writeCell(value, []).out;
}

// NOTE: Codex r4 on #525. Maxima are folded, never spread: a selection of a hundred thousand rows
// passes V8's limit on a call's arguments and throws.
function width(rows: string[][]): number {
  let widest = 1;
  for (const row of rows) widest = Math.max(widest, row.length);
  return widest;
}

function tableCells({ rows }: TableModel): string[][] {
  const columns = width(rows);
  return rows.map((row) =>
    Array.from({ length: columns }, (_, k) => cellText(row[k] ?? "")),
  );
}

function columnWidths(cells: string[][], padded: boolean): number[] {
  return Array.from({ length: cells[0]?.length ?? 1 }, (_, k) =>
    padded
      ? cells.reduce((widest, row) => Math.max(widest, row[k]?.length ?? 0), 3)
      : 3,
  );
}

// NOTE: the length of the source each layout writes, counted before a single padded string exists:
// padding repeats a column's longest cell on every row, so one long cell in a long column is a
// hundred times its own size once padded (Codex r2 on #525).
function sourceLength(cells: string[][], widths: number[], padded: boolean) {
  const separators = 3 * widths.length + 1;
  const rowLength = (row: string[]) =>
    separators +
    (padded
      ? widths.reduce((sum, w) => sum + w, 0)
      : row.reduce((sum, cell) => sum + cell.length, 0));
  return (
    cells.reduce((sum, row) => sum + rowLength(row) + 1, 0) +
    separators +
    widths.reduce((sum, w) => sum + w, 0)
  );
}

function writeSource(
  cells: string[][],
  aligns: TableAlign[],
  widths: number[],
  padded: boolean,
): string {
  const pad = (text: string, k: number) => {
    if (!padded) return text;
    const gap = (widths[k] ?? 3) - text.length;
    if (aligns[k] === "right") return " ".repeat(gap) + text;
    if (aligns[k] === "center") {
      const left = Math.floor(gap / 2);
      return " ".repeat(left) + text + " ".repeat(gap - left);
    }
    return text + " ".repeat(gap);
  };
  const line = (row: string[]) => `| ${row.map(pad).join(" | ")} |`;
  const delimiter = `| ${widths
    .map((w, k) => {
      if (aligns[k] === "center") return `:${"-".repeat(w - 2)}:`;
      if (aligns[k] === "right") return `${"-".repeat(w - 1)}:`;
      if (aligns[k] === "left") return `:${"-".repeat(w - 1)}`;
      return "-".repeat(w);
    })
    .join(" | ")} |`;
  const [header = [], ...body] = cells;
  return [line(header), delimiter, ...body.map(line)].join("\n");
}

// NOTE: the source padded so it reads as a table in the textarea.
export function serializeTable(model: TableModel): string {
  const cells = tableCells(model);
  return writeSource(cells, model.aligns, columnWidths(cells, true), true);
}

// NOTE: the source that fits in `limit` characters: padded when that fits, each cell as it is
// otherwise (the same table, only harder to read in the textarea), or null when not even that fits.
export function fitTable(model: TableModel, limit: number): string | null {
  const cells = tableCells(model);
  for (const padded of [true, false]) {
    const widths = columnWidths(cells, padded);
    if (sourceLength(cells, widths, padded) <= limit) {
      return writeSource(cells, model.aligns, widths, padded);
    }
  }
  return null;
}

// NOTE: plain amounts as a spreadsheet shows them: `1.200,00`, `R$ 1.800,50`, `12,5%`, `-3`, `$4.00`,
// with at most one space (or a no-break space) wherever a space may stand. A scan and not a regex
// (Codex r4 on #525): JSC backtracks into a repeated group with an optional part once per position,
// so `\d(?:[  ]?[\d.,])*` grew with the square of a long cell, and any pattern that allowed a run
// of spaces split it every way it could.
const CURRENCY_BEFORE = ["US$", "R$", "$", "€", "£"];
const CURRENCY_AFTER = ["%", "R$", "€"];
const DIGITS = "0123456789";

export function isNumericCell(value: string): boolean {
  const text = value.trim();
  let i = 0;
  const isSpace = (at: number) => text[at] === " " || text[at] === "\u00a0";
  const skipSign = () => {
    if (text[i] === "-" || text[i] === "+") i++;
  };
  const skipSpace = () => {
    if (isSpace(i)) i++;
  };
  skipSign();
  skipSpace();
  const before = CURRENCY_BEFORE.find((symbol) => text.startsWith(symbol, i));
  if (before) {
    i += before.length;
    skipSpace();
  }
  skipSign();
  if (!DIGITS.includes(text[i] || "x")) return false;
  i++;
  for (;;) {
    const next = isSpace(i) ? i + 1 : i;
    const ch = text[next];
    if (ch === undefined || !`${DIGITS}.,`.includes(ch)) break;
    i = next + 1;
  }
  if (i === text.length) return true;
  const suffixAt = isSpace(i) ? i + 1 : i;
  return CURRENCY_AFTER.some(
    (symbol) =>
      text.startsWith(symbol, suffixAt) &&
      suffixAt + symbol.length === text.length,
  );
}

// NOTE: a selection in a spreadsheet often reaches past the data, so blank rows and columns at the
// end go; a blank row or column in the middle is the person's and stays. A column whose body is
// all numbers is right-aligned, as the spreadsheet showed it.
export function tidyTable(rows: string[][]): TableModel {
  const columns = width(rows);
  let grid = rows.map((row) =>
    Array.from({ length: columns }, (_, k) => (row[k] ?? "").trim()),
  );
  // NOTE: Codex r3 on #525. The last row and column with anything in them are found first and the
  // grid is cut once: a selection a hundred thousand rows past the data was copied once per row.
  let lastRow = grid.length - 1;
  while (lastRow >= 0 && grid[lastRow]?.every((cell) => !cell)) lastRow--;
  grid = grid.slice(0, lastRow + 1);
  let lastColumn = 0;
  for (const row of grid) {
    for (let k = row.length - 1; k > lastColumn; k--) {
      if (row[k]) {
        lastColumn = k;
        break;
      }
    }
  }
  if (grid.length > 0) grid = grid.map((row) => row.slice(0, lastColumn + 1));
  const aligns = Array.from({ length: grid[0]?.length ?? 0 }, (_, k) => {
    const body = grid
      .slice(1)
      .map((row) => row[k] ?? "")
      .filter(Boolean);
    return body.length > 0 && body.every(isNumericCell)
      ? ("right" as const)
      : null;
  });
  return { rows: grid, aligns };
}

// NOTE: every block HTML draws on a line of its own, a nested table's cells included (Codex r11 and
// r13 on #525), or `12<pre>34</pre>` reads `1234`.
const BLOCK_IN_CELL =
  "br, p, div, li, h1, h2, h3, h4, h5, h6, tr, td, th, pre, blockquote, ul, ol, dl, dt, dd, hr, table, section, article, header, footer, figure, figcaption, address, details, summary";

function cellContent(cell: Element): string {
  for (const block of cell.querySelectorAll(BLOCK_IN_CELL)) {
    block.before(cell.ownerDocument.createTextNode(" "));
    block.after(cell.ownerDocument.createTextNode(" "));
  }
  return (cell.textContent ?? "").replace(/\s+/g, " ").trim();
}

// NOTE: Codex r1 on #525. The clamps HTML itself applies to a span (1000 columns, 65534 rows), read
// as the spec reads the attribute, so `colspan="Infinity"` or a huge number allocate no more than a
// browser would draw. `rowspan="0"` spans the rest of the cell's row group.
const MAX_COLSPAN = 1000;
const MAX_ROWSPAN = 65534;
// NOTE: every cell costs at least three characters of source (`|  `), so a grid past this many cells
// cannot fit the 200,000 the editor takes at most.
export const MAX_CLIPBOARD_CELLS = 70_000;

function spanOf(attribute: string | null, floor: number, ceiling: number) {
  const value = Number.parseInt(attribute ?? "", 10);
  if (!Number.isFinite(value) || value < floor) return floor;
  return Math.min(value, ceiling);
}

// NOTE: for each row, how many rows its group still has from it on, itself included. Counted once
// from the end, so a table of spans is not walked again for every cell.
function rowsLeftInGroups(rows: Element[]): number[] {
  const left: number[] = [];
  for (let r = rows.length - 1; r >= 0; r--) {
    const sameGroup = rows[r + 1]?.parentElement === rows[r]?.parentElement;
    left[r] = sameGroup ? (left[r + 1] ?? 0) + 1 : 1;
  }
  return left;
}

// NOTE: only a clipboard that is one table and nothing else. A table copied together with the text
// around it (a paragraph in a doc, a web page) pastes as the browser pastes it, or the text would
// be lost. `colspan` and `rowspan` keep their room as empty cells, so every column stays in line.
export function rowsFromHtml(html: string): string[][] | null {
  if (!/<table[\s>]/i.test(html)) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const noise of doc.querySelectorAll("style, script, title, meta")) {
    noise.remove();
  }
  const tables = [...doc.querySelectorAll("table")].filter(
    (table) => table.parentElement?.closest("table") === null,
  );
  const [table] = tables;
  if (tables.length !== 1 || !table) return null;
  // NOTE: Codex r4 on #525. A caption (a title, the units) has no place in a GFM table, so a table
  // that carries one pastes as the browser pastes it rather than losing it.
  if (table.querySelector("caption")?.textContent?.trim()) return null;
  const outside = (doc.body.textContent ?? "").replace(
    table.textContent ?? "",
    "",
  );
  if (outside.trim() !== "") return null;

  const grid: string[][] = [];
  const taken: boolean[][] = [];
  // NOTE: Codex r15 on #525. Rows in the order the table draws them: the header first and the footer
  // last, wherever their groups stand in the source (a `<tfoot>` written before the `<tbody>`).
  const rank = (row: Element) => {
    const group = row.parentElement?.tagName;
    return group === "THEAD" ? 0 : group === "TFOOT" ? 2 : 1;
  };
  const rows = [...table.querySelectorAll("tr")]
    .filter((row) => row.closest("table") === table)
    .map((row, order) => ({ row, order }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.order - b.order)
    .map(({ row }) => row);
  const rowsLeftAt = rowsLeftInGroups(rows);
  let allocated = 0;
  for (const [r, row] of rows.entries()) {
    grid[r] ??= [];
    taken[r] ??= [];
    let c = 0;
    for (const cell of row.children) {
      if (cell.tagName !== "TD" && cell.tagName !== "TH") continue;
      while (taken[r]?.[c]) c++;
      const colspan = spanOf(cell.getAttribute("colspan"), 1, MAX_COLSPAN);
      // NOTE: Codex r3 on #525. A span ends with its row group, as the browser draws it: a
      // `rowspan="2"` in a one-row `<thead>` takes no cell of the `<tbody>` below.
      const rowsLeft = rowsLeftAt[r] ?? 1;
      const rowspan =
        Number.parseInt(cell.getAttribute("rowspan") ?? "", 10) === 0
          ? rowsLeft
          : Math.min(
              spanOf(cell.getAttribute("rowspan"), 1, MAX_ROWSPAN),
              rowsLeft,
            );
      // NOTE: Codex r5 on #525. Spans are counted before they are laid out: a few kilobytes of
      // merged cells can cover millions, and past what any table under the cap holds, the paste is
      // left to the browser rather than built and then refused.
      allocated += colspan * rowspan;
      if (allocated > MAX_CLIPBOARD_CELLS) return null;
      const text = cellContent(cell);
      for (let dr = 0; dr < rowspan; dr++) {
        grid[r + dr] ??= [];
        taken[r + dr] ??= [];
        for (let dc = 0; dc < colspan; dc++) {
          (grid[r + dr] as string[])[c + dc] = dr === 0 && dc === 0 ? text : "";
          (taken[r + dr] as boolean[])[c + dc] = true;
        }
      }
      c += colspan;
    }
  }
  // NOTE: Codex r6 on #525. Rows of different lengths are padded to the widest, so the grid is
  // bounded as a rectangle too: one wide row over thousands of short ones passes the span count.
  if (width(grid) * grid.length > MAX_CLIPBOARD_CELLS) return null;
  const filled = grid.map((row) =>
    Array.from({ length: row.length }, (_, k) => row[k] ?? ""),
  );
  return filled.length > 0 ? filled : null;
}

// NOTE: tab-separated text, with the quoting Google Sheets and Excel write around a cell that holds
// a line break or a quote. Text that is not a grid (lines with different numbers of tabs, as in
// indented code) is not a table.
export function rowsFromTsv(text: string): string[][] | null {
  if (!text.includes("\t")) return null;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      // NOTE: Codex r5 on #525. A lone CR ends a row too (old Mac line endings); CRLF is one end.
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  // NOTE: Codex r5 on #525. A quote that never closes is not a spreadsheet's quoting, and reading it
  // as one would drop the quote and fold the lines after it into one cell.
  if (quoted) return null;
  row.push(cell);
  if (row.length > 1 || row[0] !== "") rows.push(row);
  const columns = rows[0]?.length ?? 0;
  if (columns < 2 && rows.length < 2) return null;
  return rows.every((r) => r.length === columns) ? rows : null;
}

// NOTE: the rows a paste turns into a table, or null for a paste the browser should make. A
// clipboard with html is read from the html alone: rich content that is not a table (a code
// editor's colored lines carry tabs too) stays the browser's. Only a block converts, two cells or
// more after tidying.
// NOTE: Codex r12 on #525. `limit` is the most source the table may take. Escaping only adds to a
// cell, so a table whose source is already past it unescaped cannot fit, and it comes back as it is,
// for `fitTable` to refuse, without parsing every cell for addresses first.
export function tableFromClipboard(
  clipboard: { html: string; plain: string },
  limit = Number.POSITIVE_INFINITY,
): TableModel | null {
  const rows = clipboard.html.trim()
    ? rowsFromHtml(clipboard.html)
    : rowsFromTsv(clipboard.plain);
  if (!rows) return null;
  const model = tidyTable(rows);
  const cells = model.rows.length * (model.rows[0]?.length ?? 0);
  if (cells < 2) return null;
  const typed = tableCells(model);
  if (sourceLength(typed, columnWidths(typed, false), false) > limit) {
    return model;
  }
  return {
    ...model,
    // NOTE: Codex r13 on #525. Each cell is put on one line before its addresses are looked for, so
    // the parse sees what the table will draw (an indented line on its own would read as code).
    rows: model.rows.map((row) =>
      row.map((cell) => escapeMarkdownText(oneLine(cell))),
    ),
  };
}

// NOTE: fazer-ai/projects#524. The rectangle a paste into the grid fills, as it was selected: blank
// rows and columns at its edges stay, since in the grid they clear the cells they land on, where a
// table of its own drops them (Codex r2 on #527). Cells come unescaped; the grid escapes them once
// it knows the block fits.
export function blockFromClipboard(clipboard: {
  html: string;
  plain: string;
}): string[][] | null {
  const rows = clipboard.html.trim()
    ? rowsFromHtml(clipboard.html)
    : rowsFromTsv(clipboard.plain);
  if (!rows) return null;
  const columns = width(rows);
  if (rows.length * columns < 2) return null;
  return rows.map((row) =>
    Array.from({ length: columns }, (_, k) => oneLine(row[k] ?? "").trim()),
  );
}

// NOTE: a table is a block: a blank line before and after it, unless one is already there.
export function blockInsertion(
  text: string,
  start: number,
  end: number,
  block: string,
): string {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lead =
    before === "" || before.endsWith("\n\n")
      ? ""
      : before.endsWith("\n")
        ? "\n"
        : "\n\n";
  const trail =
    after === "" || after.startsWith("\n\n")
      ? ""
      : after.startsWith("\n")
        ? "\n"
        : "\n\n";
  return lead + block + trail;
}

// NOTE: GFM trims only spaces and tabs around a row and its cells; a no-break space is content, and
// trimming it off the front of `\u00a0| a |` would take a whole column away (Codex r8 on #527).
function gfmTrim(value: string): string {
  // NOTE: a scan, not `/[ \t]+$/`, which backtracks over every run of spaces inside the text.
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === " " || value[start] === "\t"))
    start++;
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t"))
    end--;
  return value.slice(start, end);
}

// NOTE: a table row of the source as GFM splits it: on every `|` that is not escaped, with the
// outer pipes optional. A backslash escapes the character after it, so `\\|` is an escaped
// backslash and then a column (Codex r1 on #527); `\|` reads back as `|`, which `cellText` escapes
// again on the way out.
function splitSourceRow(line: string): string[] {
  let source = gfmTrim(line);
  if (source.startsWith("|")) source = source.slice(1);
  const cells: string[] = [];
  let cell = "";
  let closed = false;
  for (let i = 0; i < source.length; i++) {
    closed = false;
    if (source[i] === "\\" && source[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (source[i] === "\\" && i + 1 < source.length) {
      cell += source.slice(i, i + 2);
      i++;
    } else if (source[i] === "|") {
      cells.push(gfmTrim(cell));
      cell = "";
      closed = true;
    } else {
      cell += source[i];
    }
  }
  if (!closed || cells.length === 0) cells.push(gfmTrim(cell));
  return cells;
}

interface TableNode {
  type: string;
  align?: TableAlign[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

export interface TableInText {
  start: number;
  end: number;
  // NOTE: null for a table with more cells than the caller can lay out.
  model: TableModel | null;
}

function topLevelTables(
  text: string,
): { node: TableNode; start: number; end: number }[] {
  // NOTE: no shortcut on a pipe: a one-column table needs none, `Header\n:---\nbody` included
  // (Codex r6 on #527).
  if (markdownTooComplexToRender(text)) return [];
  let tree: { children?: TableNode[] };
  try {
    tree = fromMarkdown(text, {
      extensions: [gfm(), autolinkLiteralSyntax()],
      mdastExtensions: GFM_MDAST_EXTENSIONS,
    }) as { children?: TableNode[] };
  } catch {
    return [];
  }
  // NOTE: micromark drops a leading byte order mark before it counts offsets (Codex r9 on #527).
  const shift = text.startsWith("\uFEFF") ? 1 : 0;
  const tables: { node: TableNode; start: number; end: number }[] = [];
  for (const node of tree.children ?? []) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "table" && start !== undefined && end !== undefined) {
      tables.push({ node, start: start + shift, end: end + shift });
    }
  }
  return tables;
}

// NOTE: the ranges of the tables `tableAt` would find, from one parse, so the editor can answer
// "is the caret in a table" for every caret move of the same text without parsing it again.
export function tableRanges(text: string): [number, number][] {
  return topLevelTables(text).map(({ start, end }) => [start, end]);
}

// NOTE: fazer-ai/projects#524. The table the caret is in, found by the same parse the preview draws
// with (`MarkdownView`'s micromark pipeline), so a pipe table inside a fenced block, or a line of
// pipes that is not a table, is never offered for editing. Only a table at the top level of the
// text: one inside a list or a quote carries their markers on every line, which the grid would drop
// when it writes the table back. Text past the preview's own complexity guards is not parsed at all.
export function tableAt(
  text: string,
  caret: number,
  maxCells = Number.POSITIVE_INFINITY,
): TableInText | null {
  for (const { node, start, end } of topLevelTables(text)) {
    if (caret < start || caret > end) continue;
    // NOTE: a lone CR ends a line too (Codex r6 on #527).
    const lines = text.slice(start, end).split(/\r\n?|\n/);
    const header = splitSourceRow(lines[0] ?? "");
    // NOTE: measured before the rectangle is built: a thousand header columns over a thousand
    // one-cell rows is eight thousand characters and a million cells (Codex r4 on #527).
    if (header.length * (lines.length - 1) > maxCells) {
      return { start, end, model: null };
    }
    const fit = (row: string[]) =>
      Array.from({ length: header.length }, (_, k) => row[k] ?? "");
    return {
      start,
      end,
      model: {
        rows: [header, ...lines.slice(2).map((l) => fit(splitSourceRow(l)))],
        aligns: fit([]).map((_, k) => node.align?.[k] ?? null),
      },
    };
  }
  return null;
}

// NOTE: a block pasted into one cell of the grid fills from that cell, growing the grid as needed.
export function fillFrom(
  model: TableModel,
  row: number,
  column: number,
  block: string[][],
): TableModel {
  let blockWidth = 0;
  for (const pasted of block) blockWidth = Math.max(blockWidth, pasted.length);
  const columns = Math.max(model.rows[0]?.length ?? 0, column + blockWidth);
  const rows = Array.from(
    { length: Math.max(model.rows.length, row + block.length) },
    (_, r) =>
      Array.from({ length: columns }, (_, c) => {
        const pasted = block[r - row]?.[c - column];
        return pasted ?? model.rows[r]?.[c] ?? "";
      }),
  );
  const aligns = Array.from(
    { length: columns },
    (_, c) => model.aligns[c] ?? null,
  );
  return { rows, aligns };
}
