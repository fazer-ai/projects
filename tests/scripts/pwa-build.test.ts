import { describe, expect, test } from "bun:test";
import {
  APP_MANIFEST_PATH,
  BUILD_ID_META,
  type BuiltFile,
  buildPrecacheManifest,
  computeBuildId,
  pinManifestToAppOrigin,
  SHELL_URL,
  stampBuildId,
  versionManifestIcons,
} from "@/../scripts/lib/pwa-build";
import { BUILD_ID_META as PAGE_BUILD_ID_META } from "@/client/sw/navigation";

const file = (path: string, content = path): BuiltFile => ({
  path,
  content: new TextEncoder().encode(content),
});

describe("pinManifestToAppOrigin", () => {
  test("points a CDN manifest link back at the app's fixed path", () => {
    const html =
      '<head><link rel="manifest" href="https://cdn.example.com/manifest-hsyv6gpn.webmanifest" /></head>';
    const pinned = pinManifestToAppOrigin(html);
    expect(pinned.bundledHref).toBe(
      "https://cdn.example.com/manifest-hsyv6gpn.webmanifest",
    );
    expect(pinned.html).toContain(
      `<link rel="manifest" href="${APP_MANIFEST_PATH}" />`,
    );
    expect(pinned.html).not.toContain("cdn.example.com");
  });

  test("leaves every other link alone", () => {
    const html =
      '<link rel="icon" href="/favicon-abcdefgh.png" /><link rel="manifest" href="/manifest-abcdefgh.webmanifest" /><link rel="apple-touch-icon" href="https://cdn.example.com/apple-touch-icon-abcdefgh.png" />';
    const { html: pinned } = pinManifestToAppOrigin(html);
    expect(pinned).toContain('href="/favicon-abcdefgh.png"');
    expect(pinned).toContain(
      'href="https://cdn.example.com/apple-touch-icon-abcdefgh.png"',
    );
  });

  test("reports a document without a manifest link", () => {
    expect(pinManifestToAppOrigin("<head></head>").bundledHref).toBeNull();
  });
});

describe("buildPrecacheManifest", () => {
  const files = [
    file("index.html", "<html>v1</html>"),
    file("index-ftrvqnks.js"),
    file("index-10jpp5wf.css"),
    file("favicon-dark-kqzj48tr.png"),
    file("assets/fonts/inter-variable.woff2", "font bytes"),
    file("assets/logo.png", "logo bytes"),
    file("sw.js"),
    file("manifest.webmanifest"),
    file("apple-touch-icon-w0f9gn0h.png"),
    file("assets/pwa/icon-512.png"),
    file("index-ftrvqnks.js.map"),
  ];

  test("serves the shell from the app origin and everything else from the CDN", () => {
    const urls = buildPrecacheManifest(files, "https://cdn.example.com/").map(
      (entry) => entry.url,
    );
    expect(urls).toContain(SHELL_URL);
    expect(urls).toContain("https://cdn.example.com/index-ftrvqnks.js");
    expect(urls).toContain(
      "https://cdn.example.com/assets/fonts/inter-variable.woff2",
    );
  });

  test("uses root-relative URLs without a CDN", () => {
    const urls = buildPrecacheManifest(files, undefined).map((e) => e.url);
    expect(urls).toContain("/index-ftrvqnks.js");
    expect(urls).toContain("/assets/logo.png");
  });

  // NOTE: the worker, the manifest and install icons are fetched outside the page and must come
  // fresh from the network; a source map is never loaded by a user.
  test("leaves out what the offline app never loads", () => {
    const urls = buildPrecacheManifest(files, undefined).map((e) => e.url);
    for (const absent of [
      "/sw.js",
      "/manifest.webmanifest",
      "/apple-touch-icon-w0f9gn0h.png",
      "/assets/pwa/icon-512.png",
      "/index-ftrvqnks.js.map",
    ]) {
      expect(urls).not.toContain(absent);
    }
  });

  test("a hashed bundle is its own revision; anything else carries a content hash", () => {
    const byUrl = new Map(
      buildPrecacheManifest(files, undefined).map((e) => [e.url, e.revision]),
    );
    expect(byUrl.get("/index-ftrvqnks.js")).toBeNull();
    expect(byUrl.get(SHELL_URL)).toMatch(/^[0-9a-f]{16}$/);
    expect(byUrl.get("/assets/logo.png")).toMatch(/^[0-9a-f]{16}$/);
  });

  // NOTE: Workbox fetches a null-revision entry with `cache: "default"`, reusing the copy the page
  // loaded without CORS, and the install fails on it (measured against a cross-origin CDN).
  test("every entry carries a revision when served from a CDN", () => {
    for (const entry of buildPrecacheManifest(
      files,
      "https://cdn.example.com",
    )) {
      expect(entry.revision).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  // NOTE: fazer-ai/projects#304, the holdout verifier on #324. The highlighter's worker loads when a
  // code block or file first needs colors; precaching it downloaded it on the sign-in page.
  test("the highlighter's worker is not precached, with or without a CDN", () => {
    for (const cdn of [undefined, "https://cdn.example.com"]) {
      expect(
        buildPrecacheManifest([file("highlight-worker-6wdq7mzk.js")], cdn),
      ).toEqual([]);
    }
  });

  // NOTE: the page imports it only when SENTRY_DSN is set; precached, every worker install would
  // download it, reporting on or off (docs/error-reporting.md).
  test("leaves out the error-reporting SDK, with or without a CDN", () => {
    for (const cdn of [undefined, "https://cdn.example.com"]) {
      expect(
        buildPrecacheManifest([file("error-reporting-hc4fcfnt.js")], cdn),
      ).toEqual([]);
    }
  });

  // NOTE: public/assets/ is copied verbatim, so a name that looks hashed is not proof, the same
  // exception static-cache.ts makes. Without a revision an edited font would never be refetched.
  test("a hashed-looking name under assets/ still gets a revision", () => {
    const [entry] = buildPrecacheManifest(
      [file("assets/fonts/jetbrains-mono-variable.woff2")],
      undefined,
    );
    expect(entry?.revision).toMatch(/^[0-9a-f]{16}$/);
  });

  test("a changed document changes its revision", () => {
    const revision = (html: string) =>
      buildPrecacheManifest([file("index.html", html)], undefined)[0]?.revision;
    expect(revision("<html>v1</html>")).not.toBe(revision("<html>v2</html>"));
  });
});

describe("computeBuildId", () => {
  const build = [
    file("index.html", "<html>v1</html>"),
    file("index-ftrvqnks.js"),
    file("assets/logo.png", "logo bytes"),
  ];

  test("the same output always names the same build", () => {
    expect(computeBuildId([...build].reverse())).toBe(computeBuildId(build));
  });

  // NOTE: a deploy that changes only the document (a title, an inline script) or only a public
  // asset is still a new build, or the page on the old one would adopt the new worker silently.
  test("a change to any precached file is a new build", () => {
    const id = computeBuildId(build);
    expect(
      computeBuildId([
        file("index.html", "<html>v2</html>"),
        ...build.slice(1),
      ]),
    ).not.toBe(id);
    expect(
      computeBuildId([
        ...build.slice(0, 2),
        file("assets/logo.png", "new logo"),
      ]),
    ).not.toBe(id);
  });

  test("files the worker does not precache do not change it", () => {
    expect(
      computeBuildId([...build, file("sw.js"), file("index-ftrvqnks.js.map")]),
    ).toBe(computeBuildId(build));
  });
});

describe("stampBuildId", () => {
  test("puts the id in the document head under the name the page reads", () => {
    const html = stampBuildId(
      "<html><head><title>x</title></head></html>",
      "abc123",
    );
    expect(html).toContain(`<meta name="${BUILD_ID_META}" content="abc123" />`);
    expect(html.indexOf("abc123")).toBeLessThan(html.indexOf("</head>"));
    expect(BUILD_ID_META).toBe(PAGE_BUILD_ID_META);
  });

  test("refuses a document with no head to stamp", () => {
    expect(() => stampBuildId("<html></html>", "abc123")).toThrow();
  });
});

describe("versionManifestIcons", () => {
  const manifest = JSON.stringify({
    name: "app",
    icons: [
      { src: "/assets/pwa/icon-512.png", sizes: "512x512" },
      { src: "https://cdn.example.com/elsewhere.png", sizes: "64x64" },
    ],
    shortcuts: [{ name: "New", icons: [{ src: "/assets/pwa/new.png" }] }],
  });
  const files: Record<string, string> = {
    "assets/pwa/icon-512.png": "icon",
    "assets/pwa/new.png": "shortcut",
  };
  const read = (path: string) =>
    path in files ? new TextEncoder().encode(files[path]) : null;
  const srcs = (out: string) => {
    const parsed = JSON.parse(out) as {
      icons: { src: string }[];
      shortcuts?: { icons: { src: string }[] }[];
    };
    return [
      ...parsed.icons.map((icon) => icon.src),
      ...(parsed.shortcuts ?? []).flatMap((shortcut) =>
        shortcut.icons.map((icon) => icon.src),
      ),
    ];
  };

  test("names each same-origin icon by its bytes and leaves the rest of the manifest alone", () => {
    const out = versionManifestIcons(manifest, read);
    const [icon, external, shortcut] = srcs(out);
    expect(icon).toMatch(/^\/assets\/pwa\/icon-512\.png\?v=[0-9a-f]{8}$/);
    expect(shortcut).toMatch(/^\/assets\/pwa\/new\.png\?v=[0-9a-f]{8}$/);
    expect(external).toBe("https://cdn.example.com/elsewhere.png");
    expect(JSON.parse(out).name).toBe("app");
  });

  test("a changed icon gets a new URL, an unchanged one keeps its URL", () => {
    const before = srcs(versionManifestIcons(manifest, read));
    files["assets/pwa/icon-512.png"] = "redrawn";
    const after = srcs(versionManifestIcons(manifest, read));
    expect(after[0]).not.toBe(before[0]);
    expect(after[2]).toBe(before[2]);
    files["assets/pwa/icon-512.png"] = "icon";
  });

  test("an icon the build does not have fails instead of shipping a 404", () => {
    expect(() => versionManifestIcons(manifest, () => null)).toThrow(
      /\/assets\/pwa\/icon-512\.png/,
    );
  });

  test("the template's own manifest versions cleanly against public/", async () => {
    const text = await Bun.file("public/manifest.webmanifest").text();
    const listed = (JSON.parse(text) as { icons: { src: string }[] }).icons;
    const bytes = new Map<string, Uint8Array>();
    for (const { src } of listed) {
      bytes.set(src.slice(1), await Bun.file(`public${src}`).bytes());
    }
    const out = versionManifestIcons(text, (path) => bytes.get(path) ?? null);
    expect(srcs(out).every((src) => /\?v=[0-9a-f]{8}$/.test(src))).toBe(true);
  });
});
