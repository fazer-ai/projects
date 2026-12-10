import { describe, expect, test } from "bun:test";
import { GOOGLE_PICTURE_ORIGINS } from "@/api/features/core/principals/avatar";
import { buildCspDirectives, extractInlineScriptHashes } from "@/api/lib/csp";

const sha256b64 = (content: string) =>
  new Bun.CryptoHasher("sha256").update(content).digest("base64");

describe("extractInlineScriptHashes", () => {
  test("hashes a single inline script", () => {
    const content = "console.log(1);";
    const hashes = extractInlineScriptHashes(`<script>${content}</script>`);
    expect(hashes).toEqual([`'sha256-${sha256b64(content)}'`]);
  });

  test("skips external scripts with src attribute", () => {
    const html = `<script src="x.js"></script><script>inline</script>`;
    const hashes = extractInlineScriptHashes(html);
    expect(hashes).toEqual([`'sha256-${sha256b64("inline")}'`]);
  });

  test("skips empty or whitespace-only scripts", () => {
    const html = `<script></script><script>   </script><script>real</script>`;
    const hashes = extractInlineScriptHashes(html);
    expect(hashes).toEqual([`'sha256-${sha256b64("real")}'`]);
  });

  test("emits distinct hashes for multiple distinct scripts", () => {
    const html = `<script>a()</script><script>b()</script>`;
    const hashes = extractInlineScriptHashes(html);
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  test("handles scripts with attributes other than src", () => {
    const content = "noop";
    const html = `<script type="module" nonce="x">${content}</script>`;
    const hashes = extractInlineScriptHashes(html);
    expect(hashes).toEqual([`'sha256-${sha256b64(content)}'`]);
  });

  test("hash matches exact content (no trimming, case-sensitive)", () => {
    const content = "\n  let X = 1;\n";
    const hashes = extractInlineScriptHashes(`<script>${content}</script>`);
    expect(hashes[0]).toBe(`'sha256-${sha256b64(content)}'`);
  });
});

const baseOpts = {
  inlineScriptHashes: [] as string[],
  cdnOrigin: null as string | null,
  googleOAuthEnabled: false,
  isDev: false,
};

describe("buildCspDirectives", () => {
  test("the attachments bucket is allowed for the upload (connect-src), the previews (img-src) and the PDF viewer's frame (frame-src), and nowhere else", () => {
    const origin = "https://acc.r2.cloudflarestorage.com";
    const d = buildCspDirectives({ ...baseOpts, attachmentsOrigin: origin });
    expect(d.connectSrc).toContain(origin);
    expect(d.imgSrc).toContain(origin);
    // NOTE: fazer-ai/projects#268. The PDF renders in a frame on the bucket's origin, so frame-src
    // takes that origin exactly: never a wildcard, never 'self' (the app's origin never serves a
    // file inline as a document), and never script-src or object-src.
    expect(d.frameSrc).toEqual([origin]);
    for (const directive of [
      d.scriptSrc,
      d.styleSrc,
      d.fontSrc,
      d.manifestSrc,
      d.workerSrc,
    ]) {
      expect(directive).not.toContain(origin);
    }
    for (const directive of Object.values(d)) {
      expect(directive.some((source) => source.includes("*"))).toBe(false);
    }
    expect(d.objectSrc).toBeUndefined();
    const off = buildCspDirectives({ ...baseOpts, attachmentsOrigin: null });
    expect(off.connectSrc).toEqual(["'self'"]);
    expect(off.imgSrc).toEqual(buildCspDirectives(baseOpts).imgSrc);
    expect(off.imgSrc).not.toContain(origin);
    expect(off.frameSrc).toEqual(["'none'"]);
  });

  test("#294: media-src takes the bucket's exact origin for audio and video, and nothing wider; without a bucket it is not set", () => {
    const origin = "https://acc.r2.cloudflarestorage.com";
    const d = buildCspDirectives({ ...baseOpts, attachmentsOrigin: origin });
    expect(d.mediaSrc).toEqual(["'self'", origin]);
    expect(d.scriptSrc).not.toContain(origin);
    for (const directive of Object.values(d)) {
      expect(directive.some((source) => source.includes("*"))).toBe(false);
    }
    const off = buildCspDirectives({ ...baseOpts, attachmentsOrigin: null });
    expect(off.mediaSrc).toBeUndefined();
  });

  test("with Google sign-in on, the frame allows GSI and the bucket, and only them", () => {
    const origin = "http://127.0.0.1:9000";
    const d = buildCspDirectives({
      ...baseOpts,
      googleOAuthEnabled: true,
      attachmentsOrigin: origin,
    });
    expect(d.frameSrc).toEqual(["https://accounts.google.com", origin]);
    expect(d.scriptSrc).not.toContain(origin);
  });

  test("baseline without hashes or CDN uses only self/data:", () => {
    const d = buildCspDirectives(baseOpts);
    expect(d.scriptSrc).toEqual(["'self'"]);
    expect(d.styleSrc).toEqual(["'self'", "'unsafe-inline'"]);
    expect(d.imgSrc).toEqual([
      "'self'",
      "data:",
      "blob:",
      "https://lh3.googleusercontent.com",
      "https://lh4.googleusercontent.com",
      "https://lh5.googleusercontent.com",
      "https://lh6.googleusercontent.com",
    ]);
    expect(d.fontSrc).toEqual(["'self'", "data:"]);
    expect(d.connectSrc).toEqual(["'self'"]);
    expect(d.frameSrc).toEqual(["'none'"]);
  });

  // NOTE: a cross-origin manifest voids its start_url and scope, and a service worker can only
  // control its own origin, so neither directive may ever name the CDN. See docs/pwa.md.
  test("manifest and worker stay on the app origin, CDN or not", () => {
    for (const cdnOrigin of [null, "https://cdn.example.com"]) {
      const d = buildCspDirectives({ ...baseOpts, cdnOrigin });
      expect(d.manifestSrc).toEqual(["'self'"]);
      expect(d.workerSrc).toEqual(["'self'"]);
    }
  });

  test("inline script hashes appear only in scriptSrc", () => {
    const d = buildCspDirectives({
      ...baseOpts,
      inlineScriptHashes: ["'sha256-abc'", "'sha256-def'"],
    });
    expect(d.scriptSrc).toEqual(["'self'", "'sha256-abc'", "'sha256-def'"]);
    expect(d.styleSrc).not.toContain("'sha256-abc'");
    expect(d.imgSrc).not.toContain("'sha256-abc'");
  });

  test("CDN origin is added to every asset-loading directive", () => {
    const d = buildCspDirectives({
      ...baseOpts,
      cdnOrigin: "https://cdn.example.com",
    });
    // NOTE: Regression guard for the original omission in styleSrc/fontSrc —
    // build.ts applies publicPath to every bundled asset (JS/CSS/fonts), so
    // each directive that governs an asset load must allow the CDN origin.
    expect(d.scriptSrc).toContain("https://cdn.example.com");
    expect(d.styleSrc).toContain("https://cdn.example.com");
    expect(d.imgSrc).toContain("https://cdn.example.com");
    expect(d.fontSrc).toContain("https://cdn.example.com");
    expect(d.connectSrc).toContain("https://cdn.example.com");
  });

  test("hashes and CDN compose without interfering", () => {
    const d = buildCspDirectives({
      ...baseOpts,
      inlineScriptHashes: ["'sha256-x'"],
      cdnOrigin: "https://cdn.example.com",
    });
    expect(d.scriptSrc).toEqual([
      "'self'",
      "'sha256-x'",
      "https://cdn.example.com",
    ]);
  });

  test("dev mode adds 'unsafe-inline' and 'unsafe-eval' to script-src", () => {
    // NOTE: The Bun dev server injects runtime scripts (visibility/unref
    // pings) into the served HTML whose hash is not knowable from disk.
    // Without these unsafe directives in dev, every page load would
    // generate a false-positive CSP violation.
    const d = buildCspDirectives({ ...baseOpts, isDev: true });
    expect(d.scriptSrc).toContain("'unsafe-inline'");
    expect(d.scriptSrc).toContain("'unsafe-eval'");
  });

  test("prod mode does NOT include 'unsafe-inline'/'unsafe-eval' in script-src", () => {
    const d = buildCspDirectives({ ...baseOpts, isDev: false });
    expect(d.scriptSrc).not.toContain("'unsafe-inline'");
    expect(d.scriptSrc).not.toContain("'unsafe-eval'");
  });

  test("googleOAuthEnabled adds GSI origin to script/style/connect/frame", () => {
    const d = buildCspDirectives({ ...baseOpts, googleOAuthEnabled: true });
    expect(d.scriptSrc).toContain("https://accounts.google.com");
    expect(d.styleSrc).toContain("https://accounts.google.com");
    expect(d.connectSrc).toContain("https://accounts.google.com");
    expect(d.frameSrc).toEqual(["https://accounts.google.com"]);
    // NOTE: GSI does not load images/fonts; keep those directives lean.
    expect(d.imgSrc).not.toContain("https://accounts.google.com");
    expect(d.fontSrc).not.toContain("https://accounts.google.com");
  });

  // NOTE: fazer-ai/projects#208. A person's avatar is their Google picture, hotlinked; with Google
  // sign-in off the pictures already stored must still render, so the origin is not gated on it.
  // The claim is lh3 most of the time, but Google serves pictures from lh4 to lh6 too.
  // NOTE: Codex r1 on #386. The crop dialog draws the picked photo from an object URL; enforced
  // without `blob:`, the image never loads and Save never enables. Only img-src takes it.
  test("img-src allows blob: for the photo being cropped, and no other directive does", () => {
    for (const isDev of [false, true]) {
      const d = buildCspDirectives({
        ...baseOpts,
        isDev,
        attachmentsOrigin: "https://bucket.example.com",
      });
      expect(d.imgSrc).toContain("blob:");
      for (const [name, sources] of Object.entries(d)) {
        if (name !== "imgSrc") expect(sources).not.toContain("blob:");
      }
    }
  });

  test("img-src allows every host a stored Google picture can be on, with or without Google sign-in", () => {
    for (const googleOAuthEnabled of [true, false]) {
      const d = buildCspDirectives({ ...baseOpts, googleOAuthEnabled });
      expect(d.imgSrc).toEqual(expect.arrayContaining(GOOGLE_PICTURE_ORIGINS));
      expect(d.imgSrc).toContain("https://lh5.googleusercontent.com");
    }
  });

  test("googleOAuth disabled keeps frame-src as 'none'", () => {
    const d = buildCspDirectives({ ...baseOpts, googleOAuthEnabled: false });
    expect(d.frameSrc).toEqual(["'none'"]);
  });
});

// NOTE: This is the test that was missing. `public/index.css` shipped two
// @font-face rules pointing at fonts.gstatic.com while font-src allowed only
// 'self' and data:, so in production the browser refused both files and the app
// silently fell back to system fonts — visible only in the console of a
// deployed instance, which is why it survived from the template into every
// project derived from it. The rule below states the invariant rather than the
// one broken URL: every font a first-party file asks for must be reachable
// under the production font-src.
describe("declared fonts against the production font-src", () => {
  const FONT_FACE_RE = /@font-face\s*\{([\s\S]*?)\}/g;
  const URL_RE = /url\(\s*["']?([^"')]+)["']?\s*\)/g;

  const declaredFontUrls = async () => {
    const urls: Array<{ file: string; url: string }> = [];
    for (const file of ["public/index.html", "public/index.css"]) {
      const source = await Bun.file(file).text();
      for (const block of source.matchAll(FONT_FACE_RE)) {
        for (const found of (block[1] ?? "").matchAll(URL_RE)) {
          const url = found[1];
          if (url) urls.push({ file, url });
        }
      }
    }
    return urls;
  };

  // A first-party path ("/assets/…", "./x.woff2") is covered by 'self'; an
  // absolute URL needs its own origin listed; a data: URI needs "data:".
  const requirementFor = (url: string) => {
    if (url.startsWith("data:")) return "data:";
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return new URL(url).origin;
    return "'self'";
  };

  test("every declared @font-face URL is allowed by font-src", async () => {
    const urls = await declaredFontUrls();
    // Guard against the extraction silently matching nothing and passing.
    expect(urls.length).toBeGreaterThan(0);

    const fontSrc = buildCspDirectives({
      ...baseOpts,
      cdnOrigin: "https://cdn.example.com",
    }).fontSrc;

    for (const { file, url } of urls) {
      const needed = requirementFor(url);
      expect(
        `${file} → ${url} needs ${needed}: ${fontSrc?.includes(needed)}`,
      ).toBe(`${file} → ${url} needs ${needed}: true`);
    }
  });
});

describe("buildCspDirectives error reporting origin", () => {
  const base = {
    inlineScriptHashes: [],
    cdnOrigin: null,
    googleOAuthEnabled: false,
    isDev: false,
  };

  test("lets the page send to the DSN's origin when reporting is on", () => {
    const d = buildCspDirectives({
      ...base,
      errorReportingOrigin: "https://errors.example:8443",
    });
    expect(d.connectSrc).toEqual(["'self'", "https://errors.example:8443"]);
  });

  test("adds nothing when reporting is off", () => {
    expect(
      buildCspDirectives({ ...base, errorReportingOrigin: null }).connectSrc,
    ).toEqual(["'self'"]);
  });
});
