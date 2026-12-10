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

  test("every file git sees, outside the applied migrations", async () => {
    const files = trackedFiles().filter(
      (file) =>
        file !== SELF &&
        !EXEMPT_PREFIXES.some((prefix) => file.startsWith(prefix)),
    );
    expect(files.length).toBeGreaterThan(100);
    const found: string[] = [];
    let read = 0;
    for (const file of files) {
      const blob = Bun.file(`${ROOT}${file}`);
      if (!(await blob.exists())) continue;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      // NOTE: a binary file (an image, a font) holds no name a person reads.
      if (bytes.includes(0)) continue;
      read += 1;
      found.push(...offending(file, new TextDecoder().decode(bytes)));
    }
    // NOTE: a scan that skipped every file would pass vacuously.
    expect(read).toBeGreaterThan(100);
    expect(found).toEqual([]);
  });
});
