import logger from "@/api/lib/logger";
import config from "@/config";
import { isUpdateAvailable, isVersion } from "./semver";

// NOTE: ported from bunfire (fazer-ai/bunfire#542), which took the version half of agents-master's
// src/modules/updates/ (the hub's announcements stay there). The source is one URL answering `{ latestVersion, releaseUrl? }` (the
// fazer.ai hub, a static JSON file, whatever a derived product publishes). Empty, the check is off
// and nothing leaves the server. Nothing about a person is ever sent: the request carries no query,
// no cookie and no body, only what the URL itself says.

const FETCH_TIMEOUT_MS = 5_000;
// NOTE: after a failure the check is retried sooner than the normal TTL, so a source that comes back
// is noticed within minutes; capped by the TTL so a short TTL (tests, a verification) stays short.
const FAILURE_TTL_MS = 5 * 60_000;
// NOTE: the answer is two short strings. A source that streams megabytes is not one we read.
const MAX_BODY_BYTES = 64 * 1024;

export interface UpdateStatus {
  enabled: boolean;
  available: boolean;
  currentVersion: string;
  latestVersion: string | null;
  releaseUrl: string | null;
}

interface Latest {
  latestVersion: string;
  releaseUrl: string | null;
}

export interface UpdateCheckerOptions {
  url: string;
  ttlMs: number;
  currentVersion: string;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

// NOTE: reads at most `max` bytes of the body and cancels the stream past that, so a source that
// sends no Content-Length, lies in it or compresses a huge answer never makes the server buffer it.
async function readCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > max) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "invalid";
  }
}

export function createUpdateChecker(options: UpdateCheckerOptions) {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const failureTtlMs = Math.min(FAILURE_TTL_MS, options.ttlMs);

  let cache: { at: number; ttl: number } | null = null;
  // NOTE: the last answer that parsed. A failure keeps it, so an outage of the source neither
  // invents a notice nor takes back one that was true a moment ago.
  let lastGood: Latest | null = null;
  // NOTE: single flight: the operators' tabs polling together after the TTL share one request.
  let inFlight: Promise<void> | null = null;

  const status = (): UpdateStatus => ({
    enabled: true,
    available: isUpdateAvailable(
      options.currentVersion,
      lastGood?.latestVersion ?? null,
    ),
    currentVersion: options.currentVersion,
    latestVersion: lastGood?.latestVersion ?? null,
    releaseUrl: lastGood?.releaseUrl ?? null,
  });

  // NOTE: null on ANY failure (network, timeout, non-2xx, oversized or malformed body); never throws.
  async function fetchLatest(): Promise<Latest | null> {
    const origin = originOf(options.url);
    try {
      const res = await doFetch(options.url, {
        headers: { Accept: "application/json" },
        redirect: "follow",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        logger.warn({ origin, status: res.status }, "update check: non-2xx");
        return null;
      }
      const text = await readCapped(res, MAX_BODY_BYTES);
      if (text === null) {
        logger.warn({ origin }, "update check: answer too large");
        return null;
      }
      const data: unknown = JSON.parse(text);
      const latestVersion =
        typeof data === "object" && data !== null
          ? (data as Record<string, unknown>).latestVersion
          : undefined;
      if (typeof latestVersion !== "string" || !isVersion(latestVersion)) {
        logger.warn({ origin }, "update check: no valid latestVersion");
        return null;
      }
      return {
        latestVersion: latestVersion.trim().replace(/^v/i, ""),
        releaseUrl: safeHttpUrl((data as Record<string, unknown>).releaseUrl),
      };
    } catch (error) {
      // NOTE: never the error itself: Bun puts the full request URL in a fetch error (`path`), and a
      // private source may carry its credential in the URL. The origin, the name and the code say
      // enough to tell a timeout from a refused connection.
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String((error as { code: unknown }).code)
          : undefined;
      logger.warn(
        {
          origin,
          reason: error instanceof Error ? error.name : typeof error,
          code,
        },
        "update check: request failed",
      );
      return null;
    }
  }

  async function refresh(): Promise<void> {
    const latest = await fetchLatest();
    if (latest) lastGood = latest;
    cache = { at: now(), ttl: latest ? options.ttlMs : failureTtlMs };
  }

  return {
    async get(): Promise<UpdateStatus> {
      if (!options.url) {
        return {
          enabled: false,
          available: false,
          currentVersion: options.currentVersion,
          latestVersion: null,
          releaseUrl: null,
        };
      }
      if (cache && now() - cache.at < cache.ttl) return status();
      if (!inFlight) {
        inFlight = refresh().finally(() => {
          inFlight = null;
        });
      }
      await inFlight;
      return status();
    },
    reset(): void {
      cache = null;
      lastGood = null;
      inFlight = null;
    },
  };
}

// NOTE: the version this server says it runs is the one the About page shows: the stamp of the build
// (BUN_PUBLIC_APP_VERSION, build.ts) when it is a release number, otherwise package.json's, which the
// release workflow stamps with the tag. A stamp that is a git sha is no version to compare. Without
// this the banner could tell an operator "this instance runs v0.0.0" next to an About page saying
// 1.0.0, and announce a release the server already runs (verifier on #744).
// NOTE: a stamp counts only as a full release number (`1.2.3`, `v1.2.3`, a pre-release or build
// suffix allowed): a short git sha made only of digits (`1234567`) would otherwise read as major
// 1234567 and silence every real release (Codex r4 on #744).
const RELEASE_STAMP = /^v?\d+\.\d+\.\d+(?:[-+].*)?$/i;

export function runningVersion(
  stamped: string,
  packageVersion: string,
): string {
  const value = stamped.trim();
  return (
    RELEASE_STAMP.test(value) && isVersion(value) ? value : packageVersion
  ).replace(/^v/i, "");
}

const checker = createUpdateChecker({
  url: config.updateCheck.url,
  ttlMs: config.updateCheck.ttlMs,
  currentVersion: runningVersion(
    config.updateCheck.stampedVersion,
    config.packageInfo.version,
  ),
});

export const getUpdateStatus = () => checker.get();
