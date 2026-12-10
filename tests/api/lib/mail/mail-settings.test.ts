import { describe, expect, test } from "bun:test";
import { parseMailConfig } from "@/api/lib/mail/mail.settings";

const parse = (env: Record<string, string>, nodeEnv = "development") =>
  parseMailConfig(env, nodeEnv, "projects");

const refusal = (env: Record<string, string>, nodeEnv = "development") => {
  try {
    parse(env, nodeEnv);
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

describe("parseMailConfig", () => {
  test("the credentials pick the provider when MAIL_PROVIDER is empty", () => {
    expect(
      parse({ RESEND_API_KEY: "re_x", MAIL_FROM: "a@example.com" }).provider,
    ).toBe("resend");
    const smtp = parse({
      SMTP_HOST: "smtp.example.com",
      MAIL_FROM: "App <a@example.com>",
    });
    expect(smtp.provider).toBe("smtp");
    expect(smtp.smtp.port).toBe(587);
    expect(smtp.smtp.secure).toBe(false);
  });

  test("port 465 is implicit TLS unless SMTP_SECURE says otherwise", () => {
    const base = { SMTP_HOST: "h.example.com", MAIL_FROM: "a@example.com" };
    expect(parse({ ...base, SMTP_PORT: "465" }).smtp.secure).toBe(true);
    expect(
      parse({ ...base, SMTP_PORT: "465", SMTP_SECURE: "false" }).smtp.secure,
    ).toBe(false);
    expect(parse({ ...base, SMTP_SECURE: "true" }).smtp.secure).toBe(true);
  });

  test("nothing configured is the console in development, memory in tests and off in production", () => {
    expect(parse({}, "test").provider).toBe("memory");
    const dev = parse({});
    expect(dev.provider).toBe("console");
    expect(dev.enabled).toBe(true);
    expect(dev.from).toBe("projects <no-reply@localhost.test>");
    const prod = parse({}, "production");
    expect(prod.provider).toBe("none");
    expect(prod.enabled).toBe(false);
  });

  test("an explicit MAIL_PROVIDER wins over both credentials", () => {
    expect(
      parse({
        MAIL_PROVIDER: "smtp",
        RESEND_API_KEY: "re_x",
        SMTP_HOST: "h.example.com",
        MAIL_FROM: "a@example.com",
      }).provider,
    ).toBe("smtp");
  });

  test("an empty reply-to is no reply-to", () => {
    expect(parse({ MAIL_REPLY_TO: "  " }).replyTo).toBeUndefined();
    expect(parse({ MAIL_REPLY_TO: "s@example.com" }).replyTo).toBe(
      "s@example.com",
    );
  });

  test("every misconfiguration is refused by the variable's name", () => {
    const cases: Array<[Record<string, string>, string, string?]> = [
      [
        {
          RESEND_API_KEY: "re_x",
          SMTP_HOST: "h.example.com",
          MAIL_FROM: "a@example.com",
        },
        "Set MAIL_PROVIDER",
      ],
      [{ RESEND_API_KEY: "re_x" }, "MAIL_FROM must be set"],
      [{ MAIL_PROVIDER: "smtp", SMTP_HOST: "h" }, "MAIL_FROM must be set"],
      [
        { SMTP_HOST: "h.example.com", MAIL_FROM: "not an address" },
        "MAIL_FROM must be an address",
      ],
      [
        { MAIL_PROVIDER: "resend", MAIL_FROM: "a@example.com" },
        "needs RESEND_API_KEY",
      ],
      [
        { MAIL_PROVIDER: "smtp", MAIL_FROM: "a@example.com" },
        "needs SMTP_HOST",
      ],
      [{ MAIL_PROVIDER: "sendgrid" }, "MAIL_PROVIDER must be one of"],
      [{ MAIL_PROVIDER: "console" }, "refused in production", "production"],
      [{ MAIL_PROVIDER: "memory" }, "only available to the test suites"],
      [
        {
          SMTP_HOST: "h.example.com",
          SMTP_SECURE: "yes",
          MAIL_FROM: "a@example.com",
        },
        "SMTP_SECURE must be",
      ],
      [
        {
          SMTP_HOST: "h.example.com",
          SMTP_PORT: "0",
          MAIL_FROM: "a@example.com",
        },
        "SMTP_PORT",
      ],
    ];
    for (const [env, says, nodeEnv] of cases) {
      const message = refusal(env, nodeEnv);
      expect(`${JSON.stringify(env)}: ${message?.includes(says)}`).toBe(
        `${JSON.stringify(env)}: true`,
      );
    }
  });

  test("the test-only and development-only providers are accepted where they belong", () => {
    expect(parse({ MAIL_PROVIDER: "memory" }, "test").provider).toBe("memory");
    expect(parse({ MAIL_PROVIDER: "console" }).provider).toBe("console");
    expect(parse({ MAIL_PROVIDER: "none" }, "production").enabled).toBe(false);
  });
});
