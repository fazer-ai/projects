import type { helmet } from "elysia-helmet";

type HelmetOptions = NonNullable<Parameters<typeof helmet>[0]>;

export interface SecurityHeaderOptions {
  directives: Record<string, string[]>;
  reportOnly: boolean;
  googleOAuthEnabled: boolean;
  // NOTE: FRAME_ANCESTORS, parsed. The same list `buildCspDirectives` put in `frame-ancestors`.
  frameAncestors: string[];
}

// NOTE: The options `src/app.ts` hands `elysia-helmet`, kept apart from the app so the browser test
// (`layout-tests/frame-ancestors.test.ts`) serves a page with exactly these headers.
export function securityHeaderOptions(
  opts: SecurityHeaderOptions,
): HelmetOptions {
  return {
    contentSecurityPolicy: {
      directives: opts.directives,
      // NOTE: In dev, run CSP in Report-Only so violations surface in the
      // browser console without blocking. Catches third-party-integration
      // CSP issues (Google Fonts, OAuth, analytics) at `bun dev` time
      // instead of after a deploy to staging/prod.
      reportOnly: opts.reportOnly,
    },
    // NOTE: GSI's "Continue with Google" button opens a cross-origin popup
    // and relies on window.opener.postMessage to deliver the credential.
    // The helmet default of Cross-Origin-Opener-Policy: same-origin nulls
    // window.opener in that popup, breaking the flow with "Cannot read
    // properties of null (reading 'postMessage')". We relax to
    // same-origin-allow-popups only when GSI is enabled, keeping the
    // stricter default for projects that do not use Google Sign-In.
    // https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid
    ...(opts.googleOAuthEnabled && {
      crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    }),
    // NOTE: fazer-ai/projects#837. `elysia-helmet` 3.1.0 writes Origin-Agent-Cluster's `?1` under this
    // header's name, over whatever policy is set here, so that one is off (browsers key agent clusters
    // by origin without it). `cross-origin` is what the invalid value amounted to, so nothing that loads
    // stops loading: an icon or a stylesheet another origin takes from here (a CDN's copy included).
    // What is private takes the session cookie, which another site's request does not carry.
    crossOriginResourcePolicy: { policy: "cross-origin" },
    originAgentCluster: false,
    // NOTE: X-Frame-Options takes DENY or SAMEORIGIN and nothing else, so with another origin
    // allowed to frame the app it would block that origin in every browser that still reads it
    // alongside the CSP. Dropped then: every current browser enforces `frame-ancestors` and ignores
    // X-Frame-Options when both are present. Without FRAME_ANCESTORS it stays SAMEORIGIN.
    ...(opts.frameAncestors.length > 0 && { xFrameOptions: false }),
  };
}
