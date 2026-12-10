#!/usr/bin/env bun
// NOTE: fazer-ai/projects#287. Runs tsc as `bun run build-check` always did, and checks once more
// without the incremental cache when tsc answers TS2589 with no file. That answer is what TypeScript
// 7 gives when it reads a cache written for another tree: a branch switched, a reset, a disposable
// worktree sharing node_modules (measured on 1f04cb17: tsc on an old commit, then on main, failed
// three times out of three with TS2589 and passed once the cache was gone). A clean check takes
// 3 to 12 s and a warm one under 1 s, so the cache stays; only a run that met the stale one pays.
// A TS2589 that names a file is a real one and is reported as it is.
//
// NOTE: Codex r1 to r3 on #414. Only the plain check (CI, `bun check`) is looked at: its
// project and its cache are the root tsconfig's. Given options (`--watch`, `--project`, `--help`),
// tsc runs as it is, its output live, as it did before this script.
//
//   bun scripts/build-check.ts [tsc options]

import { rm } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "..");
export const BUILD_INFO = "node_modules/.cache/tsc/tsbuildinfo";
// NOTE: BUILD_CHECK_TSC (a JSON array) stands in for tsc in tests/scripts/build-check.test.ts only.
const TSC: string[] = process.env.BUILD_CHECK_TSC
  ? JSON.parse(process.env.BUILD_CHECK_TSC)
  : ["bunx", "tsc", "--noEmit"];

type Out = { write: (text: string) => unknown };

async function run(command: string[]) {
  const child = Bun.spawn(command, {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: stdout + stderr };
}

// NOTE: Codex r2 on #414. A colored line (`pretty`) is read without the colors.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
export function staleCache(output: string): boolean {
  return /^error TS2589:/m.test(output.replace(ANSI, ""));
}

export async function buildCheck(
  command: string[] = TSC,
  buildInfo: string = path.join(ROOT, BUILD_INFO),
  out: Out = { write: (text) => Bun.write(Bun.stdout, text) },
): Promise<number> {
  let result = await run(command);
  if (result.code !== 0 && staleCache(result.output)) {
    await out.write(
      "build-check: tsc answered TS2589 with no file, the sign of a stale incremental cache (fazer-ai/projects#287); checking again without it\n",
    );
    await rm(buildInfo, { force: true });
    result = await run(command);
  }
  // NOTE: Codex r3 on #414. Awaited, so a long report reaches a pipe whole before the exit.
  await out.write(result.output);
  return result.code;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    const child = Bun.spawn([...TSC, ...args], {
      stdio: ["inherit", "inherit", "inherit"],
    });
    process.exitCode = await child.exited;
  } else {
    process.exitCode = await buildCheck();
  }
}
