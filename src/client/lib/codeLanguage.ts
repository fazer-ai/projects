import { RENDER_BUDGET } from "@/client/lib/textPreview";

// NOTE: fazer-ai/projects#304. The side of syntax highlighting that lives in the main bundle: which
// grammar a file or a fenced block gets, whether a text is small enough to highlight, and the colors
// each kind of token takes. The highlighter itself (highlight.js and its grammars, `highlight.ts`) runs
// only in its worker (`highlight.worker.ts`, bundled on its own), so nothing here may import it.

// NOTE: every grammar `highlight.ts` registers. A test pins that the two lists agree.
export const LANGUAGES = [
  "bash",
  "c",
  "clojure",
  "cpp",
  "csharp",
  "css",
  "dart",
  "diff",
  "dockerfile",
  "dos",
  "elixir",
  "erlang",
  "go",
  "graphql",
  "ini",
  "java",
  "javascript",
  "json",
  "kotlin",
  "less",
  "lua",
  "makefile",
  "markdown",
  "nix",
  "perl",
  "php",
  "powershell",
  "properties",
  "python",
  "r",
  "ruby",
  "rust",
  "scala",
  "scss",
  "sql",
  "swift",
  "typescript",
  "xml",
  "yaml",
] as const;

export type Language = (typeof LANGUAGES)[number];

// NOTE: a file's extension (lowercased) or its whole name, and a fence's language word, to the grammar
// that reads it. Anything missing here stays plain: prisma, hcl, srt and vtt have no grammar in the
// set, and a fence with no language is not guessed (auto-detection runs every grammar over the text and
// still mistakes a log or a command's output for code).
const ALIASES: Record<string, Language> = {
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  shell: "bash",
  console: "bash",
  env: "bash",
  c: "c",
  h: "c",
  clj: "clojure",
  clojure: "clojure",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  "c++": "cpp",
  cs: "csharp",
  csharp: "csharp",
  css: "css",
  dart: "dart",
  diff: "diff",
  patch: "diff",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  bat: "dos",
  cmd: "dos",
  dos: "dos",
  ex: "elixir",
  exs: "elixir",
  elixir: "elixir",
  erl: "erlang",
  erlang: "erlang",
  go: "go",
  golang: "go",
  graphql: "graphql",
  gql: "graphql",
  ini: "ini",
  toml: "ini",
  cfg: "ini",
  conf: "ini",
  editorconfig: "ini",
  gitconfig: "ini",
  java: "java",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ndjson: "json",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  less: "less",
  lua: "lua",
  makefile: "makefile",
  make: "makefile",
  mk: "makefile",
  md: "markdown",
  markdown: "markdown",
  nix: "nix",
  pl: "perl",
  pm: "perl",
  perl: "perl",
  php: "php",
  ps1: "powershell",
  powershell: "powershell",
  pwsh: "powershell",
  properties: "properties",
  py: "python",
  python: "python",
  r: "r",
  rb: "ruby",
  ruby: "ruby",
  rs: "rust",
  rust: "rust",
  scala: "scala",
  scss: "scss",
  sql: "sql",
  swift: "swift",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  xml: "xml",
  html: "xml",
  svg: "xml",
  vue: "xml",
  svelte: "xml",
  yml: "yaml",
  yaml: "yaml",
};

function languageOf(word: string): Language | null {
  const key = word.toLowerCase();
  return Object.hasOwn(ALIASES, key) ? (ALIASES[key] ?? null) : null;
}

// NOTE: by the extension, or by the whole name for the files that have none (`Dockerfile`,
// `Makefile`), a dotfile without its dot (`.env`, `.editorconfig`). `.txt`, `.log` and a name the list
// does not know stay plain. The extension is read whole, not through `fileExtension`, whose badge takes
// at most five letters (Codex r6 on #324: `.graphql`, `.properties`, `.svelte`).
export function languageOfFile(fileName: string): Language | null {
  const name = fileName.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot > 0) return languageOf(name.slice(dot + 1));
  return languageOf(name.replace(/^\./, ""));
}

// NOTE: a fenced block's language, from the `language-*` class react-markdown puts on its `code`.
export function languageOfFence(className: unknown): Language | null {
  if (typeof className !== "string") return null;
  const match = /(?:^|\s)language-(\S+)/.exec(className);
  return match ? languageOf(match[1] ?? "") : null;
}

// NOTE: How much text is highlighted at all, bounded by counting, never by the clock (a fence that
// reads the time lets a slow phone freeze where a fast one would not). Past any of these the text is
// shown plain, with a note:
// - HIGHLIGHT_MAX_CHARS: the highlighter's work grows with the text it reads, and this keeps it in one
//   idle moment (measured on a loaded machine: 128 Ki characters of TypeScript in about 15 ms).
// - HIGHLIGHT_MAX_LINE: a line this long is minified or generated, nobody reads it as code, and an
//   unwrapped line of thousands of spans is the slowest thing the viewer could lay out.
// - HIGHLIGHT_MAX_SEGMENTS: the colored spans it may produce, counted while it runs, which stops it the
//   moment the count passes (`highlight.ts`). Five per line of the render budget.
export const HIGHLIGHT_MAX_CHARS = 128 * 1024;
export const HIGHLIGHT_MAX_LINE = 2000;
export const HIGHLIGHT_MAX_SEGMENTS = 5 * RENDER_BUDGET;

// NOTE: the checks that need no highlighter: the length, and the longest line.
export function highlightFits(text: string): boolean {
  if (text.length > HIGHLIGHT_MAX_CHARS) return false;
  let start = 0;
  while (start <= text.length) {
    const end = text.indexOf("\n", start);
    const stop = end === -1 ? text.length : end;
    if (stop - start > HIGHLIGHT_MAX_LINE) return false;
    if (end === -1) break;
    start = end + 1;
  }
  return true;
}

// NOTE: the kinds of token the highlighter tells apart, and the token class each is painted with.
// Only theme tokens, which `theme-contrast.test.ts` holds at 4.5:1 as text on every surface a code
// block sits on (bg-primary, bg-secondary, bg-tertiary) in both themes.
export const TONES = {
  keyword: "text-purple",
  string: "text-success",
  number: "text-warning",
  comment: "text-text-muted",
  title: "text-accent",
  deletion: "text-error",
} as const;

export type Tone = keyof typeof TONES;

// NOTE: the token's color, keyed by the theme token's name, for the contrast test.
export const TONE_TOKENS = Object.values(TONES).map((cls) =>
  cls.replace(/^text-/, ""),
);

export interface Segment {
  text: string;
  tone: Tone | null;
}

export type HighlightedLines = Segment[][];
