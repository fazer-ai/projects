import type { LevelWithSilentOrString } from "pino";
import packageInfo from "@/../package.json";
import {
  type AttachmentsConfig,
  parseAttachmentsConfig,
} from "@/api/features/attachments/attachments.settings";
import { parseForgesConfig } from "@/api/features/forges/forges.settings";
import {
  type PushConfig,
  parsePushConfig,
} from "@/api/features/notifications/push/push.settings";
import { parseLimitsConfig } from "@/api/features/plans/limits.settings";
import { parseTrustedProxies } from "@/api/lib/clientIp";
import { parseFrameAncestors } from "@/api/lib/frame-ancestors";
import { type MailConfig, parseMailConfig } from "@/api/lib/mail/mail.settings";
import {
  parseApiCorsOrigins,
  parseOriginList,
  refuseOwnOrigins,
} from "@/api/lib/origins";
import { parseAllowedHosts } from "@/api/lib/outbound-url";
import { isPluginSlug, pluginSlugFromUrl } from "@/shared/agent-plugin";
import { UPDATE_CHECK_DEFAULT_URL } from "@/shared/edition";
import { isLocale, LOCALES, type Locale } from "@/shared/locales";
import {
  type OrganizationsMode,
  parseOrganizationsMode,
} from "@/shared/organizations";
import { parsePositiveInt } from "@/shared/positive-int";

export { type AttachmentsConfig, parseAttachmentsConfig };

const {
  NODE_ENV,
  PUBLIC_URL,
  PUBLIC_URL_ALIASES,
  PORT,
  LOG_LEVEL,
  JWT_SECRET,
  ENCRYPTION_KEY,
  CORS_ORIGIN,
  API_CORS_ORIGINS,
  WEBHOOK_ALLOWED_HOSTS,
  DATABASE_URL,
  MIGRATION_DATABASE_URL,
  RLS_BYPASS_ACCEPTED,
  FRAME_ANCESTORS,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_TOKEN_URL,
  GOOGLE_USERINFO_URL,
  GOOGLE_JWKS_URL,
  ALLOWED_SIGNUP_DOMAINS,
  ALLOWED_SIGNUP_EMAILS,
  ADMIN_SIGNUP_DOMAINS,
  ADMIN_SIGNUP_EMAILS,
  SIGNUP_ENABLED,
  SETUP_TOKEN_REQUIRED,
  ORGANIZATIONS_MODE,
  RATE_LIMIT_PER_MIN,
  STRICT_RATE_LIMIT_PER_MIN,
  API_KEY_RATE_LIMIT_PER_MIN,
  USER_RATE_LIMIT_PER_MIN,
  API_KEY_VERIFY_RATE_LIMIT_PER_MIN,
  TRUST_PROXY,
  TRUSTED_PROXIES,
  TRUSTED_PROXY_HOPS,
  DATABASE_POOL_MAX,
  DATABASE_LOCK_TIMEOUT_MS,
  JOBS_ENABLED,
  MCP_DCR_ENABLED,
  PLUGIN_SLUG,
  PLUGIN_GIT_CACHE_DIR,
  PLUGIN_GIT_HTTP_BACKEND_PATH,
  BUG_REPORTS_ENABLED,
  PASSWORD_LOGIN_ENABLED,
  ACCOUNT_VERIFICATION,
  EMAIL_CODE_LOGIN_ENABLED,
  DEFAULT_LOCALE,
  DEFAULT_TIME_ZONE,
  JOBS_TICK_MS,
  JOBS_BATCH,
  JOBS_CONCURRENCY,
  JOBS_CLAIM_TTL_MS,
  PWA_SERVICE_WORKER,
  ATTACHMENTS_ENABLED,
  ATTACHMENTS_S3_ENDPOINT,
  EXPORTS_DIR,
  IMPORT_MAX_TASKS,
  IMPORT_MAX_ARCHIVE_BYTES,
  ATTACHMENTS_S3_BUCKET,
  ATTACHMENTS_S3_ACCESS_KEY_ID,
  ATTACHMENTS_S3_SECRET_ACCESS_KEY,
  ATTACHMENTS_S3_REGION,
  ATTACHMENTS_MAX_BYTES,
  ATTACHMENTS_ORG_MAX_BYTES,
  AGENTS_PER_PERSON_MAX,
  AGENT_REQUESTS_PER_MIN_PER_PERSON,
  ATTACHMENTS_INLINE_MAX_BYTES,
  ATTACHMENTS_URL_TTL_SECONDS,
  BUN_PUBLIC_APP_NAME,
  BUN_PUBLIC_APP_VERSION,
  MAIL_PROVIDER,
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY,
  VAPID_SUBJECT,
  WEB_PUSH_ENDPOINT_HOSTS,
  MAIL_FROM,
  MAIL_REPLY_TO,
  RESEND_API_KEY,
  SMTP_HOST,
  SMTP_PORT,
  SMTP_SECURE,
  SMTP_USER,
  SMTP_PASSWORD,
  SENTRY_DSN,
  SENTRY_ENVIRONMENT,
  UPDATE_CHECK_URL,
  UPDATE_CHECK_TTL_MS,
  TERMS_URL,
  PRIVACY_URL,
  SUPPORT_EMAIL,
  SHUTDOWN_DRAIN_MS,
  SHUTDOWN_TIMEOUT_MS,
} = process.env;

// NOTE: fazer-ai/projects#654 (docs/bug-reports.md), strict like the template's: "flase" must not leave
// bug reports on while the operator believes they are off. Off by default in every edition: a Free or
// Pro install never offers a report its people could take for one sent to fazer.ai, and an operator who
// wants the inbox for themselves sets `true`. The Cloud's deploy turns it on.
// NOTE: fazer-ai/projects#1034. Empty is the slug derived from the public URL; anything else must
// already be a slug, or the boot fails by the variable's name rather than serving a plugin no client
// can install.
export const parsePluginSlug = (
  raw: string | undefined,
  publicUrl: string,
): string => {
  const value = raw?.trim() ?? "";
  if (!value) return pluginSlugFromUrl(publicUrl);
  if (!isPluginSlug(value)) {
    throw new Error(
      `PLUGIN_SLUG must be lowercase letters and digits in words split by single hyphens, at most 64 characters (got "${value}")`,
    );
  }
  return value;
};

export const parseBugReportsEnabled = (raw: string | undefined): boolean => {
  const value = (raw ?? "").trim();
  if (value === "true") return true;
  if (value === "" || value === "false") return false;
  throw new Error(
    `BUG_REPORTS_ENABLED must be "true" or "false", got "${value}".`,
  );
};

// NOTE: fazer-ai/projects#1032, the template's switch (fullstack-master #331, docs/auth.md) with the template's
// default: on unless set to `false`. Off, every route that takes a password answers 403 and no screen offers
// one, which is the internal instance's setting (Google only). Strict: "flase" must not leave passwords on
// while the operator believes they are off.
export const parsePasswordLoginEnabled = (raw: string | undefined): boolean => {
  const value = (raw ?? "").trim();
  if (value === "" || value === "true") return true;
  if (value === "false") return false;
  throw new Error(
    `PASSWORD_LOGIN_ENABLED must be "true" or "false", got "${value}".`,
  );
};

// NOTE: fazer-ai/projects#1032, the house model (docs/auth.md, "Account verification"). How a password
// sign-up becomes a verified account: `email` proves the address with a code mailed to it before the account
// exists (needs a mail provider), `admin` creates a pending account that signs in nowhere until an
// administrator verifies it. Every account has to be verified to use the app. Required in production, with
// no default, so an install chooses; outside production an empty value is `admin`, so a development checkout
// boots with nothing set and no mail.
export type AccountVerification = "email" | "admin";

export const parseAccountVerification = (
  raw: string | undefined,
  nodeEnv: string,
): AccountVerification => {
  const value = (raw ?? "").trim();
  if (value === "email" || value === "admin") return value;
  if (value === "" && nodeEnv !== "production") return "admin";
  throw new Error(
    value === ""
      ? 'ACCOUNT_VERIFICATION must be set in production: "email" makes a password sign-up prove its address with a code mailed to it (needs a mail provider), "admin" creates a pending account that an administrator verifies in Admin > Users.'
      : `ACCOUNT_VERIFICATION must be "email" or "admin", got "${value}".`,
  );
};

// NOTE: fazer-ai/projects#1032 (docs/auth.md). The sign-in by a code mailed to the address (POST /auth/code),
// off unless set to `true`: off, both code routes answer 403 and no screen offers the code. Strict like
// PASSWORD_LOGIN_ENABLED, so "ture" never leaves the operator believing it is on. On, it needs a mail
// provider, which the boot checks.
export const parseEmailCodeLoginEnabled = (
  raw: string | undefined,
): boolean => {
  const value = (raw ?? "").trim();
  if (value === "true") return true;
  if (value === "" || value === "false") return false;
  throw new Error(
    `EMAIL_CODE_LOGIN_ENABLED must be "true" or "false", got "${value}".`,
  );
};

// NOTE: Domain entries are trimmed, lowercased, and have a leading "@" stripped
// by parseDomainList() before being matched against this pattern. Values like
// "foo", "example.", or entries containing slashes still fail fast at startup.
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

const parseDomainList = (
  raw: string | undefined,
  envName: string,
): string[] => {
  const values = (raw ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
    .filter(Boolean);

  for (const domain of values) {
    if (!DOMAIN_RE.test(domain)) {
      throw new Error(`Invalid domain "${domain}" in ${envName}`);
    }
  }

  return values;
};

// NOTE: the per-email allowlist, the exact-match sibling of parseDomainList.
// Entries are trimmed and lowercased; the local part is validated loosely (no
// spaces, no "@") and the domain part reuses DOMAIN_RE, so a typo fails at boot
// rather than silently never matching any sign-in.
const EMAIL_LOCAL_RE = /^[^\s@]+$/;

const parseEmailList = (raw: string | undefined, envName: string): string[] => {
  const values = (raw ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  for (const email of values) {
    const [local, domain, ...rest] = email.split("@");
    if (
      rest.length > 0 ||
      !local ||
      !EMAIL_LOCAL_RE.test(local) ||
      !domain ||
      !DOMAIN_RE.test(domain)
    ) {
      throw new Error(`Invalid email "${email}" in ${envName}`);
    }
  }

  return values;
};

// NOTE: `elysia-rate-limit` re-validates `max` on EVERY request and answers with the error response
// when it does not like the value, so a budget of 0, a negative one, or a typo does not fail at boot:
// the app comes up and then 429s every request in that bucket, forever. Measured: with
// STRICT_RATE_LIMIT_PER_MIN set to `0`, `-5` or `abc`, the FIRST login attempt gets a 429. Parsing
// here turns that into a boot failure that names the variable. `"0"` is truthy as a string, which is
// why the empty check is explicit rather than a `?:` on the raw value.

// NOTE: exported so the live pace's test can hold the client's reread ceiling against it
// (tests/client/lib/livePacer.test.ts); how it was sized is in docs/realtime.md.
export const DEFAULT_USER_RATE_LIMIT_PER_MIN = 720;

const parseBudget = (raw: string | undefined, name: string, fallback: number) =>
  parsePositiveInt(
    raw,
    name,
    fallback,
    "The rate limiter re-checks the budget on every request and answers with its error response when it is invalid, so this would boot the app and then return 429 to everything in that bucket.",
  );

// NOTE: a millisecond budget where 0 is meaningful (no drain at all). A typo must fail at boot, not
// turn into NaN, which `setTimeout` reads as 0 and a deadline reads as "already past".
const parseMs = (raw: string | undefined, name: string, fallback: number) => {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `${name} must be a whole number of milliseconds, 0 or more, got "${raw}".`,
    );
  }
  return value;
};

// NOTE: where the new-version notice reads the latest release (docs/self-hosting.md,
// fazer-ai/projects#739). Unset takes the edition's default (fazer-ai/projects#951: the hub in Free and
// Pro, nothing in the Cloud); empty, even explicit, turns the check off and no request leaves the
// server. Anything else must be an absolute http(s) URL, so a typo fails at boot by the variable's
// name instead of leaving the operator believing it checks.
export const parseUpdateCheckUrl = (
  raw: string | undefined,
  editionDefault = "",
): string => {
  const value = (raw ?? editionDefault).trim();
  if (value === "") return "";
  let protocol = "";
  try {
    protocol = new URL(value).protocol;
  } catch {}
  if (protocol !== "http:" && protocol !== "https:") {
    // NOTE: never the value: a private source may carry its credential in the URL, and this error
    // reaches the boot log before the config's own masking can (Codex r1 on #744).
    throw new Error(
      "UPDATE_CHECK_URL must be an absolute http(s) URL, or empty to turn the update check off.",
    );
  }
  return value;
};

// NOTE: fazer-ai/projects#861. The terms of use and the privacy policy the sign-up, login, /setup and
// About screens link to. Empty is no link, which is what a self-hosted install gets until its operator
// sets one. Anything else must be an absolute http(s) URL: the link opens from the sign-up page, so a
// typo, or a `javascript:` address, fails the boot by the variable's name instead.
export const parseLegalUrl = (
  raw: string | undefined,
  name: "TERMS_URL" | "PRIVACY_URL",
): string | null => {
  const value = (raw ?? "").trim();
  if (value === "") return null;
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {}
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new Error(
      `${name} must be an absolute http(s) URL, or empty for no link.`,
    );
  }
  // NOTE: the parsed address, not the value as written: `https:fazer.ai/termos` parses to
  // `https://fazer.ai/termos`, while the same string in an `href` resolves against the app's own
  // origin (Codex r1 on #862).
  return url.href;
};

// NOTE: fazer-ai/projects#887. The address the members of a suspended organization are told to write
// to. Empty is no address, and the notice then tells them to contact whoever runs the instance. A value
// that is not one e-mail address fails the boot by the variable's name: it reaches the page as a
// `mailto:` link, so the address is one plain mailbox: no character a URL reads (`?`, `#`, `%`, `&`,
// `/`), which would make the link's recipient differ from the address shown (Codex r2 on #895), and dots only
// between the parts of the local part (Codex r3).
const SUPPORT_EMAIL_RE =
  /^[A-Za-z0-9!$'*+=^_`{|}~-]+(?:\.[A-Za-z0-9!$'*+=^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export const parseSupportEmail = (raw: string | undefined): string | null => {
  const value = (raw ?? "").trim();
  if (value === "") return null;
  if (!SUPPORT_EMAIL_RE.test(value))
    throw new Error(
      "SUPPORT_EMAIL must be one e-mail address, or empty for none.",
    );
  return value;
};

// NOTE: SENTRY_DSN is the one switch for error reporting (docs/error-reporting.md). A value that is
// not a DSN (`<scheme>://<key>@<host>/<project>`) fails the boot: a typo would otherwise leave
// reporting silently off while the operator believes it is on.
// NOTE: the DSN grammar of the Sentry SDKs (DSN_REGEX in @sentry/core's utils/dsn), which both SDKs
// apply in `init`: the key is word characters only, so `https://pub-key@host/1` passes `new URL`
// and is still refused by the SDK, which then sends nothing.
const SENTRY_DSN_RE =
  /^(?:(\w+):)\/\/(?:(\w+)(?::(\w+)?)?@)((?:\[[:.%\w]+\]|[\w.-]+))(?::(\d+))?\/(.+)/;

const parseSentryDsn = (raw: string | undefined): string | null => {
  const dsn = (raw ?? "").trim();
  if (!dsn) return null;
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new Error(
      "SENTRY_DSN is not a URL. Copy the DSN from the project settings of Sentry, GlitchTip or Bugsink.",
    );
  }
  // NOTE: a legacy DSN carries a secret key after the public one (`https://<key>:<secret>@...`).
  // The browser gets the DSN over the public GET /api/auth/me, so a secret here would be handed to
  // anyone who asks; the SDKs need only the public key.
  if (url.password) {
    throw new Error(
      "SENTRY_DSN carries a secret key (https://<key>:<secret>@...). Use the DSN without it: the page receives this value, and the SDKs need only the public key.",
    );
  }
  if (
    !/^https?:$/.test(url.protocol) ||
    !SENTRY_DSN_RE.test(dsn) ||
    !/\/\d+$/.test(url.pathname)
  ) {
    throw new Error(
      "SENTRY_DSN must look like https://<key>@<host>/<project id>. Copy the DSN from the project settings of Sentry, GlitchTip or Bugsink.",
    );
  }
  return dsn;
};

const parseTrustProxy = (raw: string | undefined): boolean | "auto" => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "auto") return "auto";
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(
    `TRUST_PROXY must be "auto", "true" or "false", got "${raw}". It decides whether forwarded-for headers are believed when rate limiting, so an unrecognised value is not something to guess at.`,
  );
};

// NOTE: fazer-ai/projects#1188, from fullstack-master#802. TRUSTED_PROXY_HOPS counted proxies from the
// right of X-Forwarded-For; TRUSTED_PROXIES replaced it. An installation that only has the count keeps
// it: the client is still the entry that many from the right, so swapping the image changes nothing
// for it, and every boot logs a notice to move to the list. With TRUSTED_PROXIES set the count is
// ignored and the notice says which one counted, so a deployment can keep both while a rollback to an
// older image may still read it. Only a value that is not a positive whole number stops the boot.
export const resolveProxyHops = (
  hopsRaw: string | undefined,
  trustedRaw: string | undefined,
  trustProxy: boolean | "auto" = "auto",
): { legacyHops?: number; notice?: string } => {
  const value = (hopsRaw ?? "").trim();
  if (value === "") return {};
  const hops = parsePositiveInt(
    value,
    "TRUSTED_PROXY_HOPS",
    1,
    "It selects which X-Forwarded-For entry is believed to be the client, so an invalid value would silently change who shares a rate-limit bucket.",
  );
  const trusted = (trustedRaw ?? "").trim();
  // NOTE: #1221 (template #894). With TRUST_PROXY=false the header is never read (resolveClientIp
  // in src/api/lib/clientIp.ts), so neither setting picks anyone, and a notice naming one of them
  // would describe a configuration that is not in force.
  if (trustProxy === false) {
    const list =
      trusted === "" ? "TRUSTED_PROXIES" : `TRUSTED_PROXIES="${trusted}"`;
    return {
      notice: `TRUST_PROXY=false ignores X-Forwarded-For, so the client is the address of the connection, and neither TRUSTED_PROXY_HOPS="${value}" nor ${list} has any effect. Remove TRUSTED_PROXY_HOPS, or set TRUST_PROXY=auto when a proxy sits in front of the app. See docs/self-hosting.md, "The client's real IP".`,
    };
  }
  if (trusted !== "") {
    return {
      notice: `TRUSTED_PROXY_HOPS="${value}" is ignored: TRUSTED_PROXIES="${trusted}" decides which proxies are believed. Remove TRUSTED_PROXY_HOPS once rolling back to a version that reads it is no longer needed.`,
    };
  }
  return {
    legacyHops: hops,
    notice: `TRUSTED_PROXY_HOPS="${value}" still decides the client, ${hops} entr${hops === 1 ? "y" : "ies"} from the right of X-Forwarded-For, because TRUSTED_PROXIES is not set. Move to TRUSTED_PROXIES, which also works when the number of proxies changes. See docs/self-hosting.md, "The client's real IP".`,
  };
};

// NOTE: Off has to be said, not implied: a typo that silently read as "off" would stop every
// reminder and purge on a replica with nothing in the log to say why.
const parseJobsEnabled = (raw: string | undefined): boolean => {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "" || value === "true") return true;
  if (value === "false") return false;
  throw new Error(
    `JOBS_ENABLED must be "true" or "false", got "${raw}". It decides whether this process runs scheduled work at all.`,
  );
};

const parseJobsNumber = (
  raw: string | undefined,
  name: string,
  fallback: number,
) =>
  parsePositiveInt(
    raw,
    name,
    fallback,
    "The jobs runtime reads it on every tick, so an invalid value would stall or spin the queue instead of failing here.",
  );

const googleClientId = (GOOGLE_CLIENT_ID ?? "").trim();

// NOTE: the product name in transactional mail (the default sender's name, the footer, the logo's
// alt text). The same variable the About page reads, falling back to package.json.
// NOTE: fazer-ai/projects#1665 (docs/email.md, "Language"). What the server writes in when neither the reader's account nor
// the request says a language, and the time zone of the times it writes.
export const parseDefaultLocale = (raw: string | undefined): Locale => {
  const value = (raw ?? "").trim() || "en";
  if (isLocale(value)) return value;
  throw new Error(
    `DEFAULT_LOCALE must be one of ${LOCALES.join(", ")}, got "${value}".`,
  );
};

export const parseDefaultTimeZone = (raw: string | undefined): string => {
  const value = (raw ?? "").trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return value;
  } catch {
    throw new Error(
      `DEFAULT_TIME_ZONE must be an IANA time zone such as America/Sao_Paulo, got "${value}".`,
    );
  }
};

const appName = (BUN_PUBLIC_APP_NAME ?? "").trim() || packageInfo.name;

const proxyHops = resolveProxyHops(
  TRUSTED_PROXY_HOPS,
  TRUSTED_PROXIES,
  parseTrustProxy(TRUST_PROXY),
);

const config = {
  packageInfo: {
    name: packageInfo.name,
    version: packageInfo.version,
    // NOTE: Server-side only, for the OpenAPI `info.license` entry. The client never imports
    // `@/config` (it reads BUN_PUBLIC_* through `src/client/lib/env.ts`), so this does not put
    // another package.json field in the browser bundle.
    license: packageInfo.license,
  },
  port: PORT ? Number(PORT) : 3000,
  publicUrl: PUBLIC_URL || "http://localhost:3000",
  // NOTE: fazer-ai/projects#847 (docs/mcp.md, "Two addresses at once"). Other origins the OAuth of the
  // MCP answers as besides PUBLIC_URL, during a move from one address to another: discovery, the 401
  // pointers, the resources and the `iss` follow the host a request came on when it is listed here,
  // and the consent still runs on PUBLIC_URL. Nothing else reads it: mail, invites, passkeys, Google
  // and the CSP stay on PUBLIC_URL. Mutable on purpose, for the integration suite.
  publicUrlAliases: parseOriginList(
    PUBLIC_URL_ALIASES,
    "PUBLIC_URL_ALIASES",
    "https://projects.example.com",
  ),
  env: (NODE_ENV || "development") as "development" | "production",
  appName,
  logLevel: (LOG_LEVEL || "info") as LevelWithSilentOrString,
  jwtSecret: JWT_SECRET || "change-me-in-production",
  encryptionKey: ENCRYPTION_KEY || "change-me-in-production",
  corsOrigin: CORS_ORIGIN || "localhost:3000",
  // NOTE: fazer-ai/projects#987 (docs/api.md, "CORS for the browser"). The sites whose pages may call
  // `/api/v1` from a browser with a key: unset is the docs playground, empty is none. Mutable on
  // purpose, for the tests.
  apiCorsOrigins: parseApiCorsOrigins(API_CORS_ORIGINS),
  // NOTE: fazer-ai/projects#684 (docs/webhooks.md, "Addresses"). The receivers outside the public
  // internet the operator lets webhooks reach. Mutable on purpose, for the tests.
  webhookAllowedHosts: parseAllowedHosts(WEBHOOK_ALLOWED_HOSTS),
  databaseUrl: DATABASE_URL,
  // NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7). The owner role's connection, which
  // runs the migrations and the system client (`systemPrisma`): it bypasses row-level security, so it
  // serves only the closed list of paths that read across organizations. Unset, it is DATABASE_URL,
  // the one-role setup every install had before, where the app's own connection bypasses too.
  migrationDatabaseUrl: MIGRATION_DATABASE_URL || DATABASE_URL,
  // NOTE: the operator's explicit "I run without the second barrier" (section 7.1).
  rlsBypassAccepted: RLS_BYPASS_ACCEPTED === "true",
  // NOTE: pg pool ceiling per process. Postgres' own max_connections is shared by
  // every replica plus whatever else talks to the database, so this needs to be
  // (max_connections - headroom) / replicas, not a number picked in isolation.
  databasePoolMax: DATABASE_POOL_MAX ? Number(DATABASE_POOL_MAX) : 10,
  // NOTE: fazer-ai/projects#779. How long any statement waits for a row or an advisory lock, set as the
  // session default of every connection of both pools (the app's and the system client's). An
  // interactive transaction sets its own, below its timeout (`lockTimeoutFor`, #769); this bounds
  // everything else: a lone operation, a bare statement outside an organization, the system client.
  // Without it a lone write whose foreign key waits on an organization's row held `FOR UPDATE` waited
  // for the whole hold, past the server's 30 s idle timeout. 20 s answers a request before that
  // timeout and stays above the 5 s an interactive transaction holds a row by default; a job that hits
  // it gets 55P03, a transient error, and is retried.
  databaseLockTimeoutMs: parsePositiveInt(
    DATABASE_LOCK_TIMEOUT_MS,
    "DATABASE_LOCK_TIMEOUT_MS",
    20_000,
    "It bounds how long a statement waits for a lock; 0 would mean waiting forever.",
  ),
  // NOTE: graceful shutdown on SIGTERM (src/api/lib/shutdown.ts, docs/self-hosting.md). For `drainMs` the
  // process keeps serving while the readiness probe answers 503, so a proxy routing on health takes it
  // out of rotation (it must outlast the healthcheck's interval times its retries); then the listener
  // closes and requests in flight get up to `timeoutMs` to finish. The sum, plus 2 s to release the
  // pool, must stay under the platform's stop timeout: 20 s by default, against the 30 s of
  // deploy/compose.yaml (Docker's own default is 10 s).
  shutdown: {
    drainMs: parseMs(SHUTDOWN_DRAIN_MS, "SHUTDOWN_DRAIN_MS", 8000),
    timeoutMs: parseMs(SHUTDOWN_TIMEOUT_MS, "SHUTDOWN_TIMEOUT_MS", 10000),
  },
  // NOTE: Whether to believe X-Forwarded-For when keying the rate limiters. "auto" (the default)
  // believes it only when the request arrived from an address in TRUSTED_PROXIES (the private ranges
  // unless set), which is what a local reverse proxy looks like and what a request straight off the
  // internet cannot fake.
  // See src/api/lib/clientIp.ts for why neither explicit value is a safe default here.
  trustProxy: parseTrustProxy(TRUST_PROXY),
  // NOTE: fazer-ai/projects#1188. The proxies whose X-Forwarded-For entries are believed, as addresses
  // and CIDRs (TRUSTED_PROXIES, default `private`). The client is the first entry from the right outside
  // this list, so it holds however many proxies there are. See src/api/lib/clientIp.ts.
  trustedProxies: parseTrustedProxies(TRUSTED_PROXIES),
  // NOTE: fazer-ai/projects#1188. Set only while TRUSTED_PROXY_HOPS is the one setting; see resolveProxyHops.
  legacyProxyHops: proxyHops.legacyHops,
  proxyHopsNotice: proxyHops.notice,
  rateLimit: {
    // NOTE: per IP, per minute, for /api. The default is a runaway guard, not a
    // throttle: a single SPA page load fires several requests, and every user
    // behind one office NAT or corporate proxy shares an IP, so a tight value
    // here locks out a whole floor. Lower it only with a real reason.
    perMin: parseBudget(RATE_LIMIT_PER_MIN, "RATE_LIMIT_PER_MIN", 300),
    // A second, tighter budget layered ON TOP of the one above for the credential
    // endpoint (POST /auth/google, which also takes the setup token). Keyed by IP like the global one, so it
    // bounds one source rather than one account: a speed bump against guessing,
    // not brute-force protection. Must stay below `perMin`, see the check below.
    strictPerMin: parseBudget(
      STRICT_RATE_LIMIT_PER_MIN,
      "STRICT_RATE_LIMIT_PER_MIN",
      10,
    ),
    // NOTE: Static assets get their own, looser bucket. Not an env var (nobody has needed to tune
    // it), but it lives here rather than in the middleware so the collision check below can see all
    // four budgets at once — that is the only place the value is load-bearing beyond its size.
    staticPerMin: 1000,
    // NOTE: Per API KEY, per minute. A request authenticated by a valid key leaves the per-IP
    // bucket (an office full of agents behind one NAT would otherwise starve each other, and the
    // per-IP budget is sized for browsers) and is counted against its own key instead. An invalid
    // token buys nothing: it stays on the IP budget.
    apiKeyPerMin: parseBudget(
      API_KEY_RATE_LIMIT_PER_MIN,
      "API_KEY_RATE_LIMIT_PER_MIN",
      600,
    ),
    // NOTE: Per IP, per minute, counting every request that CARRIES a Bearer token, whether or not
    // the token turns out to be real. It exists because deciding the two budgets above requires
    // hashing the token and asking the database whose key it is, and that lookup happened before
    // any budget was consulted: measured with an IP budget of 2, eight requests to /api/health
    // answered six 429s and still ran eight key lookups, so a throttled caller could keep a
    // connection busy indefinitely. Sized well ABOVE the per-key budget on purpose: it is an abuse
    // ceiling on unauthenticated database work, not a second meter on legitimate agents. Several
    // valid keys behind one egress IP share it, so raise it there, the same way as RATE_LIMIT_PER_MIN.
    apiKeyVerifyPerMin: parseBudget(
      API_KEY_VERIFY_RATE_LIMIT_PER_MIN,
      "API_KEY_VERIFY_RATE_LIMIT_PER_MIN",
      1200,
    ),
    // NOTE: Per signed-in PERSON, per minute (fazer-ai/projects#300). A request whose session cookie
    // verifies (signature and expiry) leaves the per-IP bucket and is counted against its own
    // person, so the people behind one office NAT or carrier IP stop sharing `perMin`. A forged or
    // expired cookie buys nothing: it stays on the IP budget. The default is the busiest person
    // measured plus headroom, see docs/realtime.md ("The per-person budget").
    userPerMin: parseBudget(
      USER_RATE_LIMIT_PER_MIN,
      "USER_RATE_LIMIT_PER_MIN",
      DEFAULT_USER_RATE_LIMIT_PER_MIN,
    ),
  },
  // NOTE: The in-process job queue (src/api/features/core/jobs, docs/jobs.md). Every replica runs a
  // tick; `FOR UPDATE SKIP LOCKED` is what keeps two of them from running the same job.
  jobs: {
    enabled: parseJobsEnabled(JOBS_ENABLED),
    tickMs: parseJobsNumber(JOBS_TICK_MS, "JOBS_TICK_MS", 1000),
    batch: parseJobsNumber(JOBS_BATCH, "JOBS_BATCH", 10),
    // NOTE: How many handlers of one batch run at once. Each may hold a pool connection, so it stays
    // well below DATABASE_POOL_MAX: the HTTP requests share that pool.
    concurrency: parseJobsNumber(JOBS_CONCURRENCY, "JOBS_CONCURRENCY", 4),
    // NOTE: A claim older than this is presumed dead (the process that held it crashed or hung) and
    // the reaper hands the job back. Longer than any handler is expected to run: a live handler past
    // it runs beside the next claim, and only the CAS keeps its late result out.
    claimTtlMs: parseJobsNumber(
      JOBS_CLAIM_TTL_MS,
      "JOBS_CLAIM_TTL_MS",
      300_000,
    ),
  },
  // NOTE: the origins allowed to show the app in an iframe besides its own (the collab). Empty keeps
  // `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`; set, the CSP lists them and the
  // X-Frame-Options header is dropped, since it cannot name another origin. See src/api/lib/csp.ts.
  frameAncestors: parseFrameAncestors(FRAME_ANCESTORS),
  googleClientId,
  googleOAuthEnabled: googleClientId.length > 0,
  // NOTE: fazer-ai/projects#239. With the secret, sign-in uses the authorization code flow, which is
  // what reaches `userinfo` for the picture an ID token may leave out; without it, the ID-token button
  // as before. Server only: never in a response (`/auth/me` says which flow, never the value).
  // Mutable on purpose, like `jobs.enabled`: the integration suite turns the code flow on and off.
  googleClientSecret: (GOOGLE_CLIENT_SECRET ?? "").trim(),
  // NOTE: Google's endpoints, overridable so the integration suite can point the sign-in at a local
  // fake (token exchange, userinfo and the keys that sign the ID token). Never set in production.
  google: {
    tokenUrl: GOOGLE_TOKEN_URL?.trim() || "https://oauth2.googleapis.com/token",
    userinfoUrl:
      GOOGLE_USERINFO_URL?.trim() ||
      "https://openidconnect.googleapis.com/v1/userinfo",
    jwksUrl:
      GOOGLE_JWKS_URL?.trim() || "https://www.googleapis.com/oauth2/v3/certs",
  },
  mcp: {
    // NOTE: RFC 7591 Dynamic Client Registration for the MCP server's OAuth (fazer-ai/projects#190).
    // On by default because no MCP client we know of falls back when the authorization server does
    // not advertise it: Claude Code and Codex both abort before the sign-in screen. Registration
    // grants nothing by itself (the person's consent and role decide), see docs/mcp.md.
    dcrEnabled: MCP_DCR_ENABLED !== "false",
  },
  agentPlugin: {
    // NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The slug names the marketplace, the plugin
    // and the bundled MCP server; derived from the public URL's host unless set, and permanent once
    // people install it (Claude Code keys `enabledPlugins` by it).
    slug: parsePluginSlug(PLUGIN_SLUG, PUBLIC_URL || "http://localhost:3000"),
    // NOTE: where the synthesized bare repo is cached; empty is the system temp dir. It is rebuilt
    // on demand, so losing it costs one build.
    gitCacheDir: PLUGIN_GIT_CACHE_DIR?.trim() || "",
    gitHttpBackendPath: PLUGIN_GIT_HTTP_BACKEND_PATH?.trim() || "",
  },
  bugReports: {
    // NOTE: off, the /api/v1/bug-reports and /api/admin/bug-report* routes answer 404, the bug_report_*
    // MCP tools leave tools/list, and the menu item, the Settings tab and the Admin sections are not
    // rendered (docs/bug-reports.md). Read on every request, so a test can flip it.
    enabled: parseBugReportsEnabled(BUG_REPORTS_ENABLED),
  },
  allowedSignupDomains: parseDomainList(
    ALLOWED_SIGNUP_DOMAINS,
    "ALLOWED_SIGNUP_DOMAINS",
  ),
  // NOTE: per-email allowlist, UNIONED with ALLOWED_SIGNUP_DOMAINS: an email may
  // sign up if its domain is allowed OR the address itself is listed. That opens
  // a whole domain and still admits a couple of outside addresses (one gmail.com
  // account, say) without opening all of gmail.com. Both empty = open, the
  // default.
  allowedSignupEmails: parseEmailList(
    ALLOWED_SIGNUP_EMAILS,
    "ALLOWED_SIGNUP_EMAILS",
  ),
  adminSignupDomains: parseDomainList(
    ADMIN_SIGNUP_DOMAINS,
    "ADMIN_SIGNUP_DOMAINS",
  ),
  // NOTE: per-email auto-promotion to ADMIN, unioned with ADMIN_SIGNUP_DOMAINS
  // and gated on email_verified exactly like it. The same threat model applies:
  // controlling an address is not the same as being entitled to ADMIN.
  adminSignupEmails: parseEmailList(ADMIN_SIGNUP_EMAILS, "ADMIN_SIGNUP_EMAILS"),
  // NOTE: Public registration is opt-in. When disabled (the default), a
  // first-time Google sign-in is refused; existing users keep logging in. The
  // first admin is created through /setup (or named with `bun set-admin`).
  signupEnabled: SIGNUP_ENABLED === "true",
  // NOTE: fazer-ai/projects#1032 (docs/auth.md). On by default; off, every route that takes a password
  // answers 403 and no screen offers one. Stored passwords and TOTP secrets are kept. Mutable on purpose,
  // like `signupEnabled`: the tests of the off state flip it around themselves.
  passwordLoginEnabled: parsePasswordLoginEnabled(PASSWORD_LOGIN_ENABLED),
  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). How a password sign-up is
  // verified: a mailed code (`email`) or an administrator (`admin`). Mutable on purpose, for the tests of
  // both sign-ups.
  accountVerification: parseAccountVerification(
    ACCOUNT_VERIFICATION,
    NODE_ENV || "development",
  ),
  // NOTE: fazer-ai/projects#1032 (docs/auth.md). The sign-in by a code mailed to the address, off by
  // default. Mutable on purpose, like `passwordLoginEnabled`: the tests of both states flip it.
  emailCodeLoginEnabled: parseEmailCodeLoginEnabled(EMAIL_CODE_LOGIN_ENABLED),
  defaultLocale: parseDefaultLocale(DEFAULT_LOCALE),
  defaultTimeZone: parseDefaultTimeZone(DEFAULT_TIME_ZONE),
  // NOTE: When true (the default), the first-run /setup flow requires the token
  // printed in the server log. Disable only on trusted networks.
  setupTokenRequired: SETUP_TOKEN_REQUIRED !== "false",
  // NOTE: fazer-ai/projects#644 and #651. `single`: every new account joins organization 1. `multi`:
  // a new account creates its own, and anyone signed in creates more. Mutable, so a test switches it.
  organizationsMode: parseOrganizationsMode(
    ORGANIZATIONS_MODE,
  ) as OrganizationsMode,
  // NOTE: fazer-ai/projects#694. The installation's own limits, read by `entitlementsOf` when there are
  // no plans (src/api/features/plans/). Mutable on purpose, like `attachments`: a test lowers them.
  limits: parseLimitsConfig({
    AGENTS_PER_PERSON_MAX,
    ATTACHMENTS_ORG_MAX_BYTES,
    AGENT_REQUESTS_PER_MIN_PER_PERSON,
  }),
  // NOTE: Mutable on purpose, like `jobs.enabled`: the integration suite turns the feature off (null) and
  // shortens the URL lifetime to watch a link die.
  attachments: parseAttachmentsConfig(
    {
      enabled: ATTACHMENTS_ENABLED,
      endpoint: ATTACHMENTS_S3_ENDPOINT,
      bucket: ATTACHMENTS_S3_BUCKET,
      accessKeyId: ATTACHMENTS_S3_ACCESS_KEY_ID,
      secretAccessKey: ATTACHMENTS_S3_SECRET_ACCESS_KEY,
      region: ATTACHMENTS_S3_REGION,
      maxBytes: ATTACHMENTS_MAX_BYTES,
      inlineMaxBytes: ATTACHMENTS_INLINE_MAX_BYTES,
      urlTtlSeconds: ATTACHMENTS_URL_TTL_SECONDS,
    },
    NODE_ENV === "production",
  ) as AttachmentsConfig | null,
  // NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The forges whose file links open inside a
  // task, read with each viewer's own connected account. Mutable on purpose, like `attachments`: the
  // integration suite points it at fake forges.
  forges: parseForgesConfig(process.env),
  // NOTE: fazer-ai/projects#677 (docs/portability.md 3.3). Where an export is spooled, and, on an
  // instance with no bucket, where its zip is kept. Mutable on purpose, for the integration suite.
  exports: {
    dir: (EXPORTS_DIR ?? "").trim() || "./data/exports",
  },
  // NOTE: fazer-ai/projects#966 (docs/portability.md section 8). The bounds of one import run: a plan over
  // either is refused with the number before anything is written. Mutable, like `exports.dir`: a test
  // lowers them.
  imports: {
    maxTasks: parsePositiveInt(
      IMPORT_MAX_TASKS,
      "IMPORT_MAX_TASKS",
      50_000,
      "It bounds the tasks one import run may write; 0 would refuse every archive.",
    ),
    maxArchiveBytes: parsePositiveInt(
      IMPORT_MAX_ARCHIVE_BYTES,
      "IMPORT_MAX_ARCHIVE_BYTES",
      5 * 1024 ** 3,
      "It bounds the size of the archive one import run reads; 0 would refuse every archive.",
    ),
  },
  // NOTE: transactional mail (src/api/lib/mail, docs/email.md). Every misconfiguration fails here by
  // the variable's name. Mutable on purpose, like `jobs.enabled`: a test flips the provider and the
  // transport is rebuilt on the next send.
  mail: parseMailConfig(
    {
      MAIL_PROVIDER,
      MAIL_FROM,
      MAIL_REPLY_TO,
      RESEND_API_KEY,
      SMTP_HOST,
      SMTP_PORT,
      SMTP_SECURE,
      SMTP_USER,
      SMTP_PASSWORD,
    },
    NODE_ENV || "development",
    appName,
  ) as MailConfig,
  // NOTE: Web Push (fazer-ai/projects#705, docs/notifications.md). Null with no VAPID key: the channel
  // is off and hidden. Mutable on purpose, like `mail`: a test turns it on with keys of its own.
  push: parsePushConfig({
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY,
    VAPID_SUBJECT,
    WEB_PUSH_ENDPOINT_HOSTS,
  }) as PushConfig | null,
  // NOTE: the operator's notice that a newer version of the server is out (docs/self-hosting.md).
  // `url` empty = off, which is what the Cloud runs: it updates its own servers. The answer is cached
  // for `ttlMs` (1 h by default), retried sooner after a failure; only an operator's page asks, so an
  // instance nobody operates sends nothing.
  updateCheck: {
    url: parseUpdateCheckUrl(UPDATE_CHECK_URL, UPDATE_CHECK_DEFAULT_URL),
    // NOTE: the version a build was stamped with, the one the About page shows (build.ts). The
    // checker compares it when it is a release number, and package.json's otherwise (a git sha).
    stampedVersion: (BUN_PUBLIC_APP_VERSION ?? "").trim(),
    ttlMs: parsePositiveInt(
      UPDATE_CHECK_TTL_MS,
      "UPDATE_CHECK_TTL_MS",
      3_600_000,
      "It is how long the latest version read from UPDATE_CHECK_URL is reused before asking again.",
    ),
  },
  // NOTE: fazer-ai/projects#861. Public links, carried by `/auth/me` to every screen, signed in or not.
  legal: {
    termsUrl: parseLegalUrl(TERMS_URL, "TERMS_URL"),
    privacyUrl: parseLegalUrl(PRIVACY_URL, "PRIVACY_URL"),
  },
  // NOTE: fazer-ai/projects#887. Carried by `/auth/me` to the suspension notice.
  supportEmail: parseSupportEmail(SUPPORT_EMAIL),
  pwa: {
    // NOTE: The kill switch for the service worker, see docs/pwa.md. Off, /sw.js answers a
    // passthrough worker that deletes this app's caches and takes over every open tab, so a bad
    // worker is retired by flipping an env var and restarting, with no new build.
    serviceWorker: PWA_SERVICE_WORKER !== "false",
  },
  errorReporting: {
    // NOTE: null leaves reporting off: nothing is loaded, nothing leaves the server or the page.
    dsn: parseSentryDsn(SENTRY_DSN),
    // NOTE: the release workflow stamps package.json with the tag before building, so every
    // event says which version raised it.
    release: `${packageInfo.name}@${packageInfo.version}`,
    environment: (SENTRY_ENVIRONMENT ?? "").trim() || NODE_ENV || "development",
  },
};

// NOTE: fazer-ai/projects#1032, as the template's #331. With passwords off, Google is the only way in left
// (a passkey is added with a password or Google), the first-run setup included.
const waysInWithoutPassword = [
  // NOTE: each with the variables that turn it on, for the boot's refusal.
  { on: config.googleOAuthEnabled, needs: "GOOGLE_CLIENT_ID" },
];
if (
  !config.passwordLoginEnabled &&
  !waysInWithoutPassword.some((way) => way.on)
) {
  throw new Error(
    `PASSWORD_LOGIN_ENABLED=false needs ${waysInWithoutPassword.map((way) => way.needs).join(" or ")}: without a password or another way in, nobody can sign in or finish the first-run setup.`,
  );
}

// NOTE: fazer-ai/projects#1032. A sign-up that must prove its address by a mailed code cannot start with no
// mail provider, so the configuration that asks for it is refused rather than leaving sign-ups dead.
if (config.accountVerification === "email" && !config.mail.enabled) {
  throw new Error(
    "ACCOUNT_VERIFICATION=email needs a mail provider (RESEND_API_KEY, SMTP_HOST or MAIL_PROVIDER): the sign-up mails a code to the address. Configure mail, or set ACCOUNT_VERIFICATION=admin to have an administrator verify each new account.",
  );
}

// NOTE: fazer-ai/projects#1032. The code is mailed, so the sign-in by code cannot work with no mail
// provider, and the configuration that asks for it is refused rather than offering a dead button.
if (config.emailCodeLoginEnabled && !config.mail.enabled) {
  throw new Error(
    "EMAIL_CODE_LOGIN_ENABLED=true needs a mail provider (RESEND_API_KEY, SMTP_HOST or MAIL_PROVIDER): the sign-in code is mailed to the address. Configure mail, or leave EMAIL_CODE_LOGIN_ENABLED unset.",
  );
}

// NOTE: ADMIN_SIGNUP_DOMAINS auto-promotes only via paths that already pass the
// ALLOWED_SIGNUP_DOMAINS gate (Google first-time sign-in). When both lists are
// set, an admin domain outside the allowlist can never fire and the misconfig
// is silent. Fail fast at boot instead.
if (
  config.allowedSignupDomains.length > 0 &&
  config.adminSignupDomains.length > 0
) {
  const allowedSet = new Set(config.allowedSignupDomains);
  for (const domain of config.adminSignupDomains) {
    if (!allowedSet.has(domain)) {
      throw new Error(
        `ADMIN_SIGNUP_DOMAINS contains "${domain}" which is not in ALLOWED_SIGNUP_DOMAINS`,
      );
    }
  }
}

// NOTE: the same guard for the per-email admin list. An admin email can only
// ever fire if it also passes the sign-up allow gate (the union of domains and
// emails). With both allow-lists empty the gate is open, so any admin email is
// reachable; otherwise the address must be in ALLOWED_SIGNUP_EMAILS or its
// domain in ALLOWED_SIGNUP_DOMAINS, or the promotion is dead config.
if (config.adminSignupEmails.length > 0) {
  const allowGateOpen =
    config.allowedSignupDomains.length === 0 &&
    config.allowedSignupEmails.length === 0;
  if (!allowGateOpen) {
    const allowedEmailSet = new Set(config.allowedSignupEmails);
    const allowedDomainSet = new Set(config.allowedSignupDomains);
    for (const email of config.adminSignupEmails) {
      const domain = email.split("@")[1] ?? "";
      if (!allowedEmailSet.has(email) && !allowedDomainSet.has(domain)) {
        throw new Error(
          `ADMIN_SIGNUP_EMAILS contains "${email}" which is not allowed by ALLOWED_SIGNUP_EMAILS or ALLOWED_SIGNUP_DOMAINS`,
        );
      }
    }
  }
}

// NOTE: `elysia-rate-limit` registers itself as an Elysia plugin named "elysia-rate-limit" seeded
// with `max:duration:scoping`, so ANY TWO of the six limiters mounted in src/app.ts that share
// those values are DEDUPLICATED and the later one silently never mounts. Measured on 4.6.2: with two
// at max=2, the bucket guarded by the second served 5 of 5 requests, with nothing logged. All six
// share a duration and a scoping, so the budgets are the only thing keeping them apart and they have
// to be pairwise distinct. The failure is not symmetric either: whichever limiter loses is the ONLY
// one counting its traffic (the global limiter skips static and key-authenticated requests; the
// strict one is the tighter half of the credential budget; the per-key one is the only thing
// metering agents, the per-person one the only thing metering signed-in browsers), so a collision does not tighten anything, it removes a bucket.
const budgets = [
  ["RATE_LIMIT_PER_MIN", config.rateLimit.perMin],
  ["STRICT_RATE_LIMIT_PER_MIN", config.rateLimit.strictPerMin],
  ["the static asset budget", config.rateLimit.staticPerMin],
  ["API_KEY_RATE_LIMIT_PER_MIN", config.rateLimit.apiKeyPerMin],
  ["API_KEY_VERIFY_RATE_LIMIT_PER_MIN", config.rateLimit.apiKeyVerifyPerMin],
  ["USER_RATE_LIMIT_PER_MIN", config.rateLimit.userPerMin],
] as const;
for (const [nameA, valueA] of budgets) {
  for (const [nameB, valueB] of budgets) {
    if (nameA < nameB && valueA === valueB) {
      throw new Error(
        `${nameA} and ${nameB} are both ${valueA}. elysia-rate-limit seeds its plugin with max:duration:scoping, so two limiters sharing a budget are deduplicated by Elysia and one of them silently never mounts, leaving its traffic unlimited. Give them different values.`,
      );
    }
  }
}

// Beyond the collision above, a strict budget that is not BELOW the global one is meaningless: the
// global limiter fronts the same requests and would always trip first.
if (config.rateLimit.strictPerMin > config.rateLimit.perMin) {
  throw new Error(
    `STRICT_RATE_LIMIT_PER_MIN (${config.rateLimit.strictPerMin}) must be below RATE_LIMIT_PER_MIN (${config.rateLimit.perMin}): the credential endpoints are counted by BOTH limiters, so a strict budget above the global one never applies.`,
  );
}

refuseOwnOrigins(
  config.apiCorsOrigins,
  config.publicUrl,
  config.publicUrlAliases,
);

if (config.env === "production") {
  if (config.jwtSecret === "change-me-in-production") {
    throw new Error(
      "⚠️  JWT_SECRET must be set in production to something other than the default.",
    );
  }
  if (config.encryptionKey === "change-me-in-production") {
    throw new Error(
      "⚠️  ENCRYPTION_KEY must be set in production to something other than the default.",
    );
  }
}

export default config;
