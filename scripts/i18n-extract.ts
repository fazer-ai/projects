#!/usr/bin/env bun
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Catalog as DocCatalog,
  untranslatedCatalogKeys,
} from "./lib/openapi-i18n";

const CONFLICT_PATTERN = /Found same keys with different values: ([\w.:-]+)/g;
const BINARY = "./node_modules/.bin/i18next";

// The locale catalogs the parser maintains, per config. Kept in sync with the `output`/`locales`
// of i18next-parser{,.api}.config.cjs. The staging dance below writes through these.
const EXTRACT_GROUPS = [
  {
    label: "client",
    configPath: "i18next-parser.config.cjs",
    realDir: "src/client/locales",
  },
  {
    label: "api",
    configPath: "i18next-parser.api.config.cjs",
    realDir: "src/api/locales",
  },
] as const;
const EXTRACT_LOCALES = ["en", "pt-BR"] as const;

async function readIfExists(path: string): Promise<string | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : null;
}

export type I18nExtractConfig = { label: string; configPath: string };

export type I18nExtractResult = {
  exitCode: number;
  conflicts: Array<{ label: string; key: string }>;
};

export async function runI18nExtract(
  configs: I18nExtractConfig[],
  opts: { silent?: boolean } = {},
): Promise<I18nExtractResult> {
  const conflicts: I18nExtractResult["conflicts"] = [];
  let subprocessFailed = false;

  for (const { label, configPath } of configs) {
    const proc = Bun.spawn([BINARY, "--config", configPath], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, FORCE_COLOR: opts.silent ? "0" : "1" },
    });

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    await proc.exited;

    if (!opts.silent) {
      process.stdout.write(stdout);
      process.stderr.write(stderr);
    }
    if (proc.exitCode !== 0) subprocessFailed = true;

    const seen = new Set<string>();
    for (const match of (stdout + stderr).matchAll(CONFLICT_PATTERN)) {
      const key = match[1];
      if (!key || seen.has(key)) continue;
      seen.add(key);
      conflicts.push({ label, key });
    }
  }

  if (conflicts.length > 0 && !opts.silent) {
    console.error(
      "\n\x1b[31mError:\x1b[0m i18n keys have conflicting default values:",
    );
    for (const { label, key } of conflicts) {
      console.error(`  - [${label}] ${key}`);
    }
    console.error(
      "\nEach key must use the same default value at every call site. Align the defaults, or use distinct keys.",
    );
  }

  return {
    exitCode: conflicts.length > 0 || subprocessFailed ? 1 : 0,
    conflicts,
  };
}

export type ExtractGroup = {
  label: string;
  configPath: string;
  realDir: string;
};

// NOTE: every leaf of a catalog as a dotted key, the spelling `t()` calls use.
export function catalogKeys(json: string): Set<string> {
  const keys = new Set<string>();
  const walk = (node: unknown, prefix: string) => {
    if (node && typeof node === "object" && !Array.isArray(node)) {
      for (const [key, value] of Object.entries(node)) {
        walk(value, prefix ? `${prefix}.${key}` : key);
      }
    } else if (prefix) {
      keys.add(prefix);
    }
  };
  walk(JSON.parse(json), "");
  return keys;
}

export type CatalogKeyChange = { path: string; key: string };

// NOTE: ONE function for both modes, because they decide the same thing. `--check` asks which
// catalogs are stale and the write path asks which it must rewrite, and that is the same
// comparison; written twice, a check drifts into passing on a file the extract would rewrite. A
// staged catalog that does not exist is skipped in both modes: the parser did not produce it (a
// locale the config does not list), so nothing is known about the real file and deleting it on that
// basis would throw away a catalog on a config typo.
//
// `lost` is what the extract must not paper over (fazer-ai/projects#278): a key it would ADD to one
// catalog while another catalog of the same group already has it. A new `t()` call is absent from
// every catalog, so it comes in everywhere at once and is never lost; a key absent from just one is
// a key somebody deleted from that file, and putting the call site's English back in silently is
// how a deleted `en.json` key passed `bun check`. With any key lost, the write mode writes nothing,
// so the run keeps failing, naming the key and the file, until the key is put back or its `t()`
// call is gone. `added` and `removed` name the keys of every diverged catalog, for the report.
export async function applyStagedCatalogs(
  staging: string,
  groups: readonly ExtractGroup[],
  locales: readonly string[],
  opts: { check?: boolean } = {},
): Promise<{
  changed: number;
  diverged: string[];
  lost: CatalogKeyChange[];
  added: CatalogKeyChange[];
  removed: CatalogKeyChange[];
}> {
  const diverged: string[] = [];
  const lost: CatalogKeyChange[] = [];
  const added: CatalogKeyChange[] = [];
  const removed: CatalogKeyChange[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  for (const g of groups) {
    const catalogs: Array<{
      path: string;
      staged: string;
      real: string | null;
    }> = [];
    for (const loc of locales) {
      const stagedText = await readIfExists(
        join(staging, g.label, `${loc}.json`),
      );
      if (stagedText === null) continue;
      const path = join(g.realDir, `${loc}.json`);
      catalogs.push({
        path,
        staged: stagedText,
        real: await readIfExists(path),
      });
    }
    const realKeys = catalogs.map((c) =>
      c.real === null ? null : catalogKeys(c.real),
    );
    catalogs.forEach((catalog, index) => {
      if (catalog.staged === catalog.real) return;
      diverged.push(catalog.path);
      writes.push({ path: catalog.path, content: catalog.staged });
      const before = realKeys[index];
      if (!before) return;
      const after = catalogKeys(catalog.staged);
      for (const key of after) {
        if (before.has(key)) continue;
        added.push({ path: catalog.path, key });
        const elsewhere = realKeys.some(
          (other, at) => at !== index && other?.has(key),
        );
        if (elsewhere) lost.push({ path: catalog.path, key });
      }
      for (const key of before) {
        if (!after.has(key)) removed.push({ path: catalog.path, key });
      }
    });
  }
  let changed = 0;
  if (!opts.check && lost.length === 0) {
    for (const { path, content } of writes) {
      await Bun.write(path, content);
      changed++;
    }
  }
  return { changed, diverged, lost, added, removed };
}

// Runs the parser against a STAGING dir, then copies each catalog back to its real path ONLY when
// the content changed. i18next-parser rewrites every output file on each run (bumping its mtime)
// even when nothing changed; since the dev server (`bun --hot`) imports src/api/locales/*.json, a
// no-op extract during `bun check`/pre-commit would needlessly hot-reload it. Writing the real file
// only on a genuine change keeps the watcher quiet on no-ops AND still reloads when translations
// actually change. The parser merges against the EXISTING catalog (`defaultValue` reads the prior
// value), so the staging dir is seeded with the current real files before the run.
// NOTE: fazer-ai/projects#670. The texts of the OpenAPI spec (`docText`, keys under `openapi`) are
// published in pt-BR too, so one without its translation is refused here as well as by
// `bun openapi:check`. Read from the catalogs as the parser just produced them, so both modes judge
// the same thing, and refused in both: unlike a stale catalog, no rerun can repair a translation
// nobody wrote.
async function untranslatedSpecTexts(staging: string): Promise<string[]> {
  const en = await readIfExists(join(staging, "api", "en.json"));
  const ptBR = await readIfExists(join(staging, "api", "pt-BR.json"));
  if (en === null || ptBR === null) return [];
  return untranslatedCatalogKeys(
    JSON.parse(en) as DocCatalog,
    JSON.parse(ptBR) as DocCatalog,
  );
}

async function runI18nExtractCli(
  opts: { check?: boolean } = {},
): Promise<
  { exitCode: number; untranslated: string[] } & Awaited<
    ReturnType<typeof applyStagedCatalogs>
  >
> {
  const staging = await mkdtemp(join(tmpdir(), "i18n-extract-"));
  try {
    for (const g of EXTRACT_GROUPS) {
      await mkdir(join(staging, g.label), { recursive: true });
      for (const loc of EXTRACT_LOCALES) {
        const current = await readIfExists(join(g.realDir, `${loc}.json`));
        if (current !== null) {
          await Bun.write(join(staging, g.label, `${loc}.json`), current);
        }
      }
    }
    process.env.I18N_STAGING_DIR = staging;
    const result = await runI18nExtract(
      EXTRACT_GROUPS.map((g) => ({ label: g.label, configPath: g.configPath })),
    );
    const untranslated = await untranslatedSpecTexts(staging);
    const applied = await applyStagedCatalogs(
      staging,
      EXTRACT_GROUPS,
      EXTRACT_LOCALES,
      opts,
    );
    return { exitCode: result.exitCode, untranslated, ...applied };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// NOTE: two modes because local and CI want opposite things, and the difference is whether repairing
// is useful. LOCALLY it is the point: `bun check` rewrites a stale catalog and the developer commits
// the result, which is why the default stays the writing one. In CI it is a lie, because that job
// runs this and then the test suite in ONE tree: a stale COMMITTED catalog gets repaired on disk and
// the suite then asserts against the repaired file, so the run goes green over a state the commit
// does not have -- and the commit is what the Docker image ships. `--check` is the spelling for a
// place that must judge the tree rather than fix it. The repair is one command away either way, and
// the message names it.
export type ExtractOutcome = {
  exitCode: number;
  changed: number;
  untranslated?: readonly string[];
} & Awaited<ReturnType<typeof applyStagedCatalogs>>;

// NOTE: what the CLI says and how it exits, pure so a test can hold it: a lost key fails BOTH
// modes, naming the key and the file (fazer-ai/projects#278); a stale catalog fails the check,
// naming its keys; the write mode otherwise exits with the parser's code.
export function extractReport(
  outcome: ExtractOutcome,
  check: boolean,
): { exitCode: number; stdout: string[]; stderr: string[] } {
  const { exitCode, changed, diverged, lost, added, removed } = outcome;
  const untranslated = outcome.untranslated ?? [];
  const stderr: string[] = [];
  const keys = (title: string, changes: readonly CatalogKeyChange[]) => {
    if (changes.length === 0) return;
    stderr.push(title);
    for (const { path, key } of changes) stderr.push(`  - ${key} (${path})`);
  };
  if (lost.length > 0) {
    stderr.push(
      `\n\x1b[31mError:\x1b[0m ${lost.length} key(s) still used by a t() call are missing from one catalog but not the others:`,
    );
    for (const { path, key } of lost) {
      stderr.push(`  - ${key} missing from ${path}`);
    }
    stderr.push(
      "\nPut the key back in that catalog, or remove its t() call. Nothing was written.",
    );
    return { exitCode: 1, stdout: [], stderr };
  }
  if (untranslated.length > 0) {
    stderr.push(
      `\n\x1b[31mError:\x1b[0m ${untranslated.length} text(s) of the OpenAPI spec have no pt-BR translation (the value in src/api/locales/pt-BR.json is empty or the English one):`,
    );
    for (const key of untranslated) stderr.push(`  - ${key}`);
    stderr.push(
      "\nTranslate them in src/api/locales/pt-BR.json, then run `bun openapi:generate`.",
    );
  }
  const untranslatedCode = untranslated.length > 0 ? 1 : 0;
  if (check) {
    if (diverged.length === 0) {
      return {
        exitCode: exitCode || untranslatedCode,
        stdout: ["i18n-check: locale files are up to date"],
        stderr,
      };
    }
    stderr.push(
      `\n\x1b[31mError:\x1b[0m ${diverged.length} locale file(s) are out of date:`,
    );
    for (const path of diverged) stderr.push(`  - ${path}`);
    keys("\nKeys the extract would add:", added);
    keys("\nKeys the extract would remove:", removed);
    stderr.push(
      "\nRun `bun i18n:extract` and commit the changes. Nothing was written.",
    );
    return { exitCode: 1, stdout: [], stderr };
  }
  return {
    exitCode: exitCode || untranslatedCode,
    stdout: [
      changed > 0
        ? `i18n-extract: ${changed} locale file(s) updated`
        : "i18n-extract: no changes (real catalogs untouched)",
    ],
    stderr,
  };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const report = extractReport(await runI18nExtractCli({ check }), check);
  for (const line of report.stdout) console.log(line);
  for (const line of report.stderr) console.error(line);
  process.exit(report.exitCode);
}
