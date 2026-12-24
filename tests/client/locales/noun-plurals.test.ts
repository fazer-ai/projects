import { expect, test } from "bun:test";
import en from "@/client/locales/en.json";
import ptBR from "@/client/locales/pt-BR.json";
import { createTestI18n } from "@/tests/utils/i18n";

// NOTE: fazer-ai/projects#1098. A list's count line names its rows with a `noun` key ("1 relato",
// "3 relatos"): its singular is a word of its own, so a `noun_one` copied from `noun_other` shows "1
// relatos". Every noun of the catalogs answers a different word for one and for several.

type Tree = { [key: string]: string | Tree };

function nounKeys(tree: Tree, prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    if (typeof value !== "string") return nounKeys(value, `${prefix}${key}.`);
    return /(^|[a-z])(noun|Noun)_one$/.test(key)
      ? [`${prefix}${key.slice(0, -"_one".length)}`]
      : [];
  });
}

const catalogs = { en, "pt-BR": ptBR } as const;

for (const [lng, catalog] of Object.entries(catalogs)) {
  test(`${lng}: every list noun has a singular of its own`, () => {
    const i18n = createTestI18n(lng, { [lng]: { translation: catalog } });
    const keys = nounKeys(catalog as Tree);
    expect(keys).toContain("adminBugReports.noun");
    const same = keys.filter(
      (key) => i18n.t(key, { count: 1 }) === i18n.t(key, { count: 2 }),
    );
    expect(same).toEqual([]);
  });
}

// NOTE: fazer-ai/projects#1080. Admin's Users link names its badge with this one.
test("the pending accounts count reads 1 account and 1 conta", () => {
  const pt = createTestI18n("pt-BR", { "pt-BR": { translation: ptBR } });
  const english = createTestI18n("en", { en: { translation: en } });
  const read = (i18n: typeof pt, count: number) =>
    i18n.t("admin.pendingUsersCount", { count });
  expect(read(english, 1)).toBe("1 account waiting for verification");
  expect(read(english, 2)).toBe("2 accounts waiting for verification");
  expect(read(pt, 1)).toBe("1 conta aguardando verificação");
  expect(read(pt, 2)).toBe("2 contas aguardando verificação");
});

test("the bug reports count reads 1 relato and 1 report", () => {
  const pt = createTestI18n("pt-BR", { "pt-BR": { translation: ptBR } });
  const english = createTestI18n("en", { en: { translation: en } });
  expect(pt.t("adminBugReports.noun", { count: 1 })).toBe("relato");
  expect(pt.t("adminBugReports.noun", { count: 2 })).toBe("relatos");
  expect(english.t("adminBugReports.noun", { count: 1 })).toBe("report");
  expect(english.t("adminBugReports.noun", { count: 2 })).toBe("reports");
});
