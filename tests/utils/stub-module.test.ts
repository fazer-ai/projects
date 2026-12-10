import { describe, expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#120. The fixtures run in a `bun test` process of their own, in the
// order given, so a stub that leaked out of one file would be seen by the next; Bun runs the files
// in the order they are named, and 2-reads checks that 1-stubs ran first.
const ROOT = new URL("../../", import.meta.url).pathname;
const FIXTURES = "./tests/fixtures/stub-module";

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

describe("stubModule", () => {
  test("a stub of one of our modules and of a package ends with its file", async () => {
    const { code, output } = await runFixtures(
      "1-stubs.fixture.ts",
      "2-reads.fixture.ts",
    );
    expect(output).toContain(" 2 pass");
    expect(code).toBe(0);
  });

  test("a direct mock.module fails the file that makes it, naming the way out", async () => {
    const { code, output } = await runFixtures("raw.fixture.ts");
    expect(output).toContain(
      'mock.module("react-i18next") leaks into every test file that runs after this one',
    );
    expect(output).toContain("stubModule");
    expect(code).not.toBe(0);
  });

  // NOTE: a stub is handed back when its file ends, but what another module did while the stub was
  // in place is not: `@/client/lib/i18n` runs `i18n.use(initReactI18next)` once, when first
  // imported, and under a fake `initReactI18next` the real react-i18next never got an instance, so
  // every later file rendered raw keys with NO_I18NEXT_INSTANCE (SettingsAgentsPage.test.tsx before
  // TaskPanelBody.test.tsx, seed 11). stubModule keeps the real export unless a file overrides it.
  test("no test file overrides initReactI18next, which the client i18n registers itself through", async () => {
    const offenders: string[] = [];
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan({
      cwd: `${ROOT}tests`,
    })) {
      if (file === "utils/stub-module.test.ts") continue;
      const text = await Bun.file(`${ROOT}tests/${file}`).text();
      if (/initReactI18next\s*:/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("an override set to undefined is refused, since it takes the export away", async () => {
    await expect(
      stubModule("@/client/contexts/AuthContext", { AuthProvider: undefined }),
    ).rejects.toThrow('the override for "AuthProvider" is undefined');
  });

  test("an override the real module does not export is refused", async () => {
    await expect(
      stubModule("@/client/contexts/ThemeContext", { useThemee: () => {} }),
    ).rejects.toThrow('the real module has no export "useThemee"');
  });
});
