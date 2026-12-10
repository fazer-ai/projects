import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#151. The fixtures run in a `bun test` process of their own, in the order
// given, with the suite's preload, so what one leaves on a DOM prototype is what the next one sees.
const ROOT = new URL("../../", import.meta.url).pathname;
const FIXTURES = "./tests/fixtures/dom-guard";

async function runFixtures(...files: string[]) {
  const child = Bun.spawn(
    ["bun", "test", ...files.map((file) => `${FIXTURES}/${file}`)],
    {
      cwd: ROOT,
      env: { ...process.env, TEST_DATABASE_URL: "" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, output: stdout + stderr };
}

describe("guardDomPrototypes", () => {
  test("a DOM prototype left changed fails the file that left it, naming the property, and the next file gets the real one", async () => {
    const { code, output } = await runFixtures(
      "1-leaks.fixture.ts",
      "2-reads.fixture.ts",
    );
    expect(output).toContain(
      "tests/fixtures/dom-guard/1-leaks.fixture.ts left HTMLElement.prototype.clientWidth changed after its test",
    );
    expect(output).toContain("never delete a stand-in");
    // NOTE: the one failure is the file that leaked; the file after it passed.
    expect(output).toContain("(fail) a stand-in deleted instead of put back");
    expect(output).toContain(" 1 pass");
    expect(output).toContain(" 1 fail");
    expect(code).not.toBe(0);
  });

  test.each([
    ["replaces.fixture.ts", "HTMLElement.prototype.clientWidth"],
    ["adds.fixture.ts", "HTMLElement.prototype.getBoundingClientRect"],
  ])("%s fails naming %s", async (file, property) => {
    const { code, output } = await runFixtures(file);
    expect(output).toContain(
      `tests/fixtures/dom-guard/${file} left ${property} changed after its test`,
    );
    expect(code).not.toBe(0);
  });

  test("a stand-in whose original is defined back passes", async () => {
    const { code, output } = await runFixtures("restores.fixture.ts");
    expect(output).toContain(" 1 pass");
    expect(output).not.toContain("changed after its test");
    expect(code).toBe(0);
  });
});
