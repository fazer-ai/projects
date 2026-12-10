import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type GuardOutput,
  guard,
  limitMb,
} from "@/../scripts/test-memory-guard";

// NOTE: every run keeps the command's output and the guard's verdict here instead of the suite's own
// output, so a green suite never prints a line shaped like a real trip (verifier on #119).
function captured() {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  const output: GuardOutput = {
    stdout: (chunk) => lines.push(decoder.decode(chunk)),
    stderr: (chunk) => lines.push(decoder.decode(chunk)),
    report: (line) => lines.push(line),
  };
  return { output, text: () => lines.join("") };
}

// NOTE: fazer-ai/projects#251. These tests start `bun` processes, whose start-up follows the
// machine's load, not the code under test: under load a run took 5001 ms and the 5 s default failed
// it, aborting `bun run test` and the commit hook. 60 s (fazer-ai/projects#496): the test that
// starts four of them went past 30 s at a load average of about 60.
const SPAWNS = 60_000;

// NOTE: fazer-ai/projects#118. A test file that grew to 10 GB took the CI runner down with no test
// output at all; the guard stops a test command past its memory limit and says so instead.
const isZombie = async (pid: number) => {
  try {
    return /^\d+ \(.*\) Z /s.test(await Bun.file(`/proc/${pid}/stat`).text());
  } catch {
    return false;
  }
};

describe("the test memory guard", () => {
  test(
    "passes the command's own exit code through when it stays under the limit",
    async () => {
      const run = captured();
      expect(await guard(["bun", "-e", "process.exit(3)"], 4096, run)).toBe(3);
      expect(await guard(["bun", "-e", "0"], 4096, run)).toBe(0);
    },
    SPAWNS,
  );

  test(
    "stops a command that grows past the limit and fails",
    async () => {
      // NOTE: a process that keeps allocating until something stops it, slowly enough (8 MB every
      // 10 ms) that it is stopped a little past the limit, not gigabytes past it between two samples.
      const grow =
        "const kept = []; for (;;) { kept.push(new Float64Array(1_000_000).fill(1)); await Bun.sleep(10); }";
      const run = captured();
      expect(await guard(["bun", "-e", grow], 200, run)).toBe(1);
      expect(run.text()).toContain("past the 200 MB limit");
    },
    SPAWNS,
  );

  // NOTE: a process started by the command, as a test that runs Bun subprocesses does: the parent
  // stays small and waits; its child allocates, with its output inherited (Codex r1 on #119).
  const GROW_SLOWLY =
    "const kept = []; for (;;) { kept.push(new Float64Array(1_000_000).fill(1)); await Bun.sleep(10); }";
  const gone = async (pid: number) => {
    // NOTE: a killed process is reaped a moment later; wait on that, not on a delay. A zombie counts
    // as gone: it has exited and only waits to be reaped, and in a CI job container PID 1 is
    // `tail -f /dev/null`, which never reaps the orphans it inherits, so `kill(pid, 0)` keeps
    // answering for a process that is long dead (measured on the Forgejo runner, where both tests
    // below timed out on processes in state Z). Without /proc (macOS) the answer is the kill's.
    for (let i = 0; i < 500; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      if (await isZombie(pid)) return true;
      await Bun.sleep(10);
    }
    return false;
  };

  test(
    "counts and stops the processes the command started, not only the command itself",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "memory-guard-"));
      const pidFile = path.join(dir, "grandchild.pid");
      const grandchild = `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid)); ${GROW_SLOWLY}`;
      const parent = `Bun.spawn(["bun", "-e", ${JSON.stringify(grandchild)}], { stdout: "inherit", stderr: "inherit" }); await Bun.sleep(1e9);`;
      expect(await guard(["bun", "-e", parent], 200, captured())).toBe(1);
      const pid = Number(await Bun.file(pidFile).text());
      expect(pid).toBeGreaterThan(0);
      expect(await gone(pid)).toBe(true);
    },
    SPAWNS,
  );

  test(
    "does not wait on what the command left running holding its output",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "memory-guard-"));
      const pidFile = path.join(dir, "left.pid");
      const left = `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid)); await Bun.sleep(1e9);`;
      // NOTE: unref'd, so the command ends while what it started keeps running with its output. The
      // parent ends once the pid file exists, not after a delay a loaded machine can outlast (Codex r2
      // on #119).
      const parent = `Bun.spawn(["bun", "-e", ${JSON.stringify(left)}], { stdout: "inherit", stderr: "inherit" }).unref(); while (!(await Bun.file(${JSON.stringify(pidFile)}).exists())) await Bun.sleep(10);`;
      expect(await guard(["bun", "-e", parent], 4096, captured())).toBe(0);
      expect(await gone(Number(await Bun.file(pidFile).text()))).toBe(true);
    },
    SPAWNS,
  );

  test(
    "a guard that cannot measure stops the command and fails, whether ps fails or is missing",
    async () => {
      const forever = "await Bun.sleep(1e9)";
      const failing = captured();
      expect(
        await guard(["bun", "-e", forever], 4096, {
          ...failing,
          ps: ["false"],
        }),
      ).toBe(2);
      expect(failing.text()).toContain("could not measure");
      expect(
        await guard(["bun", "-e", forever], 4096, {
          ...captured(),
          ps: ["/nonexistent/ps-that-is-not-there"],
        }),
      ).toBe(2);
    },
    SPAWNS,
  );

  test(
    "a sample still running when the command ends is part of the verdict",
    async () => {
      // NOTE: the command ends in about 200 ms, while the first sample (taken at 100 ms) is still
      // inside a `ps` that sleeps 300 ms and then fails.
      const slowFailingPs = ["sh", "-c", "sleep 0.3; exit 1"];
      expect(
        await guard(["bun", "-e", "await Bun.sleep(200)"], 4096, {
          ...captured(),
          ps: slowFailingPs,
        }),
      ).toBe(2);
    },
    SPAWNS,
  );

  test(
    "names the test file that was running, even after files that passed without printing anything",
    async () => {
      // NOTE: verifier on #119: a file that ran past the limit in the middle of the suite was never
      // named, because piped `bun test` prints nothing for a file that passes silently. Three silent
      // files run first, then one that keeps allocating; Bun runs files in the order they are named.
      const dir = mkdtempSync(path.join(tmpdir(), "memory-guard-"));
      const files = ["a-silent", "b-silent", "c-silent"].map((name) =>
        path.join(dir, `${name}.test.ts`),
      );
      for (const file of files)
        await Bun.write(
          file,
          'import { test } from "bun:test";\ntest("passes", () => {});\n',
        );
      const balloon = path.join(dir, "d-balloon.test.ts");
      await Bun.write(
        balloon,
        `import { test } from "bun:test";\ntest("grows", async () => { ${GROW_SLOWLY} }, 60_000);\n`,
      );
      const run = captured();
      expect(await guard(["bun", "test", ...files, balloon], 600, run)).toBe(1);
      expect(run.text()).toContain(
        `It happened in ${realpathSync(balloon)}, the test file running at the time.`,
      );
    },
    SPAWNS,
  );

  test("reads its limit from TEST_RSS_LIMIT_MB, and refuses one that is not a positive whole number", () => {
    expect(limitMb(undefined)).toBe(3072);
    expect(limitMb("")).toBe(3072);
    expect(limitMb("2048")).toBe(2048);
    for (const bad of ["0", "-5", "abc", "1.5"])
      expect(() => limitMb(bad)).toThrow("TEST_RSS_LIMIT_MB");
  });
});
