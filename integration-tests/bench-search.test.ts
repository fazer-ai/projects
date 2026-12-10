import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";

// NOTE: The benchmark is a separate process against the same `_test` database, which it empties
// before seeding and after measuring; every other file here truncates it per test anyway. A small
// run is enough to prove the two properties the issue asks of it: it prints the p95, and it fails
// with exit code 1 when the budget is below what it measured, so it cannot pass by measuring
// nothing.
const ROOT = new URL("../", import.meta.url).pathname;

async function bench(budgetMs: number) {
  const child = Bun.spawn(
    [
      process.execPath,
      "scripts/bench-search.ts",
      "--tasks=300",
      "--projects=10",
      "--searches=10",
      `--max-p95-ms=${budgetMs}`,
    ],
    { cwd: ROOT, env: process.env, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: `${out}${err}` };
}

describeIntegration("scripts/bench-search.ts", () => {
  test("prints the p95 and exits 0 within the budget, and exits 1 when the budget is 1 ms", async () => {
    const within = await bench(100_000);
    expect(`${within.code} ${within.output}`).toStartWith("0 ");
    expect(within.output).toMatch(/10 searches, p50 [\d.]+ ms, p95 [\d.]+ ms/);
    expect(within.output).toContain("PASS");

    const over = await bench(1);
    expect(over.code).toBe(1);
    expect(over.output).toContain("FAIL, p95");
  }, 60_000);
});
