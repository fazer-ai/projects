import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#1364. The offline store and the offline queue live in their modules for the whole `bun test`
// process, so a file that installed a store and left a write waiting handed both to the files after
// it. The fixtures run in a `bun test` process of their own, in the order given; `tests/setup.ts`
// clears both as each file loads.
// NOTE: fazer-ai/projects#251. A child `bun test` follows the machine's load: 30 s, not 5.
const SPAWNS = 30_000;

describe("an offline store and a write one file left", () => {
  test(
    "are gone when the next file starts",
    async () => {
      const child = Bun.spawn(
        [
          "bun",
          "test",
          "./tests/fixtures/offline-state-reset/1-writes.fixture.ts",
          "./tests/fixtures/offline-state-reset/2-reads.fixture.ts",
        ],
        {
          cwd: new URL("../../", import.meta.url).pathname,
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
      const output = stdout + stderr;
      expect(output).toContain(" 3 pass");
      expect(code).toBe(0);
    },
    SPAWNS,
  );
});
