import { join } from "node:path";
import { GOOGLE_PICTURE_ORIGINS } from "@/api/features/core/principals/avatar";
import config from "@/config";

const DIST_HTML = join(process.cwd(), "dist", "index.html");
const PUBLIC_HTML = join(process.cwd(), "public", "index.html");
const INLINE_SCRIPT_RE = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
const GSI_ORIGIN = "https://accounts.google.com";
// NOTE: fazer-ai/projects#208. img-src takes GOOGLE_PICTURE_ORIGINS, where the `picture` claim of a
// Google ID token points; the app hotlinks it as the person's avatar. Not gated on GOOGLE_CLIENT_ID
// like GSI: the pictures stored while sign-in was on still render after it is turned off.

export function extractInlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(INLINE_SCRIPT_RE)) {
    const content = match[1] ?? "";
    if (!content.trim()) continue;
    const digest = new Bun.CryptoHasher("sha256")
      .update(content)
      .digest("base64");
    hashes.push(`'sha256-${digest}'`);
  }
  return hashes;
}

async function loadInlineScriptHashes(): Promise<string[]> {
  const htmlPath = config.env === "production" ? DIST_HTML : PUBLIC_HTML;
  try {
    return extractInlineScriptHashes(await Bun.file(htmlPath).text());
  } catch (err) {
    if (config.env === "production") {
      throw new Error(
        `CSP: could not read ${htmlPath} to compute inline script hashes (${
          err instanceof Error ? err.message : String(err)
        }). Run \`bun run build\` before starting the server in production.`,
      );
    }
    return [];
  }
}

function getCdnOrigin(): string | null {
  if (!config.cdnUrl) return null;
  let cdnOrigin: string;
  try {
    cdnOrigin = new URL(config.cdnUrl).origin;
  } catch {
    if (config.env === "production") {
      throw new Error(
        `CSP: invalid CDN_URL "${config.cdnUrl}". Expected an absolute URL so CSP can allow the CDN origin.`,
      );
    }
    return null;
  }
  // NOTE: Normalize both sides via URL so a trailing slash or path in
  // PUBLIC_URL does not cause a false mismatch against the CDN origin.
  let publicOrigin: string;
  try {
    publicOrigin = new URL(config.publicUrl).origin;
  } catch {
    return cdnOrigin;
  }
  return cdnOrigin === publicOrigin ? null : cdnOrigin;
}

export interface CspBuildOptions {
  inlineScriptHashes: string[];
  cdnOrigin: string | null;
  googleOAuthEnabled: boolean;
  isDev: boolean;
  // NOTE: The attachments bucket's origin (fazer-ai/projects#210), when the feature is on: the browser
  // PUTs a file straight to it, loads an image preview from the redirect to it, and frames a PDF from
  // a link signed inline on it (fazer-ai/projects#268), and plays an audio or a video from one
  // (fazer-ai/projects#294).
  attachmentsOrigin?: string | null;
  // NOTE: FRAME_ANCESTORS, already parsed to bare origins (`parseFrameAncestors`): who besides the
  // app itself may frame it (the collab). Empty or left out is `'self'` alone, helmet's default.
  frameAncestors?: string[];
  // NOTE: where the browser sends error events (docs/error-reporting.md); null when reporting is off.
  errorReportingOrigin?: string | null;
}

export function buildCspDirectives(
  opts: CspBuildOptions,
): Record<string, string[]> {
  const cdn = opts.cdnOrigin ? [opts.cdnOrigin] : [];
  const gsi = opts.googleOAuthEnabled ? [GSI_ORIGIN] : [];
  const bucket = opts.attachmentsOrigin ? [opts.attachmentsOrigin] : [];
  // NOTE: In dev, allow 'unsafe-inline'/'unsafe-eval' in script-src so the
  // Bun dev server's injected runtime scripts (visibility/unref pings, HMR)
  // do not fire false-positive CSP violations on every page load. Hashes
  // still pin scripts strictly in production.
  const devScriptUnsafe = opts.isDev
    ? ["'unsafe-inline'", "'unsafe-eval'"]
    : [];
  return {
    scriptSrc: [
      "'self'",
      ...devScriptUnsafe,
      ...opts.inlineScriptHashes,
      ...cdn,
      ...gsi,
    ],
    styleSrc: ["'self'", "'unsafe-inline'", ...cdn, ...gsi],
    // NOTE: `blob:` for a picture the browser holds and never sent anywhere: the profile photo
    // picked for the crop is drawn from an object URL (fazer-ai/projects#208, part 2). Only this
    // document can mint one of its own, and an `<img>` runs no script.
    imgSrc: [
      "'self'",
      "data:",
      "blob:",
      ...cdn,
      ...GOOGLE_PICTURE_ORIGINS,
      ...bucket,
    ],
    fontSrc: ["'self'", "data:", ...cdn],
    // NOTE: Same-origin WebSocket upgrades (`ws:` in dev, `wss:` in prod)
    // are covered by `'self'` per CSP3 in all evergreen browsers.
    connectSrc: [
      "'self'",
      ...cdn,
      ...gsi,
      ...bucket,
      ...(opts.errorReportingOrigin ? [opts.errorReportingOrigin] : []),
    ],
    // NOTE: The bucket's exact origin and nothing wider, for the PDF viewer's frame (#268). Never
    // 'self': the app's origin never serves an uploaded file inline as a document.
    frameSrc: gsi.length + bucket.length > 0 ? [...gsi, ...bucket] : ["'none'"],
    // NOTE: The viewer's audio and video, streamed from the bucket's exact origin (#294). Left out with
    // no bucket, where `default-src 'self'` already covers it.
    ...(bucket.length > 0 ? { mediaSrc: ["'self'", ...bucket] } : {}),
    // NOTE: Never the CDN for either. build.ts pins the manifest link back to the app origin,
    // since a cross-origin manifest voids its start_url and scope, and a service worker must be
    // same-origin to control the app at all. See docs/pwa.md.
    manifestSrc: ["'self'"],
    workerSrc: ["'self'"],
    frameAncestors: ["'self'", ...(opts.frameAncestors ?? [])],
  };
}

const inlineScriptHashes = await loadInlineScriptHashes();
const cdnOrigin = getCdnOrigin();

export const cspDirectives = buildCspDirectives({
  inlineScriptHashes,
  cdnOrigin,
  attachmentsOrigin: config.attachments
    ? new URL(config.attachments.endpoint).origin
    : null,
  googleOAuthEnabled: config.googleOAuthEnabled,
  isDev: config.env !== "production",
  frameAncestors: config.frameAncestors,
  errorReportingOrigin: config.errorReporting.dsn
    ? new URL(config.errorReporting.dsn).origin
    : null,
});
