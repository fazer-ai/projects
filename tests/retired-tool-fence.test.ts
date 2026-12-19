import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#623 took the task tool the app replaced out of the repo, and its name
// came back twice in docs written afterwards (fazer-ai/projects#687). No file git sees (tracked, or
// new and not ignored, so it fails before the commit too) may name it again, in any case:
// code, tests, docs, locales and config alike. The applied migrations are the one exception: a
// migration that ran is never edited, since its checksum lives in the production database. This
// file names the tool to look for it, so it is exempt too.
const NAME = /vikunja/i;
// The frozen copy of the history before the baseline (fazer-ai/projects#1065) is those same files.
const EXEMPT_PREFIXES = [
  "prisma/migrations/",
  "tests/fixtures/pre-squash-migrations/",
];
const SELF = "tests/retired-tool-fence.test.ts";

const ROOT = new URL("../", import.meta.url).pathname;

function trackedFiles(): string[] {
  const out = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT },
  );
  if (out.exitCode !== 0) throw new Error(out.stderr.toString());
  return out.stdout.toString().split("\0").filter(Boolean);
}

function offending(file: string, text: string): string[] {
  return text
    .split("\n")
    .flatMap((line, index) =>
      NAME.test(line)
        ? [`${file}:${index + 1}: ${line.trim().slice(0, 160)}`]
        : [],
    );
}

describe("no file names the retired task tool", () => {
  test("the pattern ignores case", () => {
    expect(offending("x", "from VIKUNJA\nvikunja:12\nnothing")).toHaveLength(2);
  });

  // NOTE: fazer-ai/projects#1307. Reading each of the ~2,000 files from the test, one await at a
  // time, took this past bun's 5 s on a busy CI runner (513 ms alone on a Mac). `git grep` reads the
  // same files (the working tree's copy of what git tracks, and the new files it does not ignore) in
  // one native pass, skipping binaries as the loop did, so the fence still covers the whole tree.
  test("every file git sees, outside the applied migrations", () => {
    expect(trackedFiles().length).toBeGreaterThan(100);
    const grep = Bun.spawnSync(
      ["git", "grep", "-I", "-n", "-i", "--untracked", "-e", NAME.source],
      { cwd: ROOT },
    );
    // NOTE: 1 is git grep's "no match", which with this file in the tree never happens.
    expect(grep.exitCode).toBe(0);
    const lines = grep.stdout.toString().split("\n").filter(Boolean);
    // NOTE: this file names the tool, so a grep that read nothing would fail here, not pass vacuously.
    expect(lines.some((line) => line.startsWith(`${SELF}:`))).toBe(true);
    const found = lines
      .map((line) => {
        const [file = "", number = "", ...rest] = line.split(":");
        return { file, number, text: rest.join(":") };
      })
      .filter(
        ({ file }) =>
          file !== SELF &&
          !EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix)),
      )
      .map(
        ({ file, number, text }) =>
          `${file}:${number}: ${text.trim().slice(0, 160)}`,
      );
    expect(found).toEqual([]);
  });
});
