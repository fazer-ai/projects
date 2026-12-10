// NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md). What the server, the web app and the `projects`
// CLI (#1035) agree on about an agent session and the command that reopens it.

export const AGENT_SESSION_CLIENT_MAX = 64;
export const AGENT_SESSION_ID_MAX = 200;
export const AGENT_SESSION_CWD_MAX = 4096;
export const AGENT_SESSION_URL_MAX = 2048;
// NOTE: the title a person gave the session in the client (`/rename`, `--name` in Claude Code,
// fazer-ai/projects#1042), kept to one line of at most this many characters.
export const AGENT_SESSION_TITLE_MAX = 200;
export const RESUME_TEMPLATE_MAX = 1000;

// NOTE: a client name, as a hook sends it and as a template is keyed: lowercase, digits, dot, dash or
// underscore. The plugins (#1034) send `claude-code` and `codex`.
export const AGENT_SESSION_CLIENT_PATTERN = "^[a-z0-9][a-z0-9._-]{0,63}$";

export const KNOWN_AGENT_CLIENTS = ["claude-code", "codex"] as const;

// NOTE: the template every client without one of its own falls back to, and the key it is stored
// under. Not a client a hook can name, because a client name never ends in `*`.
export const OTHER_AGENT_CLIENT = "*";

// NOTE: a session id as it is stored and as it reaches a command: what both clients use (a UUID)
// and what any client's id looks like, letters and digits first, then dots, dashes, colons or
// underscores. Nothing a shell expands, and no leading dash, so no client reads it as an option
// (Codex r2 on #1037). A hook's id outside it records nothing, and `agent_session_link` refuses it.
export const AGENT_SESSION_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$";

// NOTE: a directory as it is stored: absolute, POSIX (`/…`), a Windows drive (`C:\…`, `C:/…`) or a
// share (`\\host\…`), so it never starts with a dash. Anything else is ignored.
export function isAbsoluteDirectory(cwd: string): boolean {
  return /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(cwd);
}

export type ResumePlatform = "posix" | "windows";

// NOTE: Both clients resume a session by id from any directory but keep working in the CURRENT one
// (measured on Claude Code 2.1.333 and Codex 0.171.0), so the default enters the session's directory
// first, and only runs the client when that worked: a deleted checkout must not resume the session
// in whatever directory the terminal is in. Windows PowerShell 5.1 has no `&&`, and its `;` runs the
// next command after a failed one, so there the client runs inside an `if` on `Set-Location
// -PassThru`, which answers nothing when it fails; `-LiteralPath` keeps brackets in a folder name
// from being read as a wildcard. The placeholders are bare: `renderResumeCommand` quotes the values.
// A client with no default of its own has none (`null`): its session id is copied as data, never
// as a command, until the person writes one (Codex r2 on #1037).
export function defaultResumeTemplate(
  client: string,
  platform: ResumePlatform,
): string | null {
  const command =
    client === "claude-code"
      ? "claude --resume {id}"
      : client === "codex"
        ? "codex resume {id}"
        : null;
  if (command === null) return null;
  return platform === "windows"
    ? `if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { ${command} }`
    : `cd {cwd} && ${command}`;
}

function own(
  record: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

// NOTE: the person's template for a client: their own for that client, else their own for every
// other client (only for a client with no default of its own), else the default, else `null` (copy
// the session id). Own properties only, since a client may be named `constructor`.
export function resumeTemplateFor(
  client: string,
  saved: Readonly<Record<string, string>>,
  platform: ResumePlatform,
): string | null {
  const mine = own(saved, client);
  if (mine !== undefined) return mine;
  const known = (KNOWN_AGENT_CLIENTS as readonly string[]).includes(client);
  const other = own(saved, OTHER_AGENT_CLIENT);
  if (!known && other !== undefined) return other;
  return defaultResumeTemplate(client, platform);
}

// NOTE: a placeholder, bare or alone between a pair of quotes (`"{cwd}"`), which then gives up those
// quotes for the value's own.
const PLACEHOLDER = /(["']?)\{(id|cwd)\}\1/g;

// NOTE: a word that is exactly one placeholder, bare or alone between a pair of quotes.
const PLACEHOLDER_WORD = /^(["']?)\{(id|cwd)\}\1$/;

// NOTE: a word of the person's own: letters, digits and the path and option characters, nothing a
// shell reads as syntax (no quote, `$`, backquote, redirection, glob, pipe, brace or parenthesis).
// The backslash is there for Windows paths.
const PLAIN_WORD = /^[A-Za-z0-9._/:@%+,~\\=-]+$/;

// NOTE: words that are never the launcher: the shells' reserved words, after which the next word is a
// command, and the wrappers that run their next word (with options of their own whose operands this
// grammar would have to know). A person who wants one writes it into a script or alias of theirs.
const NOT_A_LAUNCHER = new Set([
  "!",
  "-",
  "bash",
  "call",
  "cmd",
  "dash",
  "fish",
  "iex",
  "invoke-expression",
  "ksh",
  "nocorrect",
  "noglob",
  "powershell",
  "pwsh",
  "sh",
  "start",
  "start-process",
  "zsh",
  "[[",
  "]]",
  "builtin",
  "case",
  "command",
  "coproc",
  "do",
  "doas",
  "done",
  "elif",
  "else",
  "env",
  "esac",
  "eval",
  "exec",
  "fi",
  "for",
  "foreach",
  "function",
  "if",
  "in",
  "nice",
  "nohup",
  "select",
  "source",
  "sudo",
  "then",
  "time",
  "until",
  "while",
  "xargs",
  ".",
]);

// NOTE: the only wrappers a template may have: entering the session's directory first, and only
// running the command when that worked. PowerShell 5.1's `;` runs the next command after a failed
// one, so its form is the default's own `if (...) { ... }` around the one command (Codex r6 on #1037).
const CD_WRAPPERS: { head: string[]; tail: string[] }[] = [
  { head: ["cd", "{cwd}", "&&"], tail: [] },
  {
    head: [
      "if",
      "(Set-Location",
      "-LiteralPath",
      "{cwd}",
      "-PassThru",
      "-ErrorAction",
      "SilentlyContinue)",
      "{",
    ],
    tail: ["}"],
  },
];

// NOTE: which wrapper of `CD_WRAPPERS` each platform's shell runs: `&&` is not PowerShell 5.1's,
// and `if (Set-Location ...)` is not a POSIX shell's.
const WRAPPER_OF: Record<ResumePlatform, number> = { posix: 0, windows: 1 };

// NOTE: a saved template is the person's on every platform, so one written with the other shell's
// wrapper is rendered with this one's around the same command, which is what the person meant:
// enter the directory, then run it only if that worked (Codex r9 on #1037). Anything else is left
// as it is, for `resumeTemplateProblem` to judge.
export function templateForPlatform(
  template: string,
  platform: ResumePlatform,
): string {
  const text = template.trim();
  if (/[^\S ]/.test(text)) return text;
  const words = text.split(/ +/);
  const mine = CD_WRAPPERS[WRAPPER_OF[platform]] as (typeof CD_WRAPPERS)[0];
  for (const [index, { head, tail }] of CD_WRAPPERS.entries()) {
    if (index === WRAPPER_OF[platform]) continue;
    if (words.length <= head.length + tail.length) continue;
    const end = words.slice(words.length - tail.length);
    const same = (part: string, word: string | undefined) =>
      part === "{cwd}" ? isPlaceholder(word ?? "", "cwd") : word === part;
    if (
      head.every((part, i) => same(part, words[i])) &&
      tail.every((part, i) => same(part, end[i]))
    ) {
      const command = words.slice(head.length, words.length - tail.length);
      return [...mine.head, ...command, ...mine.tail].join(" ");
    }
  }
  return text;
}

// NOTE: the program a launcher word names, whatever path or Windows extension it is spelled with:
// `/usr/bin/env` and `C:\\Windows\\System32\\cmd.exe` are `env` and `cmd` (Codex r6 on #1037).
function programOf(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, "");
}

export type ResumeTemplateProblem =
  | "resume_template_id"
  | "resume_template_position";

// NOTE: the two defaults are constants of this file, not the person's: they pass as they are, the
// PowerShell one with its `if (...) { ... }`, which the grammar below leaves out.
const DEFAULT_TEMPLATES = new Set(
  (["posix", "windows"] as const).flatMap((platform) =>
    KNOWN_AGENT_CLIENTS.map(
      (client) => defaultResumeTemplate(client, platform) as string,
    ),
  ),
);

function isPlaceholder(word: string, name?: "id" | "cwd"): boolean {
  const match = PLACEHOLDER_WORD.exec(word);
  return match !== null && (name === undefined || match[2] === name);
}

// NOTE: why a template cannot be saved, or `null` (Codex r2 to r5 on #1037). A fixed shape, not a
// shell grammar, so nothing about how a shell reads it has to be inferred:
//
//   [cd {cwd} &&]  launcher  argument...
//   if (Set-Location -LiteralPath {cwd} -PassThru -ErrorAction SilentlyContinue) { launcher argument... }
//
// - one line, words separated by spaces;
// - the optional wrapper enters the session's directory first and runs the command only when that
//   worked (`{cwd}` bare or alone between quotes);
// - then ONE command: the launcher is a plain word of the person's own (`PLAIN_WORD`), never a
//   placeholder, an assignment, a shell, a shell reserved word or a wrapper that runs its next word
//   (`NOT_A_LAUNCHER`, by the program's name whatever its path or extension), and every argument is a plain word or exactly one placeholder;
// - it contains `{id}`.
//
// Anything else is refused. What the person's own launcher does with its arguments is theirs: this
// keeps the shell from ever running a value, which the server already keeps to safe shapes.
export function resumeTemplateProblem(
  template: string,
  platform?: ResumePlatform,
): ResumeTemplateProblem | null {
  const text = template.trim();
  if (!text.includes("{id}")) return "resume_template_id";
  if (DEFAULT_TEMPLATES.has(text)) return null;
  if (/[^\S ]/.test(text)) return "resume_template_position";
  // NOTE: a POSIX shell reads an unquoted backslash as an escape, not a path separator, so a word
  // with one is not the word the check below reads (`s\\h` runs `sh`). The template is the
  // person's for every platform, so it is saved with backslashes (Windows paths need them) and
  // refused only when it renders for POSIX (Codex r7 on #1037).
  if (platform === "posix" && text.includes("\\")) {
    return "resume_template_position";
  }
  let words = text.split(/ +/);
  const same = (part: string, word: string | undefined) =>
    part === "{cwd}" ? isPlaceholder(word ?? "", "cwd") : word === part;
  for (const { head, tail } of CD_WRAPPERS) {
    if (words.length <= head.length + tail.length) continue;
    const end = words.slice(words.length - tail.length);
    if (
      head.every((part, i) => same(part, words[i])) &&
      tail.every((part, i) => same(part, end[i]))
    ) {
      words = words.slice(head.length, words.length - tail.length);
      break;
    }
  }
  const [launcher, ...args] = words;
  if (
    launcher === undefined ||
    !PLAIN_WORD.test(launcher) ||
    launcher.includes("=") ||
    NOT_A_LAUNCHER.has(programOf(launcher))
  ) {
    return "resume_template_position";
  }
  let hasId = false;
  for (const word of args) {
    if (isPlaceholder(word)) {
      if (isPlaceholder(word, "id")) hasId = true;
      continue;
    }
    if (!PLAIN_WORD.test(word)) return "resume_template_position";
  }
  return hasId ? null : "resume_template_position";
}

// NOTE: what a shell reads as one plain word with nothing to expand, and that no command reads as an
// option (no leading dash). Anything else is quoted.
const POSIX_PLAIN = /^[A-Za-z0-9._/:@%+=,][A-Za-z0-9._/:@%+=,-]*$/;
const POWERSHELL_PLAIN = /^[A-Za-z0-9._/\\:][A-Za-z0-9._/\\:-]*$/;

// NOTE: a value as one literal argument of the platform's shell. POSIX single quotes take everything
// literally but a single quote, closed and escaped (`'\''`); PowerShell's take everything literally
// but their own quotes, which are doubled, the typographic ones included since PowerShell reads them
// as quotes too. A plain word is left as is, so the common command reads as typed.
export function shellQuote(value: string, platform: ResumePlatform): string {
  if (platform === "windows") {
    if (POWERSHELL_PLAIN.test(value)) return value;
    return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (quote) => quote + quote)}'`;
  }
  if (POSIX_PLAIN.test(value)) return value;
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// NOTE: `{id}` and `{cwd}` filled in, every occurrence, in one pass, so a value that itself reads
// `{cwd}` is never filled again, each quoted for the platform's shell. The id and the directory come
// from an agent and the command is one the person runs, so this is only half of it: the server keeps
// the id to `AGENT_SESSION_ID_PATTERN` and the directory absolute, and a template that breaks
// `resumeTemplateProblem` renders nothing (`null`), whoever stored it. A session with no recorded
// directory drops the wrapper that enters it, and any other `{cwd}` is `.`.
export function renderResumeCommand(
  template: string,
  session: { sessionId: string; cwd: string | null },
  platform: ResumePlatform,
): string | null {
  let text = templateForPlatform(template, platform);
  if (resumeTemplateProblem(text, platform) !== null) return null;
  // NOTE: with no directory there is nowhere to enter, so the wrapper that enters it goes and only
  // the command is left: `codex resume <id>`, never `cd . && codex resume <id>` (fazer-ai/projects#1042).
  if (session.cwd === null) text = unwrapCd(text, platform);
  if (!new RegExp(AGENT_SESSION_ID_PATTERN).test(session.sessionId)) {
    return null;
  }
  return text.replace(PLACEHOLDER, (_match, _quote, name: string) =>
    shellQuote(
      name === "id" ? session.sessionId : (session.cwd ?? "."),
      platform,
    ),
  );
}

// NOTE: the command inside the platform's own directory wrapper (`CD_WRAPPERS`), or the template as
// it is when it has none.
function unwrapCd(text: string, platform: ResumePlatform): string {
  if (/[^\S ]/.test(text)) return text;
  const words = text.split(/ +/);
  const { head, tail } = CD_WRAPPERS[
    WRAPPER_OF[platform]
  ] as (typeof CD_WRAPPERS)[0];
  if (words.length <= head.length + tail.length) return text;
  const end = words.slice(words.length - tail.length);
  const same = (part: string, word: string | undefined) =>
    part === "{cwd}" ? isPlaceholder(word ?? "", "cwd") : word === part;
  if (
    head.every((part, i) => same(part, words[i])) &&
    tail.every((part, i) => same(part, end[i]))
  ) {
    return words.slice(head.length, words.length - tail.length).join(" ");
  }
  return text;
}

export function platformOfUserAgent(userAgent: string): ResumePlatform {
  return /windows/i.test(userAgent) ? "windows" : "posix";
}
