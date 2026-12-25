#!/usr/bin/env bun
// NOTE: the tests of the pre-commit hook (fazer-ai/projects#280): the ones the staged change reaches
// and the fences and sweeps. A change that reaches every file of a root (a migration, package.json,
// a preload) does not run that root whole here: the whole suite is CI's, and the hook runs only the
// staged tests, the ones one edge away from a staged path, the fences and the unresolved (#750). The
// choice is made from the index, never the working tree, so what is left unstaged selects nothing;
// the run is on the working tree, like every other check of the hook. `bun check` runs everything by
// hand. Rules in docs/testing.md, selection in scripts/lib/test-selection.ts.
//
//   bun scripts/test-staged.ts           select and run
//   bun scripts/test-staged.ts --list    print the selection and run nothing
//   bun scripts/test-staged.ts --without-database
//                                        leave out the roots that need the test database
//                                        (integration, layout): the end-of-turn agent check
//   PRECOMMIT_LAYOUT=1                   run layout-tests/ too, left out by default

import { resolve } from "node:path";
import {
  DATABASE_ROOTS,
  isTestFile,
  type Reason,
  type RootSelection,
  type StagedChange,
  selectTests,
  type UnresolvedImport,
} from "./lib/test-selection";

const READ = /\.(tsx?|jsx?|mjs|cjs)$|^bunfig\.toml$/;

async function git(
  args: string[],
  input?: string,
  indexFile?: string,
): Promise<Buffer> {
  const proc = Bun.spawn(["git", ...args], {
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
    env:
      indexFile === undefined
        ? process.env
        : { ...process.env, GIT_INDEX_FILE: indexFile },
  });
  const [out, error, code] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `\`git ${args.join(" ")}\` exited with ${code}: ${error.trim()}`,
    );
  return Buffer.from(out);
}

// NOTE: the index being committed, for a test that reads it (the import fence). The runner strips
// GIT_INDEX_FILE from the tests and hands its absolute path on under this name, so `git commit -a`,
// whose index is a temporary one with the unstaged edits in it, is judged on what it commits.
export const COMMIT_INDEX = "TEST_STAGED_INDEX_FILE";

// NOTE: every path of the index with the staged content of the files the selection parses, read in
// one `git cat-file --batch`; from `indexFile` when given, otherwise the one git finds.
export async function readIndex(
  indexFile?: string,
): Promise<Map<string, string | undefined>> {
  const files = new Map<string, string | undefined>();
  const wanted: { path: string; sha: string }[] = [];
  for (const entry of (
    await git(["ls-files", "-s", "-z"], undefined, indexFile)
  )
    .toString("utf8")
    .split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const [mode, sha] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    files.set(path, undefined);
    if (mode !== "160000" && sha && READ.test(path)) wanted.push({ path, sha });
  }
  const batch = await git(
    ["cat-file", "--batch"],
    wanted.map((w) => `${w.sha}\n`).join(""),
  );
  let at = 0;
  for (const { path, sha } of wanted) {
    const eol = batch.indexOf(10, at);
    const header = batch.subarray(at, eol).toString("utf8").split(" ");
    if (header[0] !== sha || header[1] !== "blob")
      throw new Error(
        `git cat-file answered "${header.join(" ")}" for ${path}`,
      );
    const size = Number(header[2]);
    files.set(path, batch.subarray(eol + 1, eol + 1 + size).toString("utf8"));
    at = eol + 1 + size + 1;
  }
  return files;
}

export async function readStaged(): Promise<StagedChange[]> {
  const fields = (
    await git(["diff", "--cached", "--name-status", "--no-renames", "-z"])
  )
    .toString("utf8")
    .split("\0");
  const staged: StagedChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2)
    staged.push({ path: fields[i + 1] as string, deleted: fields[i] === "D" });
  return staged;
}

const WHY: Record<Reason, string> = {
  staged: "staged",
  imports: "import a staged file",
  reads: "read a staged file",
  fence: "fences and sweeps",
  unresolved: "reach an import the selector cannot resolve",
};

// NOTE: the test files a root runs, with the reason for each. A root the change reaches whole is
// CI's (#750, from fazer-ai/bunfire#582): on a loaded machine its hundreds of files timed UI tests out at random and blocked
// commits whose diff touched none of them. There it runs only what is cheap and direct: the staged
// tests, the ones with an edge straight into a staged path, the fences and sweeps, and the ones past
// an unresolved import. The command and `--list` both read this, so what is listed is what runs
// (Codex r2 on #301).
const ALWAYS: ReadonlySet<Reason> = new Set(["staged", "fence", "unresolved"]);

export function filesToRun({
  whole,
  files: picked,
  direct,
}: RootSelection): [string, Reason][] {
  const kept = whole
    ? [...picked].filter(
        ([path, reason]) => ALWAYS.has(reason) || direct.has(path),
      )
    : [...picked];
  return kept.sort(([a], [b]) => (a < b ? -1 : 1));
}

// NOTE: every test file of the root in the index, for the line that says what the hook left to CI.
function testFilesOf(
  { root }: RootSelection,
  files: ReadonlyMap<string, unknown>,
): number {
  let count = 0;
  for (const path of files.keys())
    if (path.startsWith(`${root.dir}/`) && isTestFile(path)) count++;
  return count;
}

function reasons(run: [string, Reason][]): string {
  const counts = new Map<Reason, number>();
  for (const [, reason] of run)
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return (["staged", "imports", "reads", "fence", "unresolved"] as const)
    .filter((reason) => counts.has(reason))
    .map((reason) => `${counts.get(reason)} ${WHY[reason]}`)
    .join(", ");
}

export function describe(
  selection: RootSelection[],
  files: ReadonlyMap<string, unknown>,
) {
  const lines: string[] = [];
  let total = 0;
  for (const run of selection) {
    const picked = filesToRun(run);
    total += picked.length;
    if (run.whole) {
      const all = testFilesOf(run, files);
      if (all === 0) continue;
      const here =
        picked.length === 0
          ? "none run here"
          : `${picked.length} run here (${reasons(picked)})`;
      lines.push(
        `${run.root.dir}/: ${run.whole} reaches all ${all} test files; the whole root is left to CI, ${here}`,
      );
      continue;
    }
    if (picked.length === 0) continue;
    lines.push(
      `${run.root.dir}/: ${picked.length} test files (${reasons(picked)})`,
    );
  }
  return { total, lines };
}

// NOTE: fazer-ai/projects#1371. A `bun test` process keeps part of what each file loaded, so a selection of
// about 180 files of tests/ passed the memory guard's limit on a Mac with no failing test. The unit root runs
// in processes of at most this many files, each under the guard's own limit. Measurements in docs/testing.md.
export const BATCH_FILES = 50;

// NOTE: dealt one by one, not cut in slices: the heavy screens sit together in the sorted list
// (tests/client/components), and a slice of only those is the peak the batches are there to lower.
function batchesOf(paths: string[]): string[][] {
  const count = Math.ceil(paths.length / BATCH_FILES);
  return Array.from({ length: count }, (_, batch) =>
    paths.filter((_, index) => index % count === batch),
  );
}

// NOTE: one command per process. No files, no command: a `bun test` with no path would discover the whole
// unit root.
// NOTE: every root with 30 s a test, unit too, which `bun run test` leaves at Bun's 5 s: a hook runs on a
// machine with other work, where the tests that start processes of their own passed 5 s with nothing
// wrong and blocked the commit. CI keeps the 5 s.
export function commandsFor(run: RootSelection): string[][] {
  const { root } = run;
  const paths = filesToRun(run).map(([path]) => `./${path}`);
  if (paths.length === 0) return [];
  const batches = root.name === "unit" ? batchesOf(paths) : [paths];
  return batches.map((batch) => [
    "bun",
    "scripts/test-memory-guard.ts",
    "bun",
    "test",
    "--timeout",
    "30000",
    ...batch,
  ]);
}

// NOTE: husky puts node_modules/.bin first on the PATH, and the `bun` there is the package's binary,
// so a `bun test` started from the hook skips whatever `bun` the machine puts in front of the real
// one (a shared machine's queue that caps concurrent runs) and runs outside it. The tests take the
// PATH without the project's bin directories only when the `bun` found there is the version this
// process runs on, the pinned one: an older system bun would run the commit's tests on a runtime
// `bun run test` does not use. Otherwise they keep the pinned bun, outside the queue.
export function withoutLocalBin(path: string): string {
  return path
    .split(":")
    .filter((entry) => !/(^|\/)node_modules\/\.bin\/?$/.test(entry))
    .join(":");
}

export function testPath(
  path: string,
  ownVersion: string,
  which: (bin: string, path: string) => string | null,
  versionOf: (bin: string) => string | null,
): string {
  const outside = withoutLocalBin(path);
  if (outside === path) return path;
  const machine = which("bun", outside);
  return machine !== null && versionOf(machine) === ownVersion ? outside : path;
}

function versionOf(bin: string): string | null {
  const probe = Bun.spawnSync([bin, "--version"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return probe.exitCode === 0 ? probe.stdout.toString().trim() : null;
}

// NOTE: git hands a hook GIT_DIR and GIT_INDEX_FILE, which the selection needs and the tests must
// never see: a test that runs git in a scratch repository would act on this one instead. One that
// did wrote its user.email into the shared repository config and committed on the branch being
// committed to (fazer-ai/projects#280). The index's absolute path goes on as COMMIT_INDEX, for the
// fence that reads it. Otherwise the same environment as `bun run test`: the unit-side processes
// blank TEST_DATABASE_URL so the dead-URL fence holds, and the integration and layout ones keep the
// .env's.
export function envFor(
  { root }: RootSelection,
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !name.startsWith("GIT_") && name !== COMMIT_INDEX,
    ),
  );
  if (env.GIT_INDEX_FILE)
    clean[COMMIT_INDEX] = resolve(process.cwd(), env.GIT_INDEX_FILE);
  return DATABASE_ROOTS.has(root.name)
    ? clean
    : { ...clean, TEST_DATABASE_URL: "" };
}

// NOTE: the roots a run covers. Without the database, the integration and layout roots are named and
// skipped: the pre-commit hook and CI still run the integration one (the layout one, see below), and the
// end-of-turn check must not pay for them.
// NOTE: the layout root is left out unless `layout` is set (PRECOMMIT_LAYOUT=1), as in the template
// (fullstack#653): its Chromium sweep was most of a commit on a machine with the browsers, and on one
// without them it skipped anyway. It runs every night on main (layout-nightly.yml), and `bun check`
// still runs it.
export function roots(
  selection: RootSelection[],
  withoutDatabase: boolean,
  layout = false,
): { run: RootSelection[]; skipped: RootSelection[] } {
  const leftOut = (name: RootSelection["root"]["name"]) =>
    (withoutDatabase && DATABASE_ROOTS.has(name)) ||
    (name === "layout" && !layout);
  return {
    run: selection.filter(({ root }) => !leftOut(root.name)),
    skipped: selection.filter(({ root }) => leftOut(root.name)),
  };
}

async function main() {
  const list = process.argv.includes("--list");
  const withoutDatabase = process.argv.includes("--without-database");
  let files: Map<string, string | undefined>;
  let selection: RootSelection[];
  let unresolved: UnresolvedImport[];
  let staged: StagedChange[];
  try {
    [files, staged] = await Promise.all([readIndex(), readStaged()]);
    ({ roots: selection, unresolved } = selectTests({ files, staged }));
  } catch (error) {
    console.error(
      `[test-staged] selection failed: ${(error as Error).message}`,
    );
    process.exit(1);
  }
  if (staged.length === 0) {
    console.log("[test-staged] nothing staged");
    return;
  }
  const layout = process.env.PRECOMMIT_LAYOUT === "1";
  const { run: runnable, skipped } = roots(selection, withoutDatabase, layout);
  for (const left of skipped)
    if (filesToRun(left).length > 0)
      console.log(
        left.root.name !== "layout"
          ? `[test-staged] ${left.root.dir}/ left out (--without-database): the pre-commit hook and CI run it`
          : `[test-staged] ${left.root.dir}/ left out: the nightly run on main and \`bun check\` run it, PRECOMMIT_LAYOUT=1 runs it here`,
      );
  selection = runnable;
  const { total, lines } = describe(selection, files);
  console.log(
    `[test-staged] ${staged.length} staged files, ${total} test files to run`,
  );
  for (const line of lines) console.log(`[test-staged]   ${line}`);
  for (const { file, specifier } of unresolved)
    console.log(
      `[test-staged] unresolved import ${specifier} in ${file}: every test that reaches it runs`,
    );
  if (list) {
    for (const run of selection)
      for (const [path, reason] of filesToRun(run))
        console.log(`${reason}\t${path}`);
    return;
  }
  const path = testPath(
    process.env.PATH ?? "",
    Bun.version,
    (bin, from) => Bun.which(bin, { PATH: from }),
    versionOf,
  );
  for (const run of selection) {
    const env = { ...envFor(run, process.env), PATH: path };
    const commands = commandsFor(run);
    for (const [index, [bin = "bun", ...rest]] of commands.entries()) {
      const command = [Bun.which(bin, { PATH: path }) ?? bin, ...rest];
      const batch =
        commands.length > 1
          ? ` (batch ${index + 1} of ${commands.length})`
          : "";
      console.log(`[test-staged] ${run.root.dir}/${batch}`);
      const proc = Bun.spawn(command, {
        stdout: "inherit",
        stderr: "inherit",
        env,
      });
      const code = await proc.exited;
      if (code !== 0) {
        console.error(
          `[test-staged] ${run.root.dir}/${batch} failed (exit ${code})`,
        );
        process.exit(code || 1);
      }
    }
  }
}

if (import.meta.main) await main();
