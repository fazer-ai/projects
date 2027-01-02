import { describe, expect, test } from "bun:test";

// NOTE: The gate #114 found missing. `bun i18n:check` only says the catalogs match what the extract
// would write, and the parser used to fill every locale with the call site's English default, so a
// key nobody translated passed as done ("A clear week ahead" on the pt-BR Next 7 days screen). Every
// pt-BR value must now be non-empty and different from English, unless it is a word Portuguese uses
// as is, listed here by key.
const SAME_IN_BOTH: Record<string, readonly string[]> = {
  client: [
    // NOTE: fazer-ai/projects#654. Product names and terms Portuguese uses as is (Tracker, Webhook,
    // Token, URL, App, Forgejo, GitHub, MCP).
    "adminBugReports.issueTracker",
    "adminBugReports.row.app",
    "adminBugReports.row.mcp",
    "bugReportDestinations.forgejo",
    "bugReportDestinations.github",
    "bugReportDestinations.kind.tracker",
    "bugReportDestinations.kind.webhook",
    "bugReportDestinations.provider",
    "bugReportDestinations.token",
    "bugReportDestinations.url",
    "admin.email",
    "admin.limits.rawBytes",
    "agents.handle",
    "apiKeys.token",
    "board.display.sort.manual",
    "board.group.status",
    "board.layout.gantt",
    "board.layout.kanban",
    "board.layout.label",
    "common.email",
    "common.notAvailable",
    // NOTE: two numbers and a dash, the same in both languages (fazer-ai/projects#957).
    "common.pagination.range",
    // NOTE: the Pessoal is a product name in both languages (fazer-ai/projects#976).
    "exports.scopeBadge.personal",
    "markdown.table.size",
    "nav.admin",
    "notificationSettings.push",
    "notificationSettings.web",
    "offline.queue.field.status",
    "oversight.ownerAdmin",
    "photo.zoom",
    "profile.handle",
    "projects.icon.tabEmoji",
    "projects.workflow.category.backlog",
    "settings.aboutDevBuild",
    "settings.aboutEditionFree",
    "settings.aboutEditionPro",
    "settings.aboutEditionSaas",
    "settings.aboutLicenseFree",
    "settings.passkeyDefaultLabel",
    "settings.roleAdmin",
    "settings.twoFactorStatus",
    "settings.webhooks",
    "webhooks.fullEvent",
    "webhooks.title",
    "task.activity.field.statusId",
    "task.attachments.viewer.jsonItems_one",
    "task.comments.reactions.chip",
    "task.fields.status",
  ],
  api: ["errors.savedViewMissingStatus"],
};

const CATALOGS = [
  { label: "client", dir: "src/client/locales" },
  { label: "api", dir: "src/api/locales" },
] as const;

type Catalog = { [key: string]: string | Catalog };

function flatten(catalog: Catalog, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(catalog)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") out.set(path, value);
    else for (const entry of flatten(value, path)) out.set(...entry);
  }
  return out;
}

// NOTE: Portuguese has a `_many` plural English lacks (`Intl.PluralRules("pt-BR")` picks it for
// 1000000), so a pt-BR plural form can have no key of its own in en. Its English counterpart is the
// base's `_other`, the form English uses for the same counts (#114: `task.recurrence.history_many`
// was "History ({{count}})" in pt-BR, outside a same-key comparison).
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

function englishFor(en: Map<string, string>, key: string): string | undefined {
  const same = en.get(key);
  if (same !== undefined || !PLURAL_SUFFIX.test(key)) return same;
  return en.get(key.replace(PLURAL_SUFFIX, "_other"));
}

async function read(dir: string, locale: string): Promise<Map<string, string>> {
  return flatten(await Bun.file(`${dir}/${locale}.json`).json());
}

describe("the pt-BR catalogs are translated", () => {
  for (const { label, dir } of CATALOGS) {
    test(`${label}: no pt-BR value is empty or the English text, outside the list of words kept as is`, async () => {
      const en = await read(dir, "en");
      const pt = await read(dir, "pt-BR");
      const allowed = new Set(SAME_IN_BOTH[label]);
      const untranslated = [...pt]
        .filter(
          ([key, value]) =>
            value.trim() === "" ||
            (englishFor(en, key) === value && !allowed.has(key)),
        )
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
      expect(untranslated).toEqual([]);
    });

    test(`${label}: every pt-BR key is an en key, or a plural form of a base en has`, async () => {
      const en = await read(dir, "en");
      const pt = await read(dir, "pt-BR");
      const orphans = [...pt.keys()].filter(
        (key) => englishFor(en, key) === undefined,
      );
      expect(orphans).toEqual([]);
    });

    test(`${label}: every word kept as is still is, so the list cannot hide a key that changed`, async () => {
      const en = await read(dir, "en");
      const pt = await read(dir, "pt-BR");
      const stale = (SAME_IN_BOTH[label] ?? []).filter(
        (key) => !en.has(key) || en.get(key) !== pt.get(key),
      );
      expect(stale).toEqual([]);
    });
  }
});

// NOTE: the same catalog calls the field "Etiquetas"; "Sem label" on the grouping menu read as a
// string nobody translated (#114). Placeholders (`{{label}}`), API field names (`labelIds`) and code
// spans (the API reference's `labels` field, fazer-ai/projects#670) are not words the reader sees as
// prose, so they are left out of the match.
describe("pt-BR says etiqueta, never label", () => {
  for (const { label, dir } of CATALOGS) {
    test(label, async () => {
      const pt = await read(dir, "pt-BR");
      const english = [...pt]
        .filter(([, value]) =>
          /\blabels?\b/i.test(
            value.replace(/\{\{[^}]*\}\}/g, "").replace(/`[^`]*`/g, ""),
          ),
        )
        .map(([key, value]) => `${key} = ${JSON.stringify(value)}`);
      expect(english).toEqual([]);
    });
  }
});

describe("the parser leaves a new key empty outside English", () => {
  for (const config of [
    "i18next-parser.config.cjs",
    "i18next-parser.api.config.cjs",
  ]) {
    test(config, () => {
      const { defaultValue } = require(
        `${import.meta.dir}/../../${config}`,
      ) as {
        defaultValue: (
          locale: string,
          namespace: string,
          key: string,
          value?: string,
        ) => string;
      };
      expect(defaultValue("en", "translation", "a.key", "Some text")).toBe(
        "Some text",
      );
      expect(defaultValue("pt-BR", "translation", "a.key", "Some text")).toBe(
        "",
      );
    });
  }
});
