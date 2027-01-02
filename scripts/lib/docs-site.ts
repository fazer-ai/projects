// The product guides in `docs/site/<locale>/` (fullstack#632, step 2 of fullstack#514): what `bun docs:check` refuses
// before the site (`docs.fazer.ai`) ever reads them. Each page is compiled with the same MDX compiler
// the site's Fumadocs build runs, its frontmatter is validated, every internal link must reach a page
// of the same locale, every `/api/...` route a page cites must exist in the spec, and each `meta.json`
// must list only what exists. The rules and the formats: docs/docs-site.md.

import { readdir, stat } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { compile } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";

export const EDITIONS = ["Free", "Pro", "Cloud"] as const;
export const GUIDES_API_PREFIX = "/api";
export const REQUIRED_LOCALES = ["en", "pt-BR"] as const;
// NOTE: the locale whose page set every other locale must match.
const REFERENCE_LOCALE = "en";

const HTTP_METHODS = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
  "TRACE",
] as const;

// NOTE: the components the docs site hands its MDX renderer (Fumadocs' defaults, `components/mdx.tsx`
// in fazer-ai/docs). A capitalized element outside this list compiles to a component lookup that only
// fails when the site renders the page (fazer-ai/projects#891 r2). A lowercase element is plain HTML.
// NOTE: MDX's own rule (`recma-jsx-rewrite`): a name that is an ES identifier and does not start with a
// lowercase ASCII letter is a component lookup (`Banner`, `_Banner`, `$x`, `Ébano`), anything else a tag.
const ES_IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;
export function isComponentName(name: string): boolean {
  return ES_IDENTIFIER.test(name) && !/^[a-z]/.test(name);
}

const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

export const SITE_COMPONENTS = new Set([
  "Callout",
  "CalloutContainer",
  "CalloutTitle",
  "CalloutDescription",
  "Card",
  "Cards",
  "CodeBlockTab",
  "CodeBlockTabs",
  "CodeBlockTabsList",
  "CodeBlockTabsTrigger",
  // drawn by the docs site (fazer-ai/docs#66): diagrams and terminal screens of these guides
  "ProjectsPeopleDiagram",
  "ProjectsServerDiagram",
  "ProjectsChangesDiagram",
  "ProjectsAccessDiagram",
  "ProjectsTerminal",
]);

export interface DocsSiteProblem {
  file: string;
  message: string;
}

export interface SpecPaths {
  servers?: { url?: string }[];
  paths?: Record<string, Record<string, unknown>>;
}

interface MdNode {
  type: string;
  value?: string;
  identifier?: string;
  meta?: string | null;
  url?: string;
  alt?: string | null;
  title?: string | null;
  name?: string | null;
  attributes?: {
    type: string;
    name?: string;
    value?: string | null | { type: string; value?: string };
  }[];
  children?: MdNode[];
  position?: { start: { line: number; column: number } };
}

interface Frontmatter {
  data: unknown;
  body: string;
  error?: string;
}

// NOTE: the frontmatter lines are blanked, not removed, so a compile error in the body names the line
// the file has.
export function splitFrontmatter(text: string): Frontmatter {
  const lines = text.split("\n");
  if (lines[0]?.trimEnd() !== "---") {
    return { data: undefined, body: text, error: "no frontmatter" };
  }
  const end = lines.findIndex((line, i) => i > 0 && line.trimEnd() === "---");
  if (end === -1) {
    return { data: undefined, body: text, error: "frontmatter is not closed" };
  }
  const yaml = lines.slice(1, end).join("\n");
  const body = [
    ...Array.from({ length: end + 1 }, () => ""),
    ...lines.slice(end + 1),
  ].join("\n");
  try {
    return { data: Bun.YAML.parse(yaml), body };
  } catch (error) {
    return {
      data: undefined,
      body,
      error: `frontmatter is not valid YAML: ${(error as Error).message}`,
    };
  }
}

export function frontmatterProblems(data: unknown): string[] {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return ["frontmatter must be a mapping"];
  }
  const fields = data as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof fields.title !== "string" || fields.title.trim() === "") {
    problems.push("frontmatter needs a non-empty `title`");
  }
  if (
    fields.description !== undefined &&
    typeof fields.description !== "string"
  ) {
    problems.push("`description` must be a string");
  }
  const editions = fields.editions;
  const allowed = EDITIONS.join(", ");
  if (editions === undefined) {
    problems.push(
      `frontmatter needs \`editions\`, a list of the editions the page applies to (${allowed})`,
    );
  } else if (!Array.isArray(editions) || editions.length === 0) {
    problems.push(`\`editions\` must be a non-empty list of ${allowed}`);
  } else {
    for (const edition of editions) {
      if (!(EDITIONS as readonly unknown[]).includes(edition)) {
        // NOTE: fullstack#675. The hosted edition was called SaaS until 20/11/2026, so a page written then
        // gets the new name in its refusal.
        const renamed =
          edition === "SaaS" ? " (the hosted edition is called Cloud now)" : "";
        problems.push(
          `\`editions\` has ${JSON.stringify(edition)}, which is not one of ${allowed}${renamed}`,
        );
      }
    }
    if (new Set(editions).size !== editions.length) {
      problems.push("`editions` lists an edition twice");
    }
  }
  return problems;
}

// NOTE: the blocks whose inline content renders as one run of text. A method in plain text and the
// path in inline code next to it (`DELETE` then `` `/api/x` ``) are separate nodes, so the route scan
// reads the block's text joined, never one node at a time (fullstack#632 review r3).
const TEXT_BLOCKS = new Set(["paragraph", "heading", "tableCell"]);
// NOTE: an element written on one line (`<Callout>DELETE `/api/x`</Callout>`) holds its text and code
// directly, with no paragraph around them, so it is read as one text run too; one whose children
// include a block keeps them apart (fazer-ai/projects#891 r4).
const FLOW_NODES = new Set([
  "paragraph",
  "heading",
  "list",
  "listItem",
  "code",
  "blockquote",
  "table",
  "thematicBreak",
  "html",
  "mdxJsxFlowElement",
  "mdxFlowExpression",
]);
function isTextBlock(node: MdNode): boolean {
  if (TEXT_BLOCKS.has(node.type)) return true;
  const children = node.children ?? [];
  return (
    node.type === "mdxJsxFlowElement" &&
    children.length > 0 &&
    children.every((child) => !FLOW_NODES.has(child.type))
  );
}

function inlineText(node: MdNode): string {
  if (node.type === "text") return node.value ?? "";
  // NOTE: a code span ends its citation, so the prose glued after it (`/api/x`—it) is not read as
  // part of the path, while a method in the prose before it still qualifies it (fazer-ai/projects#891 r8).
  if (node.type === "inlineCode") return `${node.value ?? ""} `;
  if (node.type === "break") return "\n";
  // NOTE: a JSX `<br/>` breaks the line like a Markdown break (fazer-ai/projects#891 r11).
  if (
    (node.type === "mdxJsxTextElement" || node.type === "mdxJsxFlowElement") &&
    node.name === "br"
  ) {
    return "\n";
  }
  return (node.children ?? []).map(inlineText).join("");
}

function at(node: MdNode): string {
  if (node.type === "frontmatter") return "frontmatter:";
  const start = node.position?.start;
  return start ? `${start.line}:${start.column}` : "?";
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// NOTE: a bare URL is an autolink that runs to the next space and gives back only the ASCII punctuation
// at its end, so a curly quote, a dash or an ellipsis glued to it becomes part of the address, a 404
// (fazer-ai/projects#1113). The rule is what an address is made of (RFC 3986, without the apostrophe,
// plus letters of any script), not a list of the marks that may be glued.
const NOT_IN_AN_ADDRESS = /[^\p{L}\p{M}\p{N}\-._~:/?#[\]@!$&()*+,;=%]/u;

// NOTE: an internal link is a path relative to the page's file, to a page of the same locale, with or
// without `.mdx` (`./getting-started.mdx`, `../guides/mcp`, a folder for its index). A site-absolute
// path (`/docs/...`) is refused: whether it exists depends on where the site mounts the product, which
// this repository cannot see.
export function resolveInternalLink(
  url: string,
  pageFile: string,
  pages: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  if (url === "" || url.startsWith("#") || url.startsWith("//")) {
    return { ok: true };
  }
  // NOTE: React blocks a `javascript:` destination instead of navigating, and `data:`/`vbscript:`
  // run or embed what the check cannot read (fazer-ai/projects#891 r19).
  if (/^\s*(?:javascript|vbscript|data):/i.test(url)) {
    return {
      ok: false,
      reason: `link ${url.slice(0, 40)} uses an executable or inline scheme, which a guide cannot link to`,
    };
  }
  const glued = /^https?:/i.test(url) ? NOT_IN_AN_ADDRESS.exec(url) : null;
  if (glued) {
    return {
      ok: false,
      reason: `link ${url} has ${JSON.stringify(glued[0])} inside the address, which the autolink takes from the text around it; leave a space, use straight quotes, or percent-encode it if it belongs to the address`,
    };
  }
  if (SCHEME.test(url)) return { ok: true };
  let path: string;
  try {
    path = decodeURI(url.replace(/[?#].*$/, ""));
  } catch {
    return {
      ok: false,
      reason: `link ${url} has a malformed percent escape`,
    };
  }
  // NOTE: a link that is only a query (`?tab=x`) stays on the current page, as in a browser.
  if (path === "") return { ok: true };
  if (path.startsWith("/")) {
    return {
      ok: false,
      reason: `link ${url} is a site-absolute path; link to the page's file relatively (./page.mdx)`,
    };
  }
  const target = posix.normalize(posix.join(posix.dirname(pageFile), path));
  if (target === ".." || target.startsWith("../")) {
    return { ok: false, reason: `link ${url} leaves the locale's folder` };
  }
  const bare = target.replace(/\/$/, "");
  const candidates = bare.endsWith(".mdx")
    ? [bare]
    : [`${bare}.mdx`, posix.join(bare, "index.mdx")];
  if (candidates.some((candidate) => pages.has(candidate))) {
    return { ok: true };
  }
  return { ok: false, reason: `link ${url} points to no page of this locale` };
}

// NOTE: a guide's image (fazer-ai/projects#1074) sits beside its pages in the same locale and is named
// with that locale's suffix (`hub-pt.png` in pt-BR, `hub-en.png` in en): the docs site writes both
// locales into one folder (`x.mdx` and `x.en.mdx`), so the suffix is what keeps the two screenshots
// of one page apart, and the page links it relatively, which the site resolves with no rewrite.
export const IMAGE_FILE = /\.(?:png|jpe?g|webp)$/i;
export const MAX_IMAGE_BYTES = 1_000_000;
export function imageSuffix(locale: string): string {
  return locale === "pt-BR" ? "-pt" : `-${locale}`;
}

export function resolveImage(
  url: string,
  pageFile: string,
  images: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  // NOTE: an address with a scheme is judged as any link (an executable scheme is refused).
  if (SCHEME.test(url) || url.startsWith("//")) {
    return resolveInternalLink(url, pageFile, new Set());
  }
  if (url.startsWith("/")) {
    return {
      ok: false,
      reason: `image ${url.slice(0, 60)} is a site-absolute path; put it beside the guide and link it relatively (./name-pt.png)`,
    };
  }
  let path: string;
  try {
    path = decodeURI(url.replace(/[?#].*$/, ""));
  } catch {
    return { ok: false, reason: `image ${url} has a malformed percent escape` };
  }
  const target = posix.normalize(posix.join(posix.dirname(pageFile), path));
  if (!images.has(target)) {
    return { ok: false, reason: `image ${url} is no image of this locale` };
  }
  if (posix.dirname(target) !== posix.dirname(pageFile)) {
    return {
      ok: false,
      reason: `image ${url} is in another folder; put it beside the guide`,
    };
  }
  return { ok: true };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function apiPrefix(spec: SpecPaths): string | undefined {
  const url = spec.servers?.[0]?.url;
  if (typeof url !== "string") return undefined;
  const path = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  return path.startsWith("/") && path.length > 1
    ? path.replace(/\/$/, "")
    : undefined;
}

export interface RouteCitation {
  method?: string;
  path: string;
  raw: string;
  readable: boolean;
}

// NOTE: a closed rule, not a pattern of what a route looks like (fullstack#632 review r1 to r3). A citation
// starts at the spec's server prefix (`/api`) that is not the tail of a longer word or path
// (`src/api/x`), optionally glued to an origin (`http://127.0.0.1:3000/api/...`, or a shell variable holding one, `$PROJECTS_URL/api/...`, fazer-ai/projects#891 r3) and optionally right
// after a method (`GET /api/...`). It runs to the first whitespace or closing delimiter, then loses
// trailing sentence punctuation, the query and the fragment. What is left must be segments of plain
// path characters: anything else (`/api/health+x`, `/api/health;x`) is reported as unreadable, never
// validated by its prefix. The prefix alone (`/api`, `/api/*`) names no route and is skipped.
const PATH_SEGMENTS = /^(?:\/[A-Za-z0-9_\-.~{}:%@]+)+$/;
// NOTE: a client resolves `.` and `..` (also percent-encoded) before it sends the request, so such a
// segment never reaches the route it seems to name (fazer-ai/projects#891 r8).
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i;

const HUB_HOSTS = new Set(["app.fazer.ai"]);

function isHubOrigin(origin: string): boolean {
  if (!/^https?:\/\//.test(origin)) return false;
  try {
    return HUB_HOSTS.has(new URL(origin).host.toLowerCase());
  } catch {
    return false;
  }
}

export function findRouteCitations(
  text: string,
  prefix: string,
): RouteCitation[] {
  const pattern = new RegExp(
    `(?:\\b(${HTTP_METHODS.join("|")})\\s+["']?)?((?:https?:\\/\\/[^\\s/\`'"()<>\\[\\]]+|\\$\\{[A-Za-z_]\\w*(?::?[-?=+][^}\\s]*)?\\}|\\$[A-Za-z_]\\w*)?)(${escapeRegExp(prefix)}[^\\s\`'"()<>\\[\\]]*)`,
    "g",
  );
  const citations: RouteCitation[] = [];
  for (const match of text.matchAll(pattern)) {
    const [raw, method, origin = "", cited = ""] = match;
    const index = match.index ?? 0;
    const pathStart = index + raw.length - cited.length;
    const before = text[pathStart - 1];
    if (!origin && before !== undefined && /[A-Za-z0-9_\-./]/.test(before)) {
      continue;
    }
    // NOTE: an address on the hub (app.fazer.ai) names a route of the hub, never of this spec: the
    // self-hosting guide cites its version-notice source and its MCP (fazer-ai/docs#44).
    if (isHubOrigin(origin)) continue;
    const tail = cited.slice(prefix.length);
    if (tail !== "" && !/^[/?#]/.test(tail)) continue;
    // NOTE: a final `.` or `..` segment is a dot segment, not sentence punctuation (fazer-ai/projects#891 r9).
    const endsInDotSegment = /\/\.{1,2}$/.test(tail);
    const trimmed = endsInDotSegment ? tail : tail.replace(/[.,;:!?]+$/, "");
    // NOTE: one trailing slash is the alias the router accepts; a second leaves an empty segment,
    // which is not a readable route (fazer-ai/projects#891 r6).
    const route = trimmed.replace(/[?#].*$/, "").replace(/\/$/, "");
    // NOTE: a `<` or `[` right after the path opens a placeholder (`/api/health/<id>`,
    // `/api/v1/tasks/[taskId]`), never a delimiter around the citation, so the route is not what the
    // regex stopped at, even when nothing is left of it (`/api/<resource>`) (fazer-ai/projects#891 r2, r4).
    const opensPlaceholder =
      tail === trimmed &&
      !/[?#]/.test(trimmed) &&
      /^[<[]$/.test(text[index + raw.length] ?? "");
    if (!opensPlaceholder && (route === "" || route === "/*")) continue;
    const shown = raw
      .trim()
      .slice(0, raw.trim().length - (tail.length - trimmed.length));
    citations.push({
      method,
      path: route,
      raw: shown,
      readable:
        !opensPlaceholder &&
        PATH_SEGMENTS.test(route) &&
        !DOT_SEGMENT.test(route),
    });
  }
  return citations;
}

function segmentsMatch(specPath: string, cited: string): boolean {
  const specParts = specPath.split("/");
  const citedParts = cited.split("/");
  if (specParts.length !== citedParts.length) return false;
  return specParts.every((part, i) => {
    const citedPart = citedParts[i] as string;
    const specIsParam = /^\{[^}]+\}$/.test(part);
    const citedIsParam =
      /^\{[^}]+\}$/.test(citedPart) || /^:[A-Za-z_]\w*$/.test(citedPart);
    if (specIsParam) return citedPart !== "";
    return !citedIsParam && part === citedPart;
  });
}

interface ParameterShape {
  name?: string;
  in?: string;
  schema?: { pattern?: string };
}

// NOTE: a concrete value in a templated segment must fit the parameter's pattern in the spec, or a
// typo that happens to fill a parameter (`/v1/tasks/trahs` for `/v1/tasks/{id}`) passes as a route
// (fazer-ai/projects#891 r5). A placeholder (`{id}`, `:id`) fits anything. With a method, the
// pattern is that operation's; without one, any operation's that the value fits.
function valuesFit(
  specPath: string,
  cited: string,
  item: Record<string, unknown>,
  method: string | undefined,
): boolean {
  const specParts = specPath.split("/");
  const citedParts = cited.split("/");
  const operations = (
    method ? [item[method]] : HTTP_METHODS.map((m) => item[m.toLowerCase()])
  ).filter(
    (op): op is Record<string, unknown> => !!op && typeof op === "object",
  );
  const shared = (item.parameters as ParameterShape[] | undefined) ?? [];
  const fitsIn = (op: Record<string, unknown>) =>
    specParts.every((part, i) => {
      const param = /^\{([^}]+)\}$/.exec(part)?.[1];
      const value = citedParts[i] as string;
      if (
        !param ||
        /^\{[^}]+\}$/.test(value) ||
        /^:[A-Za-z_]\w*$/.test(value)
      ) {
        return true;
      }
      try {
        decodeURIComponent(value);
      } catch {
        return false;
      }
      const declared = [
        ...((op.parameters as ParameterShape[] | undefined) ?? []),
        ...shared,
      ].find((p) => p.in === "path" && p.name === param);
      const pattern = declared?.schema?.pattern;
      if (!pattern) return true;
      try {
        return new RegExp(pattern, "u").test(decodeURIComponent(value));
      } catch {
        return true;
      }
    });
  return operations.length === 0 || operations.some(fitsIn);
}

export function routeProblem(
  citation: RouteCitation,
  spec: SpecPaths,
): string | undefined {
  if (!citation.readable) {
    return `cites ${citation.raw}, which is not a plain route path (only letters, digits and - _ . ~ { } : % @ between slashes)`;
  }
  const paths = spec.paths ?? {};
  // NOTE: the exact path wins over a templated one, as in the router: `DELETE /api/v1/tasks/trash` is
  // the trash collection, which has no DELETE, not `/v1/tasks/{id}` (fazer-ai/projects#891 r1).
  const matches =
    paths[citation.path] !== undefined
      ? [citation.path]
      : Object.keys(paths).filter((path) => segmentsMatch(path, citation.path));
  if (matches.length === 0) {
    return `cites ${citation.raw}, which is not a route of openapi.json`;
  }
  const method = citation.method?.toLowerCase();
  const fitting = matches.filter((path) =>
    valuesFit(path, citation.path, paths[path] ?? {}, undefined),
  );
  if (fitting.length === 0) {
    return `cites ${citation.raw}, whose values do not fit the parameters of ${matches.join(", ")} in openapi.json`;
  }
  if (!method) return undefined;
  if (
    fitting.some(
      (path) =>
        paths[path]?.[method] !== undefined &&
        valuesFit(path, citation.path, paths[path] ?? {}, method),
    )
  ) {
    return undefined;
  }
  return `cites ${citation.raw}, but openapi.json has no ${citation.method} on that route`;
}

const TEXT_NODES = new Set(["text", "inlineCode", "code"]);
const LINK_NODES = new Set(["link", "definition", "image"]);
// NOTE: a reference image keeps its alt on its own node and its URL on the definition, so its alt is
// scanned here (fazer-ai/projects#891 r2).
const ALT_ONLY_NODES = new Set(["imageReference"]);
const REFERENCE_NODES = new Set(["imageReference", "linkReference"]);
const JSX_NODES = new Set(["mdxJsxFlowElement", "mdxJsxTextElement"]);
// NOTE: what MDX evaluates as JavaScript (`{...}`, `import`/`export`) can render a link or a route the
// check cannot read, so a guide may not use it: what cannot be checked is refused.
const CODE_NODES = new Set([
  "mdxFlowExpression",
  "mdxTextExpression",
  "mdxjsEsm",
]);
const LINK_ATTRIBUTES = new Set(["href", "src"]);

export interface PageInput {
  // NOTE: the page's path relative to its locale's folder, with `/` separators.
  file: string;
  text: string;
}

export async function pageProblems(
  page: PageInput,
  pages: ReadonlySet<string>,
  spec: SpecPaths,
  prefix: string,
  images: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const { data, body, error } = splitFrontmatter(page.text);
  const problems = error ? [error] : frontmatterProblems(data);
  const nodes: MdNode[] = [];
  try {
    await compile(body, {
      // NOTE: GFM, as the docs site's Fumadocs build compiles it, so a table is read cell by cell
      // (fazer-ai/projects#891 r1; the template waived it while no guide had a table).
      remarkPlugins: [
        remarkGfm,
        () => (tree: MdNode) => {
          const visit = (node: MdNode, inBlock: boolean) => {
            const block = !inBlock && isTextBlock(node);
            if (block) {
              nodes.push({
                type: "block",
                value: inlineText(node),
                position: node.position,
              });
            }
            if (
              (TEXT_NODES.has(node.type) && !inBlock) ||
              LINK_NODES.has(node.type) ||
              REFERENCE_NODES.has(node.type) ||
              JSX_NODES.has(node.type) ||
              CODE_NODES.has(node.type)
            ) {
              nodes.push(node);
            }
            for (const child of node.children ?? []) {
              visit(child, inBlock || block);
            }
          };
          visit(tree, false);
        },
      ],
    });
  } catch (compileError) {
    const message = compileError as {
      line?: number;
      column?: number;
      reason?: string;
      message?: string;
    };
    const where = message.line ? `${message.line}:${message.column ?? 0}` : "";
    problems.push(
      `does not compile as MDX${where ? ` (${where})` : ""}: ${message.reason ?? message.message}`,
    );
    return problems;
  }
  const checkText = (node: MdNode, text: string) => {
    for (const citation of findRouteCitations(text, prefix)) {
      const problem = routeProblem(citation, spec);
      if (problem) problems.push(`${at(node)} ${problem}`);
    }
  };
  // NOTE: every text the page renders is scanned for routes: the frontmatter's strings (the title
  // and the description are shown), the text and code, a link's destination, title and alt, and an
  // element's literal attributes.
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    for (const value of Object.values(data as Record<string, unknown>)) {
      if (typeof value === "string") checkText({ type: "frontmatter" }, value);
    }
  }
  // NOTE: a definition (`[x]: ./x.mdx`) does not say what it points to: the references that use it do.
  const referenced = (type: string) =>
    new Set(nodes.filter((n) => n.type === type).map((n) => n.identifier));
  const asImage = referenced("imageReference");
  const asLink = referenced("linkReference");
  for (const node of nodes) {
    if (CODE_NODES.has(node.type)) {
      problems.push(
        `${at(node)} uses a JavaScript expression or import/export, which the check cannot read; write it as Markdown or as a literal attribute`,
      );
      continue;
    }
    if (JSX_NODES.has(node.type)) {
      const name = node.name ?? "";
      // NOTE: React throws on children of a void element, so the page would compile and then fail to
      // render (fazer-ai/projects#891 r13).
      // NOTE: a script runs code the check cannot read, like an expression (fazer-ai/projects#891 r15).
      if (name === "script") {
        problems.push(
          `${at(node)} <script> runs code the check cannot read; show it in a fenced code block instead`,
        );
      }
      if (VOID_ELEMENTS.has(name) && (node.children ?? []).length > 0) {
        problems.push(
          `${at(node)} <${name}> cannot have children; close it as <${name} />`,
        );
      }
      if (isComponentName(name) && !SITE_COMPONENTS.has(name)) {
        problems.push(
          `${at(node)} uses <${name}>, which is not a component of the docs site (${[...SITE_COMPONENTS].join(", ")})`,
        );
      } else if (name.includes(".")) {
        problems.push(
          `${at(node)} uses <${name}>, a member expression the docs site does not provide`,
        );
      }
      for (const attribute of node.attributes ?? []) {
        const label = `<${node.name ?? ""}>`;
        if (attribute.type !== "mdxJsxAttribute") {
          problems.push(
            `${at(node)} ${label} spreads attributes, which the check cannot read`,
          );
          continue;
        }
        const { name = "", value } = attribute;
        if (value !== null && typeof value === "object") {
          problems.push(
            `${at(node)} ${label} sets ${name} with an expression, which the check cannot read; use a literal string`,
          );
          continue;
        }
        // NOTE: React wants an object with `__html` there, which a guide cannot write (fazer-ai/projects#891 r15).
        // NOTE: `srcDoc` is a whole HTML document the check cannot read (fazer-ai/projects#891 r16).
        if (name.toLowerCase() === "srcdoc") {
          problems.push(
            `${at(node)} ${label} sets srcDoc, an embedded document the check cannot read`,
          );
          continue;
        }
        if (name === "dangerouslySetInnerHTML") {
          problems.push(
            `${at(node)} ${label} sets dangerouslySetInnerHTML, which a guide cannot supply; write the content as Markdown`,
          );
          continue;
        }
        if (typeof value !== "string") {
          if (name === "style" && !isComponentName(node.name ?? "")) {
            problems.push(
              `${at(node)} ${label} sets style with no value, which React cannot render; use className`,
            );
          }
          if (LINK_ATTRIBUTES.has(name)) {
            problems.push(
              `${at(node)} ${label} has ${name} with no value, so it links nowhere`,
            );
          }
          continue;
        }
        // NOTE: React takes `style` as an object, which a literal string is not, so the page would
        // compile and then fail to render on the site (fazer-ai/projects#891 r10).
        if (name === "style" && !isComponentName(node.name ?? "")) {
          problems.push(
            `${at(node)} ${label} sets style as a string, which React cannot render; use className`,
          );
          continue;
        }
        if (name === "src" && node.name === "img") {
          const image = resolveImage(value, page.file, images);
          if (!image.ok) problems.push(`${at(node)} ${image.reason}`);
        } else if (LINK_ATTRIBUTES.has(name)) {
          const link = resolveInternalLink(value, page.file, pages);
          if (!link.ok) problems.push(`${at(node)} ${link.reason}`);
          // NOTE: an element's link, native or a site component such as `Card`, bypasses the site's
          // Markdown link renderer, so a source path (`./page.mdx`) reaches the browser as is
          // (fazer-ai/projects#891 r27, r28).
          else if (!SCHEME.test(value) && /\.mdx(?:[?#]|$)/.test(value)) {
            problems.push(
              `${at(node)} ${label} links to the source file ${value}, which the browser cannot open; use a Markdown link`,
            );
          }
        }
        checkText(node, value);
      }
      continue;
    }
    if (LINK_NODES.has(node.type) && typeof node.url === "string") {
      const imageUrl =
        node.type === "image" ||
        (node.type === "definition" && asImage.has(node.identifier));
      const linkUrl = !imageUrl || asLink.has(node.identifier);
      if (imageUrl) {
        const image = resolveImage(node.url, page.file, images);
        if (!image.ok) problems.push(`${at(node)} ${image.reason}`);
      }
      if (linkUrl) {
        const link = resolveInternalLink(node.url, page.file, pages);
        if (!link.ok) problems.push(`${at(node)} ${link.reason}`);
      }
      for (const text of [node.url, node.alt, node.title]) {
        if (typeof text === "string") checkText(node, text);
      }
    }
    if (ALT_ONLY_NODES.has(node.type) && typeof node.alt === "string") {
      checkText(node, node.alt);
    }
    if (
      (TEXT_NODES.has(node.type) || node.type === "block") &&
      typeof node.value === "string"
    ) {
      checkText(node, node.value);
    }
    // NOTE: a fenced block's `title="..."` is shown above it and lives in `meta`, not in the code
    // (fazer-ai/projects#891 r10).
    if (node.type === "code" && typeof node.meta === "string") {
      checkText(node, node.meta);
    }
  }
  return problems;
}

const SEPARATOR = /^---.*---$/;

// NOTE: the Fumadocs `meta.json` of one folder: `pages` lists page names (the file without `.mdx`),
// subfolder names, `---Label---` separators, `...` (everything else) and `...folder` (a subfolder's
// items inlined). In a folder whose list has no bare `...`, a page or subfolder left out is hidden
// from the navigation, so it is refused too.
export function metaProblems(
  meta: unknown,
  folderPages: ReadonlySet<string>,
  folderDirs: ReadonlySet<string>,
): string[] {
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) {
    return ["must be a JSON object"];
  }
  const fields = meta as Record<string, unknown>;
  const problems: string[] = [];
  if (fields.title !== undefined && typeof fields.title !== "string") {
    problems.push("`title` must be a string");
  }
  const entries = fields.pages;
  if (
    !Array.isArray(entries) ||
    entries.some((entry) => typeof entry !== "string")
  ) {
    problems.push("`pages` must be a list of strings");
    return problems;
  }
  const listed = new Set<string>();
  let rest = false;
  for (const entry of entries as string[]) {
    if (SEPARATOR.test(entry)) continue;
    if (entry === "...") {
      rest = true;
      continue;
    }
    if (entry.startsWith("...")) {
      const dir = entry.slice(3);
      if (!folderDirs.has(dir)) {
        problems.push(
          `\`pages\` lists ${entry}, but there is no folder ${dir}`,
        );
      }
      listed.add(dir);
      continue;
    }
    if (!folderPages.has(entry) && !folderDirs.has(entry)) {
      problems.push(
        `\`pages\` lists ${JSON.stringify(entry)}, which is no page (${entry}.mdx) or folder here`,
      );
    }
    listed.add(entry);
  }
  if (!rest) {
    for (const name of [...folderPages, ...folderDirs]) {
      if (!listed.has(name)) {
        problems.push(
          `\`pages\` leaves out ${name}, which would be hidden from the navigation`,
        );
      }
    }
  }
  return problems;
}

// NOTE: the file macOS leaves behind, which `.gitignore` keeps out of the repository, so
// they never reach the site and must not fail a local check (fazer-ai/projects#891 r32).
const OS_LEFTOVERS = new Set([".DS_Store"]);

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && !OS_LEFTOVERS.has(entry.name))
    .map((entry) =>
      relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"),
    )
    .sort();
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export async function checkDocsSite(
  root: string,
  spec: SpecPaths,
): Promise<{ problems: DocsSiteProblem[]; pages: number; locales: string[] }> {
  const problems: DocsSiteProblem[] = [];
  const report = (file: string, message: string) =>
    problems.push({ file, message });
  const prefix = apiPrefix(spec);
  if (!prefix) {
    report(
      "openapi.json",
      "has no server URL with a path (servers[0].url), so a cited route cannot be checked",
    );
    return { problems, pages: 0, locales: [] };
  }
  // NOTE: the guides cite routes under `/api`, and the scanner finds them by the spec's prefix, so a
  // spec served elsewhere would leave every citation unread instead of stale (fazer-ai/projects#891 r5).
  if (prefix !== GUIDES_API_PREFIX) {
    report(
      "openapi.json",
      `serves the API at ${prefix}, but the guides cite routes under ${GUIDES_API_PREFIX}; change both together`,
    );
    return { problems, pages: 0, locales: [] };
  }
  if (!(await isDirectory(root))) {
    report(root, "does not exist");
    return { problems, pages: 0, locales: [] };
  }
  const top = await readdir(root, { withFileTypes: true });
  const locales = top
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const entry of top) {
    if (!entry.isDirectory() && !OS_LEFTOVERS.has(entry.name)) {
      report(
        posix.join(root, entry.name),
        "only locale folders belong here (en, pt-BR)",
      );
    }
  }
  for (const locale of REQUIRED_LOCALES) {
    if (!locales.includes(locale)) {
      report(posix.join(root, locale), "this locale's folder is missing");
    }
  }
  const pageSets = new Map<string, Set<string>>();
  let pageCount = 0;
  for (const locale of locales) {
    const base = posix.join(root, locale);
    const files = await listFiles(join(root, locale));
    const pages = new Set(files.filter((file) => file.endsWith(".mdx")));
    const images = new Set(files.filter((file) => IMAGE_FILE.test(file)));
    // NOTE: `guides.mdx` and `guides/index.mdx` publish at the same address, so only one could be
    // reached (fazer-ai/projects#891 r11).
    const slugs = new Map<string, string>();
    for (const file of [...pages].sort()) {
      const slug = file.replace(/\.mdx$/, "").replace(/(?:^|\/)index$/, "");
      const other = slugs.get(slug);
      if (other) {
        report(
          posix.join(base, file),
          `publishes at the same address as ${other}; keep one of them`,
        );
      } else {
        slugs.set(slug, file);
      }
    }
    pageSets.set(locale, pages);
    pageCount += pages.size;
    const dirs = new Set<string>([""]);
    for (const file of files) {
      const parts = file.split("/");
      for (let i = 1; i < parts.length; i++) {
        dirs.add(parts.slice(0, i).join("/"));
      }
    }
    if (!files.includes("meta.json")) {
      report(
        posix.join(base, "meta.json"),
        "the locale's navigation is missing",
      );
    }
    for (const file of files) {
      const path = posix.join(base, file);
      if (file.endsWith(".mdx")) {
        const text = await Bun.file(join(root, locale, file)).text();
        for (const message of await pageProblems(
          { file, text },
          pages,
          spec,
          prefix,
          images,
        )) {
          report(path, message);
        }
      } else if (posix.basename(file) === "meta.json") {
        const folder = posix.dirname(file) === "." ? "" : posix.dirname(file);
        const direct = (set: Iterable<string>) =>
          new Set(
            [...set]
              .filter((item) => posix.dirname(item) === (folder || "."))
              .map((item) => posix.basename(item)),
          );
        const folderPages = new Set(
          [...direct(pages)].map((name) => name.replace(/\.mdx$/, "")),
        );
        const folderDirs = direct([...dirs].filter((dir) => dir !== ""));
        let meta: unknown;
        try {
          meta = await Bun.file(join(root, locale, file)).json();
        } catch (error) {
          report(path, `is not valid JSON: ${(error as Error).message}`);
          continue;
        }
        for (const message of metaProblems(meta, folderPages, folderDirs)) {
          report(path, message);
        }
      } else if (IMAGE_FILE.test(file)) {
        const suffix = imageSuffix(locale);
        if (!file.replace(IMAGE_FILE, "").endsWith(suffix)) {
          report(
            path,
            `an image of ${locale} ends its name with ${suffix} (name${suffix}.png), so the two locales' images never share a name on the site`,
          );
        }
        const size = (await stat(join(root, locale, file))).size;
        if (size > MAX_IMAGE_BYTES) {
          report(
            path,
            `is ${size} bytes, past the ${MAX_IMAGE_BYTES} an image of a guide may have; crop or compress it`,
          );
        }
      } else {
        report(
          path,
          "only .mdx pages, meta.json and images (.png, .jpg, .webp) belong in docs/site",
        );
      }
    }
  }
  const reference = pageSets.get(REFERENCE_LOCALE);
  if (reference) {
    for (const [locale, pages] of pageSets) {
      if (locale === REFERENCE_LOCALE) continue;
      for (const page of reference) {
        if (!pages.has(page)) {
          report(
            posix.join(root, locale, page),
            `missing: ${REFERENCE_LOCALE} has this page`,
          );
        }
      }
      for (const page of pages) {
        if (!reference.has(page)) {
          report(
            posix.join(root, locale, page),
            `${REFERENCE_LOCALE} has no such page`,
          );
        }
      }
    }
  }
  return { problems, pages: pageCount, locales };
}

// NOTE: what a guide may cite that openapi.json leaves out on purpose (fazer-ai/projects#889). The
// MCP transport is served at /api/mcp but hidden from the spec (`hide` in mcp.controller.ts, since it
// is not part of the REST surface), and `/api/v1` is the base every REST route of an agent sits under,
// cited as such with no method. Each entry names the methods a citation may put before it: only POST
// on /api/mcp, since GET and DELETE there answer 405. `/api/realtime/echo` is the WebSocket of the live
// updates (`.ws` in realtime.controller.ts), which the REST spec does not carry; the self-hosting guide
// cites it to check that a proxy forwards the upgrade (fazer-ai/projects#1022).
export const ROUTES_OUTSIDE_THE_SPEC: Record<string, Record<string, object>> = {
  "/mcp": { post: {} },
  "/v1": {},
  "/realtime/echo": { get: {} },
};

export function withRoutesOutsideTheSpec(spec: SpecPaths): SpecPaths {
  return { ...spec, paths: { ...ROUTES_OUTSIDE_THE_SPEC, ...spec.paths } };
}
