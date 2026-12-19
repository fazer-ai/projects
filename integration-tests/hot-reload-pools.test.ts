import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#1254, from fullstack-master#769 (docs/hot-reload.md). The cases live in
// helpers/hot-reload-target.ts and run in a process of their own: simulating a `bun --hot` reload takes
// over the process-wide reload slots, and inside this run it would release the pools and the timers of
// every later file.
const TARGET = "./integration-tests/helpers/hot-reload-target.ts";

describeIntegration("a module evaluated again by bun --hot", () => {
  test("releases what the previous evaluation held, in a process of its own", async () => {
    const proc = Bun.spawn(["bun", "test", "--timeout", "30000", TARGET], {
      cwd: `${import.meta.dir}/..`,
      // NOTE: a short drain, so the pool of the first evaluation closes inside the cases' window. The
      // child's preload points it at the checkout's test database, from TEST_DATABASE_URL, as for this
      // process.
      env: { ...process.env, SHUTDOWN_DRAIN_MS: "500", JOBS_ENABLED: "false" },
      // NOTE: under this test's own deadline, so a stuck child is killed instead of going on under the
      // next file.
      timeout: 100_000,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const output = `${out}\n${err}`;
    expect(output).toMatch(/\b6 pass\b/);
    expect(output).toMatch(/\b0 fail\b/);
    expect(code).toBe(0);
  }, 120_000);
});
