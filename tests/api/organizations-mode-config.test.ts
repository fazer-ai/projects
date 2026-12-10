import { describe, expect, test } from "bun:test";

// NOTE: fazer-ai/projects#644 and #651 (docs/organizations.md, section 8.1). `ORGANIZATIONS_MODE` is
// `single` or `multi`, and `src/config.ts` reads it at boot in a process of its own here, so any other
// value stops the app instead of running a mode the operator did not ask for.
async function boot(mode: string | undefined) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "development",
  };
  if (mode === undefined) delete env.ORGANIZATIONS_MODE;
  else env.ORGANIZATIONS_MODE = mode;
  const proc = Bun.spawn(
    [
      "bun",
      "--eval",
      'const c = (await import("./src/config.ts")).default; console.log(JSON.stringify({ mode: c.organizationsMode }))',
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

const modeOf = (stdout: string) =>
  JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").mode;

describe("ORGANIZATIONS_MODE at boot", () => {
  test("unset, empty or `single` is single", async () => {
    for (const mode of [undefined, "", "single", " Single "]) {
      const run = await boot(mode);
      expect(`${mode}: ${run.exitCode}`).toBe(`${mode}: 0`);
      expect(modeOf(run.stdout)).toBe("single");
    }
  });

  test("`multi` is multi, in any case and spacing", async () => {
    for (const mode of ["multi", " MULTI "]) {
      const run = await boot(mode);
      expect(`${mode}: ${run.exitCode}`).toBe(`${mode}: 0`);
      expect(modeOf(run.stdout)).toBe("multi");
    }
  });

  test("anything else stops the boot by name", async () => {
    for (const mode of ["singel", "multiple"]) {
      const run = await boot(mode);
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("ORGANIZATIONS_MODE must be");
    }
  });
});
