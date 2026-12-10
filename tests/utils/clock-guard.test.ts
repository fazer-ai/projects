import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// NOTE: fazer-ai/projects#155. The fixtures run in a `bun test` process of their own, in the order
// given, with the suite's preload, so a clock one leaves fake is the clock the next one reads.
const ROOT = new URL("../../", import.meta.url).pathname;
const FIXTURES = "./tests/fixtures/clock-guard";

// NOTE: always with TEST_PROGRESS_FILE, as under `bun run test`: the clock guard is then the second
// subscriber of the one load hook (`onTestFileLoad`), after tests/test-progress.ts. Without
// GITHUB_ACTIONS and CI, so what the child prints does not depend on the runner: on GitHub Actions,
// Bun also prints each error as a `::error` annotation, which repeated every report (CI run
// 36648426365).
async function runFixtures(...files: string[]) {
  const { GITHUB_ACTIONS: _actions, CI: _ci, ...env } = process.env;
  const progressFile = join(
    tmpdir(),
    `clock-guard-progress-${crypto.randomUUID()}`,
  );
  const child = Bun.spawn(
    ["bun", "test", ...files.map((file) => `${FIXTURES}/${file}`)],
    {
      cwd: ROOT,
      env: {
        ...env,
        TEST_DATABASE_URL: "",
        TEST_PROGRESS_FILE: progressFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const progress = await Bun.file(progressFile).text();
  await rm(progressFile, { force: true });
  return { code, output: stdout + stderr, progress };
}

describe("guardClock", () => {
  test("a system time left fake fails the file that left it, and the next file reads the real clock", async () => {
    const { code, output } = await runFixtures(
      "1-fakes-time.fixture.ts",
      "2-reads.fixture.ts",
    );
    expect(output).toContain(
      "tests/fixtures/clock-guard/1-fakes-time.fixture.ts left a fake system time (setSystemTime(date) with no setSystemTime()) after its test",
    );
    // NOTE: the one failure is the file that leaked; the file after it passed.
    expect(output).toContain("(fail) a system time faked and left");
    expect(output).toContain(" 1 pass");
    expect(output).toContain(" 1 fail");
    expect(code).not.toBe(0);
  });

  test("fake timers left on by the last file of the process fail it, naming the file", async () => {
    const { code, output } = await runFixtures("fake-timers.fixture.ts");
    expect(output).toContain(
      "tests/fixtures/clock-guard/fake-timers.fixture.ts left fake timers on (jest.useFakeTimers() with no jest.useRealTimers()) after its test",
    );
    expect(code).not.toBe(0);
  });

  test("fake timers left on are turned off before the next file", async () => {
    const { code, output } = await runFixtures(
      "fake-timers.fixture.ts",
      "reads-timers.fixture.ts",
    );
    expect(output).toContain("(fail) fake timers turned on and left");
    expect(output).toContain(" 1 pass");
    expect(output).toContain(" 1 fail");
    expect(output).not.toContain("when it ended");
    expect(code).not.toBe(0);
  });

  test("a clock left fake by the last file's afterAll fails the run when it ends, naming the file", async () => {
    const { code, output } = await runFixtures("after-all.fixture.ts");
    expect(output).toContain(
      "tests/fixtures/clock-guard/after-all.fixture.ts left a fake system time (setSystemTime(date) with no setSystemTime()) when it ended",
    );
    expect(code).not.toBe(0);
  });

  // NOTE: Codex r1 on #157. A preload's afterAll runs once per process, so a leak from the afterAll of
  // a file that is not the last reached the next one, and the guard blamed the next file's test, or
  // missed the leak when that file put the clock back itself.
  // The leak is put back as the next file loads, before its beforeAll: one that fixes its own clock
  // (Codex r2) or waits on a timer and reads the date (Codex r3) runs on the real clock.
  const TIME_LEFT =
    "left a fake system time (setSystemTime(date) with no setSystemTime())";
  const TIMERS_LEFT =
    "left fake timers on (jest.useFakeTimers() with no jest.useRealTimers())";
  test.each([
    ["after-all.fixture.ts", "reads-timers.fixture.ts", TIME_LEFT],
    ["after-all.fixture.ts", "restores.fixture.ts", TIME_LEFT],
    ["after-all.fixture.ts", "file-level.fixture.ts", TIME_LEFT],
    ["after-all.fixture.ts", "file-level-timers.fixture.ts", TIME_LEFT],
    ["after-all-timers.fixture.ts", "reads-timers.fixture.ts", TIMERS_LEFT],
    ["after-all-timers.fixture.ts", "file-level.fixture.ts", TIMERS_LEFT],
    ["after-all.fixture.ts", "waits-in-before-all.fixture.ts", TIME_LEFT],
    [
      "after-all-timers.fixture.ts",
      "waits-in-before-all.fixture.ts",
      TIMERS_LEFT,
    ],
  ])(
    "a clock left fake by %s's afterAll, followed by %s, names that file and fails no test of the next one",
    async (leaker, next, left) => {
      const { code, output, progress } = await runFixtures(leaker, next);
      expect(progress).toEndWith(`/tests/fixtures/clock-guard/${next}`);
      // NOTE: reported once, not again by the guard's own restore. Report lines are counted, not
      // occurrences, so an annotation repeating the message elsewhere cannot count.
      const report = `tests/fixtures/clock-guard/${leaker} ${left} when it ended`;
      expect(
        output
          .split("\n")
          .filter((line) => line.replace(/^error: /, "").startsWith(report)),
      ).toHaveLength(1);
      expect(output).not.toContain(`${next} left`);
      // NOTE: the one failure is the report at the end of the run, which Bun lists as unnamed; no test
      // of the next file failed.
      const failures = output
        .split("\n")
        .filter((line) => line.startsWith("(fail)"));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toStartWith("(fail) (unnamed)");
      expect(code).not.toBe(0);
    },
  );

  // NOTE: Codex r2 on #157. The boundary check put back a clock the entering file had fixed in its
  // own beforeAll, which broke that file's tests and blamed the file before it.
  test.each([
    [["file-level.fixture.ts"]],
    [["reads-timers.fixture.ts", "file-level.fixture.ts"]],
    [["file-level.fixture.ts", "reads-timers.fixture.ts"]],
    [["file-level-timers.fixture.ts"]],
    [["file-level-timers.fixture.ts", "reads-timers.fixture.ts"]],
  ])(
    "a clock fixed for a whole file in beforeAll and put back in afterAll passes (%p)",
    async (files) => {
      const { code, output } = await runFixtures(...files);
      expect(output).not.toContain(" left ");
      expect(output).toContain(" 0 fail");
      expect(code).toBe(0);
    },
  );

  test("a clock frozen at the present fails the test that froze it", async () => {
    const { code, output } = await runFixtures("freezes-now.fixture.ts");
    expect(output).toContain(
      "tests/fixtures/clock-guard/freezes-now.fixture.ts left a fake system time (setSystemTime(date) with no setSystemTime()) after its test",
    );
    expect(output).toContain("(fail) a clock frozen at the present and left");
    expect(output).toContain(" 1 pass");
    expect(code).not.toBe(0);
  });

  test("a clock faked and put back when each test ends passes", async () => {
    const { code, output } = await runFixtures("restores.fixture.ts");
    expect(output).toContain(" 2 pass");
    expect(output).not.toContain("left a fake");
    expect(output).not.toContain("left fake timers");
    expect(code).toBe(0);
  });
});

// NOTE: fazer-ai/projects#187. The API clock (`clock.now` in src/api/lib/clock.ts) is one per process
// too, and a file that pins it and forgets to put it back hands its date to every later file: in
// #92 `reminders.statuses.test.ts` left it at 2026-12-01 and six tests of other files failed. The
// guard holds it to the same rules as the system time.
describe("guardClock and the API clock", () => {
  const APP_LEFT =
    "left the API clock pinned (clock.now replaced and not put back)";

  test("an API clock pinned in a test and left fails that file, and the next file reads the real clock", async () => {
    const { code, output } = await runFixtures(
      "app-clock-leaks.fixture.ts",
      "app-clock-reads.fixture.ts",
    );
    expect(output).toContain(
      `tests/fixtures/clock-guard/app-clock-leaks.fixture.ts ${APP_LEFT} after its test`,
    );
    expect(output).toContain("(fail) the API clock pinned and left");
    expect(output).toContain(" 1 pass");
    expect(output).toContain(" 1 fail");
    expect(code).not.toBe(0);
  });

  test("an API clock pinned by the last file's afterAll fails the run when it ends, naming the file", async () => {
    const { code, output } = await runFixtures(
      "app-clock-after-all.fixture.ts",
    );
    expect(output).toContain(
      `tests/fixtures/clock-guard/app-clock-after-all.fixture.ts ${APP_LEFT} when it ended`,
    );
    expect(code).not.toBe(0);
  });

  test.each([
    "app-clock-real.fixture.ts",
    "app-clock-file-level.fixture.ts",
    "app-clock-restores.fixture.ts",
  ])(
    "an API clock pinned by an afterAll, followed by %s, is put back before it, names the file that left it and fails no test of the next one",
    async (next) => {
      const { code, output } = await runFixtures(
        "app-clock-after-all.fixture.ts",
        next,
      );
      const report = `tests/fixtures/clock-guard/app-clock-after-all.fixture.ts ${APP_LEFT} when it ended`;
      expect(
        output
          .split("\n")
          .filter((line) => line.replace(/^error: /, "").startsWith(report)),
      ).toHaveLength(1);
      const failures = output
        .split("\n")
        .filter((line) => line.startsWith("(fail)"));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toStartWith("(fail) (unnamed)");
      expect(code).not.toBe(0);
    },
  );

  test.each([
    [["app-clock-file-level.fixture.ts"]],
    [["app-clock-restores.fixture.ts"]],
    [["app-clock-file-level.fixture.ts", "app-clock-restores.fixture.ts"]],
  ])(
    "an API clock pinned for a whole file or for each test and put back passes (%p)",
    async (files) => {
      const { code, output } = await runFixtures(...files);
      expect(output).not.toContain(" left ");
      expect(output).toContain(" 0 fail");
      expect(code).toBe(0);
    },
  );
});
