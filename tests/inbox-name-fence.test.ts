import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { MCP_TOOLS } = await import("@/api/features/mcp/mcp.tools");

// NOTE: fazer-ai/projects#84 freed the name "Inbox" for the notification inbox (what it means in
// Linear, Asana and ClickUp). No text a person or an agent reads may call a list of tasks "Inbox":
// not the locales, not the docs, not the published OpenAPI, not an MCP tool's description, in any
// case. Code is out of scope here: an inline code span, an object shape (`{ ..., inbox }`) and an
// identifier or path (`ensurePersonalInbox()`, the removed `/views/inbox`) name code, so they are
// taken out of the line before it is read. The contract's own names have their fence at the end.
// Every other exception is listed here, with why.
//
// fazer-ai/projects#88 then took the name: "Inbox" is now the notification page. So the fence reads
// what the line is about. A line that also speaks of notifications (`notifica`, which covers the
// English and the Portuguese) is that Inbox and passes, and so does every string of the notification
// page's own locale namespace (`inbox.*`), whose keys say what they are. A task list called Inbox
// still fails.
const INBOX = /\binbox(es)?\b|caixa de entrada/i;
const NOTIFICATIONS = /notifica/i;
const NOTIFICATION_PAGE_KEY = /^inbox\./;

function prose(line: string): string {
  return line
    .replace(/`[^`]*`/g, " ")
    .replace(/\{[^{}]*\}/g, " ")
    .replace(/\S*[/_]inbox\S*|\S*inbox[/_]\S*/gi, " ");
}

interface Allowed {
  file: string;
  // NOTE: the text around the match that makes it legitimate; a match elsewhere in the file fails.
  context: RegExp;
  why: string;
}

const ALLOWED: Allowed[] = [
  // NOTE: docs/projects.md's paragraph on the rename needs no entry since #88: it names the notification
  // Inbox, so the line passes on that.
  {
    file: "docs/auth.md",
    context: /control of the inbox/,
    why: "an e-mail inbox, not a task list",
  },
];

const ROOT = new URL("../", import.meta.url).pathname;

function linesWithInbox(text: string): Array<{ line: number; text: string }> {
  return text
    .split("\n")
    .map((line, index) => ({ line: index + 1, text: line }))
    .filter(
      ({ text: line }) => INBOX.test(prose(line)) && !NOTIFICATIONS.test(line),
    );
}

function offending(file: string, text: string): string[] {
  const allowed = ALLOWED.filter((entry) => entry.file === file);
  return linesWithInbox(text)
    .filter(
      ({ text: line }) => !allowed.some((entry) => entry.context.test(line)),
    )
    .map(
      ({ line, text: content }) =>
        `${file}:${line}: ${content.trim().slice(0, 160)}`,
    );
}

function keyedStringsOf(
  value: unknown,
  prefix = "",
  out: Array<{ key: string; text: string }> = [],
): Array<{ key: string; text: string }> {
  if (typeof value === "string") out.push({ key: prefix, text: value });
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value))
      keyedStringsOf(item, prefix ? `${prefix}.${key}` : key, out);
  return out;
}

function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, out);
  else if (value && typeof value === "object")
    for (const item of Object.values(value)) stringsOf(item, out);
  return out;
}

const scan = (pattern: string) => [...new Glob(pattern).scanSync(ROOT)].sort();

describe("no user-facing text calls a task list Inbox", () => {
  test("the pattern catches the name and leaves identifiers alone", () => {
    const hits = (text: string) => linesWithInbox(text).length;
    expect(hits("Tarefa criada no Inbox")).toBe(1);
    expect(hits("the personal Inbox")).toBe(1);
    expect(hits("two Inboxes")).toBe(1);
    expect(hits("vai para a caixa de entrada")).toBe(1);
    expect(hits("an inbox of tasks")).toBe(1);
    expect(
      hits(
        "kind PERSONAL_INBOX, ensurePersonalInbox(), GET /views/inbox, views_inbox",
      ),
    ).toBe(0);
    expect(hits("`inbox` is deprecated; { overdue, inbox }")).toBe(0);
    expect(hits("Your notifications (the web Inbox)")).toBe(0);
    expect(hits("As notificações chegam na Caixa de entrada")).toBe(0);
  });

  test("locales: every translated string, web and API, in every language", async () => {
    const files = [
      ...scan("src/client/locales/*.json"),
      ...scan("src/api/locales/*.json"),
    ];
    expect(files.length).toBeGreaterThanOrEqual(4);
    const found: string[] = [];
    for (const file of files) {
      const entries = keyedStringsOf(await Bun.file(`${ROOT}${file}`).json());
      for (const { key, text } of entries) {
        if (NOTIFICATION_PAGE_KEY.test(key)) continue;
        found.push(...offending(file, text).map((hit) => `${hit} (${key})`));
      }
    }
    expect(found).toEqual([]);
  });

  test("docs, AGENTS.md, CLAUDE.md and the README", async () => {
    const files = [
      ...scan("docs/**/*.md"),
      "AGENTS.md",
      "CLAUDE.md",
      "README.md",
    ];
    const found: string[] = [];
    for (const file of files) {
      if (!(await Bun.file(`${ROOT}${file}`).exists())) continue;
      found.push(...offending(file, await Bun.file(`${ROOT}${file}`).text()));
    }
    expect(found).toEqual([]);
  });

  test("the published OpenAPI document", async () => {
    const doc = await Bun.file(`${ROOT}openapi.json`).json();
    const found = stringsOf(doc).flatMap((text) =>
      offending("openapi.json", text),
    );
    expect(found).toEqual([]);
  });

  test("the MCP tools' names and descriptions, and their arguments' descriptions", () => {
    const found = MCP_TOOLS.flatMap((tool) =>
      stringsOf([tool.name, tool.description, tool.input]).flatMap((text) =>
        offending(`mcp:${tool.name}`, text),
      ),
    );
    expect(found).toEqual([]);
  });

  test("each exception still matches something, so a stale one is removed rather than kept", async () => {
    for (const entry of ALLOWED) {
      const text = await Bun.file(`${ROOT}${entry.file}`).text();
      const matched = linesWithInbox(text).some(({ text: line }) =>
        entry.context.test(line),
      );
      expect(`${entry.file}: ${matched}`).toBe(`${entry.file}: true`);
    }
  });
});

// NOTE: fazer-ai/projects#229. The fence above reads prose and lets identifiers through; this one
// reads the contract itself. No route, field, enum value or tool a client reads is named inbox:
// the undated view (`/views/inbox`, `views_inbox`, the `inbox` counter) is gone and the personal
// project's kind is `PERSONAL`. Notifications are not named inbox in the contract either, so the
// rule has no exception.
const NAMED_INBOX = /inbox/i;

function contractNames(
  value: unknown,
  path = "",
  out: string[] = [],
): string[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string" && NAMED_INBOX.test(item))
        out.push(`${path}[]: ${item}`);
      contractNames(item, path, out);
    }
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (NAMED_INBOX.test(key)) out.push(`${path}/${key}`);
      contractNames(item, `${path}/${key}`, out);
    }
  }
  return out;
}

describe("no name in the API contract says inbox", () => {
  test("the published OpenAPI document: paths, fields and enum values", async () => {
    const doc = await Bun.file(`${ROOT}openapi.json`).json();
    expect(contractNames(doc)).toEqual([]);
  });

  test("the MCP tools' names and their arguments", () => {
    const found = MCP_TOOLS.flatMap((tool) => [
      ...(NAMED_INBOX.test(tool.name) ? [tool.name] : []),
      ...contractNames(tool.input, `mcp:${tool.name}`),
    ]);
    expect(found).toEqual([]);
  });

  test("the schema's enum values", async () => {
    const schema = await Bun.file(`${ROOT}prisma/schema.prisma`).text();
    const values = [...schema.matchAll(/^enum \w+ \{([^}]*)\}/gm)].flatMap(
      ([, body]) => (body ?? "").split(/\s+/).filter(Boolean),
    );
    expect(values).toContain("PERSONAL");
    expect(values.filter((value) => NAMED_INBOX.test(value))).toEqual([]);
  });
});
