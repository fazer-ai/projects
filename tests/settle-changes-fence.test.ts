import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#167. A feed test waits for its rows with `settleChanges`
// (integration-tests/helpers/changes.ts), which compares `created_at` with the feed's own cutoff, a
// millisecond `Date` from `visibilityCutoff`. A wait written by hand against the database clock in
// SQL (`created_at >= now() - ...`) is the predicate that flaked: it keeps microseconds the feed does
// not, and says "settled" while the feed still hides the row. This walks the integration tests for a
// `created_at` compared with a clock expression, and pins the helper to the feed's cutoff.
const CLOCK_COMPARISON =
  /created_at\s*(?:>=|<=|>|<)\s*(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|current_timestamp|localtimestamp)\b/i;

async function integrationSources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Glob("integration-tests/**/*.ts").scan(".")) {
    files.push({ path, text: await Bun.file(path).text() });
  }
  return files;
}

describe("settleChanges fence", () => {
  test("the walk actually reads the integration tests", async () => {
    const files = await integrationSources();
    expect(files.length).toBeGreaterThan(30);
    expect(files.some((f) => f.path.endsWith("helpers/changes.ts"))).toBe(true);
  });

  test("no integration file compares created_at with the database clock", async () => {
    const hits: string[] = [];
    for (const { path, text } of await integrationSources()) {
      text.split("\n").forEach((line, i) => {
        if (CLOCK_COMPARISON.test(line))
          hits.push(`${path}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });

  test("the helper waits on the feed's own cutoff", async () => {
    // NOTE: code only; the helper's own comments name the old predicate to explain it.
    const helper = (
      await Bun.file("integration-tests/helpers/changes.ts").text()
    )
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    expect(helper).toContain("visibilityCutoff");
    expect(helper).toMatch(/created_at >= \$\{cutoff\}/);
    // NOTE: SQL's now(), not the test process's Date.now().
    expect(helper).not.toMatch(/(?<![.\w])now\(\)/);
  });
});
