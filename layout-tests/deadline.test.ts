import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { chromium } from "playwright";

// NOTE: fullstack#794, ported in #1144. The deadline of the layout files (helpers/deadline.ts) is proven in a `bun test` of
// its own, because what it prevents, Bun's timeout killing every child of the test process, would
// take this file's process tree with it. `process.execPath` is the real Bun binary, not a shell
// wrapper that could queue this child behind its own parent.
const browserInstalled = existsSync(chromium.executablePath());

describe.skipIf(!browserInstalled)(
  "the layout files' per-test deadline",
  () => {
    test("a test that runs out of time fails alone and the browser and servers live on", async () => {
      const child = spawn({
        cmd: [
          process.execPath,
          "test",
          "./layout-tests/helpers/deadline-fixture.ts",
        ],
        cwd: join(import.meta.dir, ".."),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const log = `${out}${err}`;
      // NOTE: outside a terminal Bun prints a line per failed test only, so the passing one is
      // counted by the summary.
      const failed = [...log.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+ms\])?$/gm)]
        .map(([, name]) => name)
        .sort();
      expect({
        code,
        failed,
        passed: log.match(/^ *(\d+) pass$/m)?.[1],
        killed: /dangling process/.test(log),
      }).toEqual({
        code: 1,
        failed: [
          "a call pending in a browser the test launched",
          "a call pending in the shared browser",
          "a call with no budget of its own",
          "a wait no close reaches",
        ],
        passed: "1",
        killed: false,
      });
      expect(log).toContain("the test ran past its 2000 ms deadline");
      expect(log).toContain("the test ran past its 10000 ms deadline");
      expect(log).toContain("the test ran past its 30000 ms deadline");
    }, 150_000);
  },
);
