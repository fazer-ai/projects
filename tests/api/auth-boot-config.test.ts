import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseAccountVerification,
  parseEmailCodeLoginEnabled,
  parsePasswordLoginEnabled,
} from "@/config";

// NOTE: fazer-ai/projects#1032 (docs/auth.md, the house model). PASSWORD_LOGIN_ENABLED and
// ACCOUNT_VERIFICATION are read by `src/config.ts` at boot, in a process of its own here, so a
// configuration that leaves nobody a way in, or sign-ups dead, stops the app by name.
async function boot(overrides: Record<string, string | undefined>) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: "development",
    GOOGLE_CLIENT_ID: "",
    MAIL_PROVIDER: "",
    RESEND_API_KEY: "",
    SMTP_HOST: "",
    PASSWORD_LOGIN_ENABLED: "",
    ACCOUNT_VERIFICATION: "",
    EMAIL_CODE_LOGIN_ENABLED: "",
  };
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[name];
    else env[name] = value;
  }
  // NOTE: spawned outside the repo, so Bun does not load a developer's `.env` over the values under test
  // (a variable deleted here would come back from it).
  const configPath = JSON.stringify(
    join(import.meta.dir, "../../src/config.ts"),
  );
  const proc = Bun.spawn(
    [
      "bun",
      "--eval",
      `const c = (await import(${configPath})).default; console.log(JSON.stringify({ password: c.passwordLoginEnabled, verification: c.accountVerification, code: c.emailCodeLoginEnabled }))`,
    ],
    { cwd: tmpdir(), env, stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const last = stdout.trim().split("\n").at(-1) ?? "";
  return {
    exitCode,
    stderr,
    config: exitCode === 0 ? JSON.parse(last) : null,
  };
}

const PRODUCTION = {
  NODE_ENV: "production",
  JWT_SECRET: "a-production-secret-for-the-boot-test",
  ENCRYPTION_KEY: "a-production-encryption-key-for-the-boot-test",
  ATTACHMENTS_ENABLED: "false",
};

describe("PASSWORD_LOGIN_ENABLED", () => {
  test("is on unless set to false, and any other value is refused", () => {
    expect(parsePasswordLoginEnabled(undefined)).toBe(true);
    expect(parsePasswordLoginEnabled("")).toBe(true);
    expect(parsePasswordLoginEnabled(" true ")).toBe(true);
    expect(parsePasswordLoginEnabled("false")).toBe(false);
    for (const value of ["flase", "0", "off", "TRUE"]) {
      expect(() => parsePasswordLoginEnabled(value)).toThrow(
        "PASSWORD_LOGIN_ENABLED must be",
      );
    }
  });

  test("off without GOOGLE_CLIENT_ID stops the boot, with Google it boots", async () => {
    const refused = await boot({ PASSWORD_LOGIN_ENABLED: "false" });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      "PASSWORD_LOGIN_ENABLED=false needs GOOGLE_CLIENT_ID",
    );
    const booted = await boot({
      PASSWORD_LOGIN_ENABLED: "false",
      GOOGLE_CLIENT_ID: "boot-test.apps.googleusercontent.com",
    });
    expect(booted.exitCode).toBe(0);
    expect(booted.config.password).toBe(false);
  });
});

// NOTE: fazer-ai/projects#1032. The sign-in by a code mailed to the address, off unless set to `true`.
describe("EMAIL_CODE_LOGIN_ENABLED", () => {
  test("is off unless set to true, and any other value is refused", () => {
    expect(parseEmailCodeLoginEnabled(undefined)).toBe(false);
    expect(parseEmailCodeLoginEnabled("")).toBe(false);
    expect(parseEmailCodeLoginEnabled(" false ")).toBe(false);
    expect(parseEmailCodeLoginEnabled("true")).toBe(true);
    for (const value of ["ture", "1", "on", "TRUE"]) {
      expect(() => parseEmailCodeLoginEnabled(value)).toThrow(
        `EMAIL_CODE_LOGIN_ENABLED must be "true" or "false", got "${value}".`,
      );
    }
  });

  test("on without a mail provider stops the boot, with mail it boots on, unset it boots off", async () => {
    const refused = await boot({
      EMAIL_CODE_LOGIN_ENABLED: "true",
      MAIL_PROVIDER: "none",
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain(
      "EMAIL_CODE_LOGIN_ENABLED=true needs a mail provider",
    );
    const booted = await boot({
      ...PRODUCTION,
      ACCOUNT_VERIFICATION: "admin",
      EMAIL_CODE_LOGIN_ENABLED: "true",
      RESEND_API_KEY: "re_boot_test_key",
      MAIL_FROM: "projects@example.com",
    });
    expect(booted.stderr).not.toContain("EMAIL_CODE_LOGIN_ENABLED");
    expect(booted.exitCode).toBe(0);
    expect(booted.config.code).toBe(true);
    const unset = await boot({
      ...PRODUCTION,
      ACCOUNT_VERIFICATION: "admin",
      RESEND_API_KEY: "re_boot_test_key",
      MAIL_FROM: "projects@example.com",
    });
    expect(unset.exitCode).toBe(0);
    expect(unset.config.code).toBe(false);
  });
});

describe("ACCOUNT_VERIFICATION", () => {
  test("outside production an empty value is admin", () => {
    expect(parseAccountVerification(undefined, "development")).toBe("admin");
    expect(parseAccountVerification("", "test")).toBe("admin");
    expect(parseAccountVerification("email", "development")).toBe("email");
    expect(parseAccountVerification(" admin ", "production")).toBe("admin");
  });

  test("in production it has no default, and the refusal names both values", () => {
    expect(() => parseAccountVerification(undefined, "production")).toThrow(
      /ACCOUNT_VERIFICATION must be set in production: "email".*"admin"/,
    );
  });

  test("any value other than email or admin is refused everywhere", () => {
    for (const env of ["production", "development"]) {
      expect(() => parseAccountVerification("true", env)).toThrow(
        'ACCOUNT_VERIFICATION must be "email" or "admin", got "true".',
      );
    }
  });

  test("a production boot without it stops, with it set it boots", async () => {
    const missing = await boot({
      ...PRODUCTION,
      ACCOUNT_VERIFICATION: undefined,
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain(
      "ACCOUNT_VERIFICATION must be set in production",
    );
    const invalid = await boot({ ...PRODUCTION, ACCOUNT_VERIFICATION: "yes" });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain(
      'ACCOUNT_VERIFICATION must be "email" or "admin"',
    );
    const admin = await boot({ ...PRODUCTION, ACCOUNT_VERIFICATION: "admin" });
    expect(admin.exitCode).toBe(0);
    expect(admin.config.verification).toBe("admin");
  });

  test("email without a mail provider stops the boot, with mail it boots", async () => {
    const noMail = await boot({
      ACCOUNT_VERIFICATION: "email",
      MAIL_PROVIDER: "none",
    });
    expect(noMail.exitCode).toBe(1);
    expect(noMail.stderr).toContain(
      "ACCOUNT_VERIFICATION=email needs a mail provider",
    );
    const withMail = await boot({
      ...PRODUCTION,
      ACCOUNT_VERIFICATION: "email",
      RESEND_API_KEY: "re_boot_test_key",
      MAIL_FROM: "projects@example.com",
    });
    expect(withMail.stderr).not.toContain("ACCOUNT_VERIFICATION");
    expect(withMail.exitCode).toBe(0);
    expect(withMail.config.verification).toBe("email");
  });
});

// NOTE: fazer-ai/projects#1027.
describe("ATTACHMENTS_ENABLED", () => {
  const env = { ...PRODUCTION, ACCOUNT_VERIFICATION: "admin" };

  test("production without the bucket stops the boot, and with false it boots", async () => {
    const refused = await boot({ ...env, ATTACHMENTS_ENABLED: "" });
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("Attachments need a bucket in production");
    expect((await boot(env)).exitCode).toBe(0);
  });

  test("development without the bucket boots", async () => {
    expect(
      (await boot({ NODE_ENV: "development", ATTACHMENTS_ENABLED: "" }))
        .exitCode,
    ).toBe(0);
  });
});
