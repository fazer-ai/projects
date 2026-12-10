import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BUILD_INFO, buildCheck, staleCache } from "@/../scripts/build-check";

// NOTE: fazer-ai/projects#251. The tests that start `bun` (or `sh`) follow the machine's load, not
// the code under test, so they get the integration suite's 30 s instead of the 5 s default.
const SPAWNS = 30_000;

// NOTE: stands in for tsc: with the cache file in place it answers what a stale incremental cache
// makes tsc answer (fazer-ai/projects#287), and `rest` after it either way.
function fakeTsc(cache: string, rest: { out: string; code: number }) {
  const script = `
    const fs = require("node:fs");
    const stale = fs.existsSync(${JSON.stringify(cache)});
    if (stale) console.log("error TS2589: Type instantiation is excessively deep and possibly infinite.");
    if (${JSON.stringify(rest.out)}) console.log(${JSON.stringify(rest.out)});
    process.exit(stale ? 2 : ${rest.code});
  `;
  return ["bun", "-e", script];
}

function staleCacheOnDisk() {
  const dir = mkdtempSync(path.join(tmpdir(), "build-check-"));
  const file = path.join(dir, "tsbuildinfo");
  writeFileSync(file, "{}");
  return file;
}

function captured() {
  const lines: string[] = [];
  return {
    out: { write: (text: string) => lines.push(text) },
    text: () => lines.join(""),
  };
}

// NOTE: fazer-ai/projects#287. tsc's incremental cache, read for a tree it was not written for (a
// branch switched, a reset, a worktree sharing node_modules), makes tsc answer TS2589 with no file.
describe("build-check", () => {
  test(
    "a TS2589 with no file is checked again without the cache, and the second answer is the one that counts",
    async () => {
      const cache = staleCacheOnDisk();
      const run = captured();
      const code = await buildCheck(
        fakeTsc(cache, { out: "", code: 0 }),
        cache,
        run.out,
      );
      expect(code).toBe(0);
      expect(existsSync(cache)).toBe(false);
      expect(run.text()).not.toContain("error TS2589");
      expect(run.text()).toContain("stale incremental cache");
    },
    SPAWNS,
  );

  test(
    "a real error behind the TS2589 is still reported, by the second run",
    async () => {
      const cache = staleCacheOnDisk();
      const run = captured();
      const real =
        "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";
      const code = await buildCheck(
        fakeTsc(cache, { out: real, code: 2 }),
        cache,
        run.out,
      );
      expect(code).toBe(2);
      expect(run.text()).toContain(real);
      expect(run.text()).not.toContain("error TS2589");
    },
    SPAWNS,
  );

  test(
    "a clean run and an error with a file run once and keep the cache",
    async () => {
      for (const rest of [
        { out: "", code: 0 },
        {
          out: "src/a.ts(3,1): error TS2589: Type instantiation is excessively deep and possibly infinite.",
          code: 2,
        },
      ]) {
        const cache = staleCacheOnDisk();
        const once = [
          "bun",
          "-e",
          `console.log(${JSON.stringify(rest.out)}); process.exit(${rest.code})`,
        ];
        const run = captured();
        expect(await buildCheck(once, cache, run.out)).toBe(rest.code);
        expect(existsSync(cache)).toBe(true);
        expect(run.text()).not.toContain("stale incremental cache");
      }
    },
    SPAWNS,
  );

  test("a colored TS2589 with no file reads as the stale cache; one with a file does not", () => {
    const esc = String.fromCharCode(27);
    expect(
      staleCache(
        `${esc}[91merror${esc}[0m${esc}[90m TS2589: ${esc}[0mType instantiation is excessively deep and possibly infinite.`,
      ),
    ).toBe(true);
    expect(
      staleCache(
        `src/a.ts:3:1 - ${esc}[91merror${esc}[0m${esc}[90m TS2589: ${esc}[0mType instantiation is excessively deep.`,
      ),
    ).toBe(false);
  });

  test("the cache it clears by default is the one tsconfig.json names", () => {
    const tsconfig = readFileSync(
      path.join(import.meta.dir, "../../tsconfig.json"),
      "utf8",
    );
    expect(tsconfig).toContain(`"tsBuildInfoFile": "./${BUILD_INFO}"`);
  });

  test(
    "given options, tsc runs as it is: --version answers, with no check",
    async () => {
      const child = Bun.spawn(
        [
          "bun",
          path.join(import.meta.dir, "../../scripts/build-check.ts"),
          "--version",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, code] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      expect({ code, out: stdout.trim() }).toMatchObject({ code: 0 });
      expect(stdout).toMatch(/^Version \d+\./);
    },
    SPAWNS,
  );

  // NOTE: Codex r3 on #414. Through a shell pipe, where Bun cuts what is still buffered at exit to
  // 131072 bytes (measured); a pipe read by Bun.spawn does not show it.
  test(
    "a long report reaches a pipe whole",
    async () => {
      const script = path.join(import.meta.dir, "../../scripts/build-check.ts");
      const child = Bun.spawn(["sh", "-c", `bun "${script}" | wc -c`], {
        env: {
          ...process.env,
          BUILD_CHECK_TSC: JSON.stringify([
            "bun",
            "-e",
            "process.stdout.write('x'.repeat(300000)); process.exitCode = 2",
          ]),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      expect(Number(stdout.trim())).toBe(300_000);
    },
    SPAWNS,
  );
});
