import { parsePositiveInt } from "@/shared/positive-int";

// NOTE: fazer-ai/projects#210. The attachments settings, parsed from the environment with nothing
// else: no app config, no side effect on import. `src/config.ts` builds `config.attachments` with
// it, and a CLI that only has DATABASE_URL and the ATTACHMENTS_S3_* variables parses its own with `attachmentsSettingsFromEnv` without evaluating the app's config, which
// refuses to load in production without its secrets (Codex r12 on #234).

export interface AttachmentsConfig {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  maxBytes: number;
  inlineMaxBytes: number;
  urlTtlSeconds: number;
}

// NOTE: fazer-ai/projects#800. Decimal, like the plan quotas and the sizes the app writes.
const MB = 1_000_000;

// NOTE: the defaults, in one place: the parsed settings fall back to them, and so does the answer of
// `attachmentLimits()` while the feature is off (attachments.storage.ts), so the two cannot drift.
export const ATTACHMENT_DEFAULTS = {
  maxBytes: 100 * MB,
  inlineMaxBytes: 5 * MB,
  urlTtlSeconds: 300,
} as const;

// NOTE: Task attachments in a private S3-compatible bucket (Cloudflare R2 in production,
// fazer-ai/projects#210, docs/attachments.md). Off without the four S3 variables, and the app boots and
// works without them (the routes answer 503 and the panel says so). Some of the four but not all is a
// typo, not a choice, so it refuses to boot naming what is missing. `ATTACHMENTS_S3_REGION` is `auto`
// for R2. The limits: 100 MB per file (the same default in every edition), 5 MB for the MCP tool that carries the bytes in the call itself,
// and five minutes of life for a presigned URL, which is a bearer token.
export function parseAttachmentsConfig(env: {
  endpoint?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  region?: string;
  maxBytes?: string;
  inlineMaxBytes?: string;
  urlTtlSeconds?: string;
}): AttachmentsConfig | null {
  const required = {
    ATTACHMENTS_S3_ENDPOINT: (env.endpoint ?? "").trim(),
    ATTACHMENTS_S3_BUCKET: (env.bucket ?? "").trim(),
    ATTACHMENTS_S3_ACCESS_KEY_ID: (env.accessKeyId ?? "").trim(),
    ATTACHMENTS_S3_SECRET_ACCESS_KEY: (env.secretAccessKey ?? "").trim(),
  };
  const missing = Object.entries(required)
    .filter(([, value]) => value === "")
    .map(([name]) => name);
  if (missing.length === Object.keys(required).length) return null;
  if (missing.length > 0) {
    throw new Error(
      `Attachments need all four S3 variables, and ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} empty. Set every one of them, or none to run without attachments.`,
    );
  }
  try {
    const url = new URL(required.ATTACHMENTS_S3_ENDPOINT);
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new Error();
  } catch {
    throw new Error(
      `ATTACHMENTS_S3_ENDPOINT must be an http(s) URL, got "${required.ATTACHMENTS_S3_ENDPOINT}".`,
    );
  }
  const limit = (raw: string | undefined, name: string, fallback: number) =>
    parsePositiveInt(
      raw,
      name,
      fallback,
      "It bounds what a caller may upload or how long a download link lives, so an invalid value is not something to guess at.",
    );
  const maxBytes = limit(
    env.maxBytes,
    "ATTACHMENTS_MAX_BYTES",
    ATTACHMENT_DEFAULTS.maxBytes,
  );
  const inlineMaxBytes = limit(
    env.inlineMaxBytes,
    "ATTACHMENTS_INLINE_MAX_BYTES",
    ATTACHMENT_DEFAULTS.inlineMaxBytes,
  );
  if (inlineMaxBytes > maxBytes) {
    throw new Error(
      `ATTACHMENTS_INLINE_MAX_BYTES (${inlineMaxBytes}) must not be above ATTACHMENTS_MAX_BYTES (${maxBytes}).`,
    );
  }
  return {
    endpoint: required.ATTACHMENTS_S3_ENDPOINT.replace(/\/+$/, ""),
    bucket: required.ATTACHMENTS_S3_BUCKET,
    accessKeyId: required.ATTACHMENTS_S3_ACCESS_KEY_ID,
    secretAccessKey: required.ATTACHMENTS_S3_SECRET_ACCESS_KEY,
    region: (env.region ?? "").trim() || "auto",
    maxBytes,
    inlineMaxBytes,
    urlTtlSeconds: limit(
      env.urlTtlSeconds,
      "ATTACHMENTS_URL_TTL_SECONDS",
      ATTACHMENT_DEFAULTS.urlTtlSeconds,
    ),
  };
}

export function attachmentsSettingsFromEnv(
  env: Record<string, string | undefined> = process.env,
): AttachmentsConfig | null {
  return parseAttachmentsConfig({
    endpoint: env.ATTACHMENTS_S3_ENDPOINT,
    bucket: env.ATTACHMENTS_S3_BUCKET,
    accessKeyId: env.ATTACHMENTS_S3_ACCESS_KEY_ID,
    secretAccessKey: env.ATTACHMENTS_S3_SECRET_ACCESS_KEY,
    region: env.ATTACHMENTS_S3_REGION,
    maxBytes: env.ATTACHMENTS_MAX_BYTES,
    inlineMaxBytes: env.ATTACHMENTS_INLINE_MAX_BYTES,
    urlTtlSeconds: env.ATTACHMENTS_URL_TTL_SECONDS,
  });
}
