import { parsePositiveInt } from "@/shared/positive-int";

export type MailProvider = "resend" | "smtp" | "console" | "memory" | "none";

const MAIL_PROVIDERS: readonly MailProvider[] = [
  "resend",
  "smtp",
  "console",
  "memory",
  "none",
];

export interface MailConfig {
  provider: MailProvider;
  // NOTE: false only for "none". Everything that depends on sending mail keys off this.
  enabled: boolean;
  from: string;
  replyTo: string | undefined;
  resendApiKey: string;
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    password: string;
  };
}

export interface MailEnv {
  MAIL_PROVIDER?: string;
  MAIL_FROM?: string;
  MAIL_REPLY_TO?: string;
  RESEND_API_KEY?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_SECURE?: string;
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
}

// NOTE: "Name <address>" or a bare address. Loose on purpose: the provider is the real validator,
// this only turns an obvious typo into a boot failure that names the variable instead of a rejected
// send on the first message.
const MAIL_FROM_RE =
  /^(?:[^<>]*<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;

// NOTE: which transport sends mail. An explicit MAIL_PROVIDER wins; otherwise the credentials decide.
// With neither set, development logs mail to the console, production disables it and the test suites
// keep it in memory. Both sets of
// credentials without MAIL_PROVIDER is refused rather than resolved by precedence: a leftover
// SMTP_HOST silently losing to a new RESEND_API_KEY (or the reverse) is drift nobody notices until
// mail stops arriving.
function resolveProvider(env: MailEnv, nodeEnv: string): MailProvider {
  const raw = (env.MAIL_PROVIDER ?? "").trim().toLowerCase();
  const hasResend = !!env.RESEND_API_KEY?.trim();
  const hasSmtp = !!env.SMTP_HOST?.trim();
  if (raw) {
    if (!MAIL_PROVIDERS.includes(raw as MailProvider)) {
      throw new Error(
        `MAIL_PROVIDER must be one of ${MAIL_PROVIDERS.filter((p) => p !== "memory").join(", ")}, got "${env.MAIL_PROVIDER}".`,
      );
    }
    return raw as MailProvider;
  }
  if (hasResend && hasSmtp) {
    throw new Error(
      "Both RESEND_API_KEY and SMTP_HOST are set. Set MAIL_PROVIDER to resend or smtp to say which one sends mail.",
    );
  }
  if (hasResend) return "resend";
  if (hasSmtp) return "smtp";
  // NOTE: the test suites get the in-memory outbox with nothing configured, so `tests/setup.ts` only
  // has to blank the variables; it does not set MAIL_PROVIDER itself, because every process a test
  // spawns inherits its environment, and one booting as development would refuse `memory`.
  if (nodeEnv === "test") return "memory";
  return nodeEnv === "production" ? "none" : "console";
}

function parseFrom(
  raw: string | undefined,
  required: boolean,
  appName: string,
): string {
  const value = (raw ?? "").trim();
  if (!value) {
    if (required) {
      throw new Error(
        'MAIL_FROM must be set when mail is sent through Resend or SMTP, e.g. MAIL_FROM="My App <no-reply@example.com>". The address has to belong to a domain the provider has verified.',
      );
    }
    return `${appName} <no-reply@localhost.test>`;
  }
  if (!MAIL_FROM_RE.test(value)) {
    throw new Error(
      `MAIL_FROM must be an address or "Name <address>", got "${raw}".`,
    );
  }
  return value;
}

function parseSmtpSecure(raw: string | undefined, port: number): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  // NOTE: 465 is implicit TLS; 587 and 25 start in plain text and upgrade with STARTTLS, which
  // nodemailer does on its own when the server offers it.
  if (value === "") return port === 465;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`SMTP_SECURE must be "true" or "false", got "${raw}".`);
}

// NOTE: every misconfiguration fails here, at boot, by the name of the variable, instead of as a
// rejected send the first time someone needs a message. Pure on purpose (the environment comes in as
// an argument), so each rule is tested without booting a process per case.
export function parseMailConfig(
  env: MailEnv,
  nodeEnv: string,
  appName: string,
): MailConfig {
  const provider = resolveProvider(env, nodeEnv);
  const smtpPort = parsePositiveInt(
    env.SMTP_PORT,
    "SMTP_PORT",
    587,
    "It is the port the SMTP transport connects to.",
  );
  const config: MailConfig = {
    provider,
    enabled: provider !== "none",
    from: parseFrom(
      env.MAIL_FROM,
      provider === "resend" || provider === "smtp",
      appName,
    ),
    replyTo: (env.MAIL_REPLY_TO ?? "").trim() || undefined,
    resendApiKey: (env.RESEND_API_KEY ?? "").trim(),
    smtp: {
      host: (env.SMTP_HOST ?? "").trim(),
      port: smtpPort,
      secure: parseSmtpSecure(env.SMTP_SECURE, smtpPort),
      user: (env.SMTP_USER ?? "").trim(),
      password: env.SMTP_PASSWORD ?? "",
    },
  };
  if (provider === "resend" && !config.resendApiKey) {
    throw new Error("MAIL_PROVIDER=resend needs RESEND_API_KEY.");
  }
  if (provider === "smtp" && !config.smtp.host) {
    throw new Error("MAIL_PROVIDER=smtp needs SMTP_HOST.");
  }
  // NOTE: the console transport prints every message into the log, and the messages that are coming
  // (a password reset code, a verification code) would hand an account to anyone who reads it.
  if (provider === "console" && nodeEnv === "production") {
    throw new Error(
      "MAIL_PROVIDER=console prints every message into the log and is refused in production. Configure Resend or SMTP, or set MAIL_PROVIDER=none to disable mail.",
    );
  }
  // NOTE: the in-memory outbox only exists for the test suites.
  if (provider === "memory" && nodeEnv !== "test") {
    throw new Error(
      "MAIL_PROVIDER=memory is only available to the test suites.",
    );
  }
  return config;
}
