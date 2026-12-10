import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#548. React keeps whether the mouse is pressed for the whole process, and
// while it is, no `onSelect` fires: a test that ended on a `mouseDown` with no `mouseUp` left every
// later file without one, and the mention list of MarkdownEditor.test.tsx never searched on seed 7.
// The fixtures run in a `bun test` process of their own, in the order given; `tests/setup.ts`
// releases the mouse after every test.
describe("a mouse pressed in one test", () => {
  test("is released before the next file, which sees its caret moves", async () => {
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "./tests/fixtures/mouse-release/1-presses.fixture.tsx",
        "./tests/fixtures/mouse-release/2-selects.fixture.tsx",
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
    // NOTE: the release runs after every test of the suite, so it must not warn (Codex r1 on #557).
    expect(output).not.toContain("not wrapped in act");
    expect(code).toBe(0);
  });
});
