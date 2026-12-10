import { describe, expect, test } from "bun:test";

// NOTE: the rules themselves are pinned on `parseMailConfig` (tests/api/lib/mail/mail-settings.test.ts);
// this boots `src/config.ts` in a process of its own to prove it is what reads the environment, so a
// bad value stops the app before it serves anything instead of failing at the first send.
async function boot(env: Record<string, string>) {
  const proc = Bun.spawn(
    [
      "bun",
      "--eval",
      'const c = (await import("./src/config.ts")).default; const { loggableConfig } = await import("./src/api/lib/logger.ts"); console.error(loggableConfig(c)); console.log(JSON.stringify({ provider: c.mail.provider, from: c.mail.from }))',
    ],
    {
      env: {
        ...process.env,
        NODE_ENV: "development",
        MAIL_PROVIDER: "",
        MAIL_FROM: "",
        RESEND_API_KEY: "",
        SMTP_HOST: "",
        ...env,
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

describe("src/config.ts reads the mail settings at boot", () => {
  test("a configured SMTP comes through, and a missing MAIL_FROM stops the boot by name", async () => {
    const ok = await boot({
      SMTP_HOST: "smtp.example.com",
      MAIL_FROM: "App <a@example.com>",
    });
    expect(ok.exitCode).toBe(0);
    expect(JSON.parse(ok.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({
      provider: "smtp",
      from: "App <a@example.com>",
    });
    const refused = await boot({ SMTP_HOST: "smtp.example.com" });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("MAIL_FROM must be set");
  });
});

describe("the boot log", () => {
  test("never carries the Resend key or the SMTP password", async () => {
    const resend = await boot({
      MAIL_PROVIDER: "resend",
      RESEND_API_KEY: "sentinel-resend-value",
      MAIL_FROM: "a@example.com",
    });
    const smtp = await boot({
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "app",
      SMTP_PASSWORD: "sentinel-smtp-value",
      MAIL_FROM: "a@example.com",
    });
    expect(resend.exitCode).toBe(0);
    expect(smtp.exitCode).toBe(0);
    // NOTE: the config was logged, or the absence below proves nothing.
    expect(resend.stderr).toContain('"provider": "resend"');
    expect(smtp.stderr).toContain('"user": "app"');
    expect(resend.stderr).not.toContain("sentinel-resend");
    expect(smtp.stderr).not.toContain("sentinel-smtp");
  });
});
