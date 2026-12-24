// NOTE: fazer-ai/projects#948 (docs/portability.md 4.4). The rewrite of an imported markdown text: the
// references, mentions, app links and attachment links of the source become the destination's, read
// on the parse tree `MarkdownView` draws, so nothing inside code (a block or a span) or inside an
// address is touched. Pure: the writer hands it the maps, and it answers the new text.
import { commentFragment } from "@/shared/deepLinks";
import {
  align,
  type MarkdownTreeNode,
  parseMarkdownForRewrite,
} from "@/shared/markdown";
import {
  appPathOf,
  PROJECT_REFERENCE_RE,
  TASK_REFERENCE_RE,
} from "@/shared/references";

export interface RewriteContext {
  // NOTE: the destination's number of a task or project the archive brings, by its number at the
  // source; null when it did not come in.
  task(number: string): string | null;
  project(number: string): string | null;
  // NOTE: the destination comment's id, by the archive's.
  comment(id: string): string | null;
  // NOTE: the destination file's id when it came in, its name when the archive has it but the file
  // did not come in, `hidden` when it did not come in and its name is not for the row being
  // rewritten (another task's file), null when the archive does not know the id.
  attachment(
    id: string,
  ): { id: string } | { name: string } | { hidden: true } | null;
  // NOTE: the destination handle of the person a source handle names, null when nobody here.
  person(handle: string): string | null;
  source: {
    // NOTE: the source instance's origin (from the manifest's `instanceUrl`), null when unreadable.
    origin: string | null;
    // NOTE: the source organization's slug and its old ones, lowercase.
    slugs: string[];
    slug: string;
    // NOTE: whether `/t/<n>` and `/p/<n>` with no slug are this organization's (organization 1's).
    ownsLegacyUrls: boolean;
  };
  destination: { origin: string; slug: string };
}

// NOTE: the client's reading of mentions and references, in one expression (MarkdownView's
// `INLINE_MARKS_RE`): each judged on the text as written.
const MENTION_SOURCE =
  "(?<![\\p{L}\\p{N}_.@-])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})";
const INLINE_MARKS = new RegExp(
  `${MENTION_SOURCE}|${TASK_REFERENCE_RE.source}|${PROJECT_REFERENCE_RE.source}`,
  "gu",
);

const ATTACHMENT_PATH_RE =
  /^\/api\/v1\/attachments\/([1-9][0-9]{0,18})(\/[a-z]+)?\/?$/;
const COMMENT_FRAGMENT_RE = /^#c-([1-9][0-9]{0,18})$/;
// NOTE: the content links MarkdownView opens in the page's organization (`isAttachmentUrl` of
// src/client/lib/attachmentUrl.ts, which the server does not import): relative, no trailing slash, no
// fragment. Any other attachment address with no `org` opens in organization 1 (Codex r9 on #975).
const PAGE_SCOPED_ATTACHMENT_RE =
  /^\/api\/v1\/attachments\/\d+\/content(\?[^#]*)?$/;

type Edit = { from: number; to: number; text: string };

// NOTE: what the rewrite says for a file that did not come in, after its name.
export const ATTACHMENT_LEFT_OUT = "(anexo não importado)";

const codeSpan = (text: string) => {
  // NOTE: a span fenced by one more backtick than its longest run, padded when it starts or ends
  // with one, as CommonMark reads it.
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
};

export function rewriteImportedMarkdown(
  markdown: string,
  context: RewriteContext,
): string {
  if (!markdown) return markdown;
  const tree = parseMarkdownForRewrite(markdown);
  if (!tree) return markdown;
  const edits: Edit[] = [];
  walk(tree, markdown, context, edits, false);
  if (edits.length === 0) return markdown;
  edits.sort((a, b) => a.from - b.from);
  const parts: string[] = [];
  let last = 0;
  for (const edit of edits) {
    if (edit.from < last) continue;
    parts.push(markdown.slice(last, edit.from), edit.text);
    last = edit.to;
  }
  parts.push(markdown.slice(last));
  return parts.join("");
}

function walk(
  node: MarkdownTreeNode,
  markdown: string,
  context: RewriteContext,
  edits: Edit[],
  inLink: boolean,
): void {
  switch (node.type) {
    case "code":
    case "inlineCode":
    case "html":
      return;
    case "text":
      if (!inLink) marks(node, markdown, context, edits);
      return;
    case "link":
    case "image":
      destination(node, markdown, context, edits);
      break;
    case "definition":
      definition(node, markdown, context, edits);
      return;
  }
  for (const child of node.children ?? [])
    walk(
      child as MarkdownTreeNode,
      markdown,
      context,
      edits,
      inLink || node.type === "link" || node.type === "linkReference",
    );
}

// NOTE: `#123`, `##12` and `@handle` in a text node, each edited where it is written in the source; one
// whose characters are not one run of the source (an escape, an entity) is left as it is.
function marks(
  node: MarkdownTreeNode,
  markdown: string,
  context: RewriteContext,
  edits: Edit[],
) {
  const value = node.value ?? "";
  if (!/[#@]/.test(value)) return;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const at = align(value, markdown, start, end);
  const units: number[] = [];
  let i = 0;
  for (const ch of value) {
    for (let k = 0; k < ch.length; k++) units.push(at[i] ?? -1);
    i += 1;
  }
  for (const match of value.matchAll(INLINE_MARKS)) {
    const index = match.index ?? 0;
    const whole = match[0];
    let written = whole;
    let replacement: string | null = null;
    if (match[2] !== undefined) {
      const number = context.task(match[2]);
      replacement = number
        ? `#${number}`
        : codeSpan(`${context.source.slug}#${match[2]}`);
    } else if (match[3] !== undefined) {
      const number = context.project(match[3]);
      replacement = number
        ? `##${number}`
        : codeSpan(`${context.source.slug}##${match[3]}`);
    } else {
      const handle = (match[1] ?? "").replace(/\.+$/, "");
      if (handle.length < 2) continue;
      written = `@${handle}`;
      const mapped = context.person(handle);
      replacement = mapped ? `@${mapped}` : codeSpan(written);
    }
    const offsets = units.slice(index, index + written.length);
    const from = offsets[0] ?? -1;
    if (
      from < 0 ||
      !offsets.every((o, k) => o === from + k) ||
      markdown.slice(from, from + written.length) !== written
    )
      continue;
    if (replacement === written) continue;
    // NOTE: a mark written escaped (`\\@ana`) is still read as one, so the escape goes with it when
    // the mark becomes code, or it would escape the span's opening backtick (Codex r2 on #975).
    const escaped =
      replacement.startsWith("`") && from > 0 && markdown[from - 1] === "\\";
    edits.push({
      from: escaped ? from - 1 : from,
      to: from + written.length,
      text: replacement,
    });
  }
}

// NOTE: the closing `]` of the label that opens at `open` (`[` or `![`), skipping escapes and nested
// brackets; -1 when there is none.
function labelEnd(markdown: string, open: number, until: number): number {
  let depth = 0;
  for (let i = open; i < until; i++) {
    const c = markdown[i];
    if (c === "\\") {
      i += 1;
      continue;
    }
    if (c === "[") depth += 1;
    else if (c === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// NOTE: where a link's destination is written, from just after the `(` that follows its label: an
// angle-bracketed one, or a bare one up to whitespace or the `)` that closes it.
function rawDestination(
  markdown: string,
  from: number,
  until: number,
): { from: number; to: number } | null {
  let i = from;
  while (i < until && /[ \t\n]/.test(markdown[i] ?? "")) i++;
  if (markdown[i] === "<") {
    const close = markdown.indexOf(">", i + 1);
    if (close < 0 || close > until) return null;
    return { from: i + 1, to: close };
  }
  let depth = 0;
  let j = i;
  for (; j < until; j++) {
    const c = markdown[j] ?? "";
    if (c === "\\") {
      j += 1;
      continue;
    }
    if (/\s/.test(c)) break;
    if (c === "(") depth += 1;
    if (c === ")") {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  return j > i ? { from: i, to: j } : null;
}

function destination(
  node: MarkdownTreeNode,
  markdown: string,
  context: RewriteContext,
  edits: Edit[],
) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined || typeof node.url !== "string")
    return;
  const slice = markdown.slice(start, end);
  let span: { from: number; to: number } | null = null;
  if (node.type === "link" && !slice.startsWith("[")) {
    // NOTE: an autolink, `<url>` or the bare address itself.
    span = slice.startsWith("<")
      ? { from: start + 1, to: end - 1 }
      : { from: start, to: end };
  } else {
    const open = node.type === "image" ? start + 1 : start;
    const close = labelEnd(markdown, open, end);
    if (close < 0 || markdown[close + 1] !== "(") return;
    span = rawDestination(markdown, close + 2, end);
  }
  if (!span) return;
  const raw = markdown.slice(span.from, span.to);
  // NOTE: fazer-ai/projects#1406. A domain typed with no scheme is read as the `https://` it links to.
  const address =
    span.from === start && node.url === `https://${raw}` ? node.url : raw;
  const mapped = mapUrl(address, context, labelOf(node));
  if (mapped === null) return;
  if ("text" in mapped) {
    edits.push({ from: start, to: end, text: mapped.text });
    return;
  }
  if (mapped.url !== address)
    edits.push({ from: span.from, to: span.to, text: mapped.url });
}

// NOTE: what a link or an image says, as plain text: an image's alt, a link's text.
function labelOf(node: MarkdownTreeNode): string {
  if (node.type === "image") return (node as { alt?: string }).alt ?? "";
  const parts: string[] = [];
  const collect = (n: MarkdownTreeNode) => {
    if (typeof n.value === "string" && n.type !== "html") parts.push(n.value);
    if (n.type === "image") parts.push((n as { alt?: string }).alt ?? "");
    for (const child of n.children ?? []) collect(child as MarkdownTreeNode);
  };
  for (const child of node.children ?? []) collect(child as MarkdownTreeNode);
  return parts.join("").trim();
}

// NOTE: `[label]: url` — the url after the colon, as a reference link's target.
function definition(
  node: MarkdownTreeNode,
  markdown: string,
  context: RewriteContext,
  edits: Edit[],
) {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const close = labelEnd(markdown, start, end);
  if (close < 0 || markdown[close + 1] !== ":") return;
  const span = rawDestination(markdown, close + 2, end);
  if (!span) return;
  const raw = markdown.slice(span.from, span.to);
  let mapped = mapUrl(raw, context);
  // NOTE: a definition is only an address, so a file that did not come in keeps the source's, on its
  // instance, as an unresolved app link does (Codex r1 on #975).
  if (mapped && "text" in mapped)
    mapped = mapUrl(raw, { ...context, attachment: () => null });
  if (mapped && "url" in mapped && mapped.url !== raw)
    edits.push({ from: span.from, to: span.to, text: mapped.url });
}

// NOTE: a destination of the source's app, the new one: an address of a task, a project or a comment,
// or a file's link. Null for anything else, which is left as it is.
function mapUrl(
  raw: string,
  context: RewriteContext,
  label?: string,
): { url: string } | { text: string } | null {
  // NOTE: `#c-<id>` alone is a comment of the page it is on, as MarkdownView follows it (Codex r2 on
  // #975); a comment that did not come in leaves the link as it is.
  const fragment = COMMENT_FRAGMENT_RE.exec(raw);
  if (fragment) {
    const id = context.comment(fragment[1] as string);
    return id ? { url: `#${commentFragment(id)}` } : null;
  }
  const relative = raw.startsWith("/") && !raw.startsWith("//");
  let url: URL;
  try {
    url = new URL(raw, relative ? "http://relative.invalid" : undefined);
  } catch {
    return null;
  }
  if (
    !relative &&
    (context.source.origin === null || url.origin !== context.source.origin)
  )
    return null;
  const origin = relative ? "" : context.destination.origin;
  // NOTE: a path of the source's app whose row is not here: on another instance it is qualified with
  // the source's origin, so it never opens whatever has that number or id here (Codex r1 on #975); on
  // the same instance it already opens the source's row.
  const elsewhere = () =>
    relative &&
    context.source.origin !== null &&
    context.source.origin !== context.destination.origin
      ? { url: `${context.source.origin}${raw}` }
      : null;
  const attachment = ATTACHMENT_PATH_RE.exec(url.pathname);
  if (attachment) {
    // NOTE: whose file the address opens: the organization its `org` names; with none, a content link
    // is opened in the organization of the page it is on (MarkdownView adds it), and any other route
    // in organization 1. A file of another organization is left as it is, whatever id it has (Codex
    // r7 on #975).
    // An empty `org=` is no selector to the server, and the view does not add the page's either.
    const owner = new URLSearchParams(url.search).get("org");
    const sources = owner
      ? context.source.slugs.includes(owner.toLowerCase())
      : (owner === null &&
          // NOTE: the address as the view reads it, normalized and without the source's origin (Codex
          // r10 and r11 on #975).
          PAGE_SCOPED_ATTACHMENT_RE.test(
            `${url.pathname}${url.search}${url.hash}`,
          )) ||
        context.source.ownsLegacyUrls;
    if (!sources) return elsewhere();
    const found = context.attachment(attachment[1] as string);
    // NOTE: a file of the source the archive does not know (removed before the export, say), or one
    // whose name is another task's to show, did not come in either: a link or an image of it is named
    // by what it says, with no address of the source (s7 of the verifier on #975). A definition, which
    // is only an address, keeps the source's.
    if ((!found || "hidden" in found) && label !== undefined)
      return { text: `${codeSpan(label || "anexo")} ${ATTACHMENT_LEFT_OUT}` };
    if (!found || "hidden" in found) return elsewhere();
    if ("name" in found)
      // NOTE: in code, which neither markdown nor the reference and mention passes read (a `#12.pdf`
      // would be a reference otherwise, Codex r2 on #975).
      return { text: `${codeSpan(found.name)} ${ATTACHMENT_LEFT_OUT}` };
    const query = new URLSearchParams(url.search);
    if (query.has("org")) query.set("org", context.destination.slug);
    const search = query.toString();
    return {
      url: `${origin}/api/v1/attachments/${found.id}${attachment[2] ?? ""}${search ? `?${search}` : ""}${url.hash}`,
    };
  }
  if (url.search) return null;
  const path = appPathOf(url.pathname);
  if (!path) return null;
  if (
    path.slug === null
      ? !context.source.ownsLegacyUrls
      : !context.source.slugs.includes(path.slug)
  )
    return null;
  const number =
    path.kind === "task" ? context.task(path.id) : context.project(path.id);
  if (!number) return elsewhere();
  let hash = "";
  if (url.hash) {
    const comment = COMMENT_FRAGMENT_RE.exec(url.hash);
    if (comment) {
      const id = context.comment(comment[1] as string);
      hash = id ? `#${commentFragment(id)}` : "";
    } else hash = url.hash;
  }
  const letter = path.kind === "task" ? "t" : "p";
  return {
    url: `${origin}/${context.destination.slug}/${letter}/${number}${hash}`,
  };
}
