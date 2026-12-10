import { describe, expect, test } from "bun:test";

// NOTE: SENTRY_DSN resolves at module scope in src/config.ts, so each case boots a fresh process.
async function load(dsn: string) {
  const proc = Bun.spawn(
    [
      "bun",
      "--eval",
      'const c = (await import("./src/config.ts")).default; console.log(JSON.stringify(c.errorReporting))',
    ],
    {
      env: {
        ...process.env,
        NODE_ENV: "development",
        MAIL_PROVIDER: "none",
        // NOTE: fazer-ai/projects#1032. With no mail the sign-up cannot verify by code, and production
        // takes no default: the probe says so on purpose.
        ACCOUNT_VERIFICATION: "admin",
        SENTRY_DSN: dsn,
        SENTRY_ENVIRONMENT: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("SENTRY_DSN", () => {
  test("empty leaves reporting off", async () => {
    const { exitCode, stdout } = await load("  ");
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").dsn).toBeNull();
  });

  test("a DSN with a path prefix is accepted", async () => {
    const dsn = "https://k3y@errors.example/sentry/42";
    const { exitCode, stdout } = await load(dsn);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}").dsn).toBe(dsn);
  });

  test.each([
    ["not a URL", "glitchtip"],
    ["no public key", "https://errors.example/42"],
    ["a key the SDK rejects", "https://pub-key@errors.example/42"],
    ["a legacy DSN with a secret key", "https://pub:secret@errors.example/42"],
    ["no project id", "https://k3y@errors.example/"],
    ["a project id that is not a number", "https://k3y@errors.example/abc"],
    ["not http", "ftp://k3y@errors.example/42"],
  ])("refuses to boot on a value that is %s", async (_why, dsn) => {
    const { exitCode, stderr } = await load(dsn);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("SENTRY_DSN");
  });
});
