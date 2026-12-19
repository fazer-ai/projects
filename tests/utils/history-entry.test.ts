import { expect, test } from "bun:test";

// NOTE: fazer-ai/projects#347. The fixtures run in a `bun test` process of their own, in the order
// given, with the suite's preload, so the history entry one leaves is the one the next starts on.
const ROOT = new URL("../../", import.meta.url).pathname;
const FIXTURES = "./tests/fixtures/history-entry";
// NOTE: fazer-ai/projects#251. A child `bun test` follows the machine's load: 30 s, not 5.
const SPAWNS = 30_000;

test(
  "a file starts on a plain history entry, whatever the file before left",
  async () => {
    const { GITHUB_ACTIONS: _actions, CI: _ci, ...env } = process.env;
    const child = Bun.spawn(
      [
        "bun",
        "test",
        `${FIXTURES}/1-leaves.fixture.ts`,
        `${FIXTURES}/2-reads.fixture.ts`,
      ],
      {
        cwd: ROOT,
        env: { ...env, TEST_DATABASE_URL: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 });
    expect(stdout + stderr).toContain(" 2 pass");
  },
  SPAWNS,
);

test(
  "a test starts on an entry at its address, whatever the test before moved",
  async () => {
    const { GITHUB_ACTIONS: _actions, CI: _ci, ...env } = process.env;
    const child = Bun.spawn(
      ["bun", "test", `${FIXTURES}/3-moves-address.fixture.ts`],
      {
        cwd: ROOT,
        env: { ...env, TEST_DATABASE_URL: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 });
    expect(stdout + stderr).toContain(" 2 pass");
  },
  SPAWNS,
);
