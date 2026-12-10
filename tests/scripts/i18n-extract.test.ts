import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyStagedCatalogs,
  type ExtractGroup,
  extractReport,
  runI18nExtract,
} from "../../scripts/i18n-extract";

// NOTE: mkdir/mkdtemp/rm still use node:fs/promises because Bun has no
// equivalents yet; file writes use Bun.write per the project guideline.
async function makeFixture(source: string) {
  const dir = await mkdtemp(join(tmpdir(), "i18n-extract-"));
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "locales"), { recursive: true });
  await Bun.write(join(dir, "src", "a.tsx"), source);
  const configPath = join(dir, "config.cjs");
  const srcGlob = JSON.stringify(join(dir, "src"));
  const outDir = JSON.stringify(join(dir, "locales"));
  await Bun.write(
    configPath,
    `module.exports = {
  locales: ["en"],
  output: ${outDir} + "/$LOCALE.json",
  input: [${srcGlob} + "/**/*.{ts,tsx}"],
  defaultNamespace: "translation",
  keySeparator: ".",
  namespaceSeparator: ":",
  createOldCatalogs: false,
  defaultValue: (_l, _n, _k, v) => v || "",
  lexers: { ts: ["JavascriptLexer"], tsx: ["JsxLexer"] },
  lineEnding: "lf",
};`,
  );
  return { dir, configPath };
}

describe("i18n-extract conflict detection", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    for (const dir of cleanup) {
      await rm(dir, { recursive: true, force: true });
    }
    cleanup.length = 0;
  });

  test("exits 1 when the same key is called with different default values", async () => {
    const { dir, configPath } = await makeFixture(`
import { useTranslation } from "react-i18next";
export function X() {
  const { t } = useTranslation();
  return [t("demo.dup", "First"), t("demo.dup", "Second")];
}
`);
    cleanup.push(dir);

    const result = await runI18nExtract([{ label: "fixture", configPath }], {
      silent: true,
    });

    expect(result.exitCode).toBe(1);
    expect(result.conflicts).toEqual([
      { label: "fixture", key: "translation:demo.dup" },
    ]);
  });

  test("exits 0 when all call sites agree on the default value", async () => {
    const { dir, configPath } = await makeFixture(`
import { useTranslation } from "react-i18next";
export function X() {
  const { t } = useTranslation();
  return [t("demo.same", "Same"), t("demo.same", "Same")];
}
`);
    cleanup.push(dir);

    const result = await runI18nExtract([{ label: "fixture", configPath }], {
      silent: true,
    });

    expect(result.exitCode).toBe(0);
    expect(result.conflicts).toEqual([]);
  });
});

// NOTE: the staging comparison is what BOTH modes decide on, and the reason it is one function is
// that they must answer the same question. `bun i18n:extract` asks "which catalogs do I rewrite"
// and `bun i18n:check` asks "which catalogs are stale"; two spellings of that comparison is how a
// check drifts into passing on a file the extract would rewrite.
describe("applyStagedCatalogs", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    for (const dir of cleanup) {
      await rm(dir, { recursive: true, force: true });
    }
    cleanup.length = 0;
  });

  async function stage(
    files: Array<{
      label: string;
      locale: string;
      staged?: string;
      real?: string;
    }>,
  ) {
    const root = await mkdtemp(join(tmpdir(), "i18n-apply-"));
    cleanup.push(root);
    const staging = join(root, "staging");
    const labels = new Set(files.map((f) => f.label));
    for (const label of labels) {
      await mkdir(join(staging, label), { recursive: true });
      await mkdir(join(root, label), { recursive: true });
    }
    for (const f of files) {
      if (f.staged !== undefined) {
        await Bun.write(join(staging, f.label, `${f.locale}.json`), f.staged);
      }
      if (f.real !== undefined) {
        await Bun.write(join(root, f.label, `${f.locale}.json`), f.real);
      }
    }
    const groups: ExtractGroup[] = [...labels].map((label) => ({
      label,
      configPath: `${label}.cjs`,
      realDir: join(root, label),
    }));
    return { root, staging, groups };
  }

  test("write mode replaces a stale catalog and counts it", async () => {
    const { root, staging, groups } = await stage([
      { label: "api", locale: "en", staged: '{"a":1}', real: '{"a":0}' },
    ]);

    const result = await applyStagedCatalogs(staging, groups, ["en"]);

    expect(result.changed).toBe(1);
    expect(result.diverged).toEqual([join(root, "api", "en.json")]);
    expect(await Bun.file(join(root, "api", "en.json")).text()).toBe('{"a":1}');
  });

  // The whole point of the check mode: it must not repair the thing it is checking. `bun check` ran
  // the extract and then the suite in one tree, so a stale catalog was rewritten on disk and the
  // tests asserted against the repaired file while the commit kept the stale one.
  test("check mode reports the stale catalog and leaves it on disk untouched", async () => {
    const { root, staging, groups } = await stage([
      { label: "api", locale: "en", staged: '{"a":1}', real: '{"a":0}' },
    ]);

    const result = await applyStagedCatalogs(staging, groups, ["en"], {
      check: true,
    });

    expect(result.changed).toBe(0);
    expect(result.diverged).toEqual([join(root, "api", "en.json")]);
    expect(await Bun.file(join(root, "api", "en.json")).text()).toBe('{"a":0}');
  });

  test("both modes name the same files as diverged", async () => {
    const files = [
      { label: "api", locale: "en", staged: '{"a":1}', real: '{"a":0}' },
      { label: "client", locale: "en", staged: '{"b":1}', real: '{"b":1}' },
    ];
    const written = await stage(files);
    const checked = await stage(files);

    const writeMode = await applyStagedCatalogs(
      written.staging,
      written.groups,
      ["en"],
    );
    const checkMode = await applyStagedCatalogs(
      checked.staging,
      checked.groups,
      ["en"],
      { check: true },
    );

    expect(writeMode.diverged.map((p) => p.slice(written.root.length))).toEqual(
      checkMode.diverged.map((p) => p.slice(checked.root.length)),
    );
  });

  // NOTE: fazer-ai/projects#278. A key deleted from en.json while its t() call stays came back
  // with the call site's English and `bun check` went green; only pt-BR, which came back empty, was
  // ever caught. A key the extract would add to ONE catalog while another already has it is a
  // deleted key, named with its file, and nothing is written so the run keeps failing.
  test("a key deleted from one catalog is named, and nothing is written", async () => {
    const enReal = '{"a":{"b":"B"}}';
    const { root, staging, groups } = await stage([
      {
        label: "client",
        locale: "en",
        staged: '{"a":{"b":"B","c":"C"}}',
        real: enReal,
      },
      {
        label: "client",
        locale: "pt-BR",
        staged: '{"a":{"b":"Bê","c":"Cê"}}',
        real: '{"a":{"b":"Bê","c":"Cê"}}',
      },
    ]);
    for (const check of [false, true]) {
      const result = await applyStagedCatalogs(
        staging,
        groups,
        ["en", "pt-BR"],
        { check },
      );
      expect(result.lost).toEqual([
        { path: join(root, "client", "en.json"), key: "a.c" },
      ]);
      expect(result.changed).toBe(0);
      expect(await Bun.file(join(root, "client", "en.json")).text()).toBe(
        enReal,
      );
    }
  });

  test("a key from a new t() call comes into every catalog and is not lost", async () => {
    const { root, staging, groups } = await stage([
      {
        label: "client",
        locale: "en",
        staged: '{"a":"A","n":"New"}',
        real: '{"a":"A"}',
      },
      {
        label: "client",
        locale: "pt-BR",
        staged: '{"a":"Á","n":""}',
        real: '{"a":"Á"}',
      },
    ]);
    const checked = await applyStagedCatalogs(
      staging,
      groups,
      ["en", "pt-BR"],
      { check: true },
    );
    expect(checked.lost).toEqual([]);
    expect(checked.added).toEqual([
      { path: join(root, "client", "en.json"), key: "n" },
      { path: join(root, "client", "pt-BR.json"), key: "n" },
    ]);
    const written = await applyStagedCatalogs(staging, groups, ["en", "pt-BR"]);
    expect(written.changed).toBe(2);
    expect(await Bun.file(join(root, "client", "en.json")).text()).toBe(
      '{"a":"A","n":"New"}',
    );
  });

  test("the check names the keys of a stale catalog, not only its file", async () => {
    const { root, staging, groups } = await stage([
      {
        label: "api",
        locale: "en",
        staged: '{"keep":"K","gone":"G"}',
        real: '{"keep":"K","old":"O"}',
      },
    ]);
    const result = await applyStagedCatalogs(staging, groups, ["en"], {
      check: true,
    });
    const path = join(root, "api", "en.json");
    expect(result.added).toEqual([{ path, key: "gone" }]);
    expect(result.removed).toEqual([{ path, key: "old" }]);
  });

  test("a catalog the parser did not stage is left alone in both modes", async () => {
    const { root, staging, groups } = await stage([
      { label: "api", locale: "en", staged: '{"a":1}', real: '{"a":1}' },
      { label: "api", locale: "pt-BR", real: '{"a":9}' },
    ]);

    for (const check of [false, true]) {
      const result = await applyStagedCatalogs(
        staging,
        groups,
        ["en", "pt-BR"],
        {
          check,
        },
      );
      expect(result.diverged).toEqual([]);
      expect(await Bun.file(join(root, "api", "pt-BR.json")).text()).toBe(
        '{"a":9}',
      );
    }
  });
});

describe("what the extract says and how it exits", () => {
  const none = { changed: 0, diverged: [], lost: [], added: [], removed: [] };
  const path = "src/client/locales/en.json";

  test("a lost key fails both modes, naming the key and the catalog", () => {
    for (const check of [false, true]) {
      const report = extractReport(
        {
          ...none,
          exitCode: 0,
          diverged: [path],
          lost: [{ path, key: "task.activity.reviewApproved" }],
          added: [{ path, key: "task.activity.reviewApproved" }],
        },
        check,
      );
      expect(report.exitCode).toBe(1);
      expect(report.stderr).toContain(
        `  - task.activity.reviewApproved missing from ${path}`,
      );
    }
  });

  test("a stale catalog fails the check naming its keys, and passes the write mode", () => {
    const outcome = {
      ...none,
      exitCode: 0,
      changed: 1,
      diverged: [path],
      added: [{ path, key: "inbox.new" }],
      removed: [{ path, key: "inbox.old" }],
    };
    const checked = extractReport(outcome, true);
    expect(checked.exitCode).toBe(1);
    expect(checked.stderr).toContain(`  - inbox.new (${path})`);
    expect(checked.stderr).toContain(`  - inbox.old (${path})`);
    const written = extractReport(outcome, false);
    expect(written.exitCode).toBe(0);
    expect(written.stdout).toEqual(["i18n-extract: 1 locale file(s) updated"]);
  });

  // NOTE: fazer-ai/projects#670. The parser writes a new key empty into pt-BR and the API catalog
  // stays "up to date" with it, so a spec text nobody translated is refused by both modes, by name.
  test("a spec text with no pt-BR translation fails both modes, naming its key", () => {
    for (const check of [false, true]) {
      const report = extractReport(
        {
          ...none,
          exitCode: 0,
          untranslated: ["openapi.tasks.createATask.summary"],
        },
        check,
      );
      expect(report.exitCode).toBe(1);
      expect(report.stderr).toContain("  - openapi.tasks.createATask.summary");
    }
  });

  test("an up-to-date tree passes the check with the parser's code", () => {
    expect(extractReport({ ...none, exitCode: 0 }, true).exitCode).toBe(0);
    expect(extractReport({ ...none, exitCode: 1 }, true).exitCode).toBe(1);
  });
});

// NOTE: a fence over a DELIBERATE split, in both directions, because each half is what somebody
// would "fix" into the other. Locally the repair is the point: `bun check` rewrites a stale catalog
// and the developer commits the result. In CI it is a lie, because that job runs the i18n step and
// then the suite in ONE tree, so the repair lands before the tests that would have caught the stale
// COMMITTED file -- and the commit is what ships. Measured on d9d35e1: with the English
// `automations.levels.pro-lv3-lv4.description` removed from the commit,
// tests/api/features/automations/catalog.test.ts fails before the extract and passes after it.
describe("the i18n step is writing locally and reporting in CI", () => {
  test("bun check keeps the repairing spelling", async () => {
    const pkg = (await Bun.file("package.json").json()) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.check).toContain("i18n:extract");
    expect(pkg.scripts.check).not.toContain("i18n:check");
  });

  test("both spellings exist and only one of them writes", async () => {
    const pkg = (await Bun.file("package.json").json()) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["i18n:check"]).toContain("--check");
    expect(pkg.scripts["i18n:extract"]).not.toContain("--check");
  });

  // The CI job cannot repair the tree it tests, and this is the assertion that says so. It sweeps
  // EVERY workflow rather than naming one file, because the file this step lives in is not stable:
  // consolidating the jobs renames it, and a fence pinned to the old name goes quiet exactly when
  // the consolidation puts the extract in the same checkout as the suite. A `git diff` guard beside
  // a writing step answers the same question a second way, which is how the two drift; the check
  // writes nothing, so there is nothing left for a diff to compare.
  test("no workflow repairs the tree it tests", async () => {
    // NOTE: both flavors of the CI (docs/editions.md, section 7.1), whichever this tree carries. The
    // mirror is not a check: it regenerates the catalogs of the derived tree it publishes, never of
    // the tree it tests.
    const files = [
      ...new Bun.Glob("{.forgejo,.github}/workflows/*.yml").scanSync({
        dot: true,
      }),
    ].filter((f) => !f.endsWith("/derive-and-mirror.yml"));
    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    let checkers = 0;
    for (const file of files) {
      const steps = (await Bun.file(file).text())
        .split("\n")
        .filter((line) => !line.trim().startsWith("#"))
        .join("\n");
      if (steps.includes("i18n:extract")) offenders.push(file);
      if (steps.includes("i18n:check")) checkers++;
    }

    expect(offenders).toEqual([]);
    expect(checkers).toBeGreaterThan(0);
  });
});
