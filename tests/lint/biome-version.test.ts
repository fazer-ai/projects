import { expect, test } from "bun:test";

// NOTE: #1247, fullstack-master#951. Biome before 2.6.7 runs the regex of the `no-locked-limit-subquery` plugin over ten
// times slower than 2.6.7 and later (8.8 s on 2.6.4 against under a second in a derived app), past
// the 5 s its own test allows. A downgrade fails here, by name, instead of as a timeout.
test("the installed Biome is 2.6.7 or later", () => {
  const out = Bun.spawnSync(["bunx", "biome", "--version"], {
    cwd: new URL("../../", import.meta.url).pathname,
  });
  expect(out.exitCode).toBe(0);
  const version = out.stdout.toString().match(/(\d+)\.(\d+)\.(\d+)/);
  expect(version).not.toBeNull();
  const [major, minor, patch] = (version ?? []).slice(1).map(Number);
  expect([major, minor, patch]).toSatisfy(
    ([a = 0, b = 0, c = 0]) =>
      a > 2 || (a === 2 && (b > 6 || (b === 6 && c >= 7))),
  );
});
