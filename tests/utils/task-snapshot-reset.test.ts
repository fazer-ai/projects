import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#1279. The task snapshot cache of `taskMutations.ts` lives in the module for
// the whole `bun test` process, so a test that saved a task and never reset the module left its
// answer to whichever test ran next and asked about the same id. MyTasksPage.test.tsx's Postpone case
// left task 1 there, and on the seeds where the snapshot file ran later with its "never held" case
// first, that case found a task it had never written. The fixtures run in a `bun test` process of
// their own, in the order given; `tests/setup.ts` resets the module after every test.
// NOTE: fazer-ai/projects#251. A child `bun test` follows the machine's load: 30 s, not 5.
const SPAWNS = 30_000;

describe("a task snapshot one test saved", () => {
  test(
    "is gone before the next file reads the same task",
    async () => {
      const child = Bun.spawn(
        [
          "bun",
          "test",
          "./tests/fixtures/task-snapshot-reset/1-writes.fixture.ts",
          "./tests/fixtures/task-snapshot-reset/2-reads.fixture.ts",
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
      expect(output).toContain(" 2 pass");
      expect(code).toBe(0);
    },
    SPAWNS,
  );
});
