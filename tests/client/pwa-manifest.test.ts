import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { THEME_COLORS } from "@/client/lib/themeColor";

// NOTE: The static half of installability (docs/pwa.md): what Chromium requires before it offers
// to install (name, start_url, display, a 192 and a 512 icon), what iOS reads instead, and the
// colors the OS paints around the app, held to the stylesheet they mirror.

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

const manifest = (await Bun.file("public/manifest.webmanifest").json()) as {
  id: string;
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
  prefer_related_applications?: boolean;
};
const html = await Bun.file("public/index.html").text();
const css = await Bun.file("public/index.css").text();

// NOTE: /assets/... is served from public/assets/ in dev and from its verbatim copy in dist/.
const publicPath = (src: string) => join("public", src.replace(/^\.?\//, ""));

// NOTE: width and height sit at fixed offsets of a PNG's IHDR chunk, so no decoder is needed.
async function pngSize(path: string): Promise<[number, number]> {
  const bytes = await Bun.file(path).bytes();
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  expect(view.getUint32(12)).toBe(0x49484452);
  return [view.getUint32(16), view.getUint32(20)];
}

function cssColor(block: string, token: string): string | undefined {
  return block
    .match(new RegExp(`--color-${token}:\\s*(#[0-9a-fA-F]{6})\\s*;`))?.[1]
    ?.toLowerCase();
}

const darkBlock = css.match(/@theme static \{([\s\S]*?)\n\}/)?.[1] ?? "";
const lightBlock =
  css.match(/html\[data-theme="light"\] \{([\s\S]*?)\n\}/)?.[1] ?? "";

describe("web app manifest", () => {
  test("carries every member Chromium requires to install", () => {
    expect(manifest.name).toBeTruthy();
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.start_url).toBe("/");
    expect(["standalone", "fullscreen", "minimal-ui"]).toContain(
      manifest.display,
    );
    expect(manifest.prefer_related_applications ?? false).toBe(false);
    const anySizes = manifest.icons
      .filter((icon) => (icon.purpose ?? "any").split(" ").includes("any"))
      .map((icon) => icon.sizes);
    expect(anySizes).toContain("192x192");
    expect(anySizes).toContain("512x512");
  });

  // NOTE: without an id the app's identity is its start_url, so changing start_url later would
  // install a second app beside the first instead of updating it.
  test("names the installed app with the fazer.ai prefix on every platform", () => {
    expect(manifest.name).toBe("fazer.ai projects");
    expect(manifest.short_name).toBe("fazer.ai projects");
    expect(html).toContain(
      '<meta name="apple-mobile-web-app-title" content="fazer.ai projects" />',
    );
  });

  test("has a stable id and a scope covering the whole app", () => {
    expect(manifest.id).toBe("/");
    expect(manifest.scope).toBe("/");
  });

  // NOTE: a maskable icon is cropped by the OS, an "any" icon is shown as drawn. One file declared
  // as both is either clipped or shown with the padding meant for the mask.
  test("ships a separate maskable icon", () => {
    const maskable = manifest.icons.filter(
      (icon) => icon.purpose === "maskable",
    );
    expect(maskable.length).toBeGreaterThan(0);
    for (const icon of manifest.icons) {
      expect(icon.purpose?.split(" ").length ?? 1).toBe(1);
    }
  });

  test("every icon exists at the size it declares", async () => {
    for (const icon of manifest.icons) {
      expect(icon.type).toBe("image/png");
      const [width, height] = await pngSize(publicPath(icon.src));
      expect(`${width}x${height}`).toBe(icon.sizes);
    }
  });

  test("paints the splash and title bar with the app's own surfaces", () => {
    expect<string | undefined>(manifest.background_color.toLowerCase()).toBe(
      cssColor(darkBlock, "bg-primary"),
    );
    expect(manifest.theme_color.toLowerCase()).toBe(THEME_COLORS.dark);
  });
});

describe("index.html install metadata", () => {
  test("links the manifest", () => {
    expect(html).toMatch(
      /<link rel="manifest" href="\.\/manifest\.webmanifest"/,
    );
  });

  // NOTE: iOS ignores the manifest's icons and masks this one itself; anything but an opaque
  // 180px square renders blurred or with black corners.
  test("links a 180px apple-touch-icon that exists", async () => {
    const href = html.match(/<link rel="apple-touch-icon" href="([^"]+)"/)?.[1];
    expect(href).toBeDefined();
    expect(await pngSize(publicPath(href ?? ""))).toEqual([180, 180]);
  });

  // NOTE: `bun pwa:icons` writes the favicons under the names this document links, so a rename on
  // either side shows here instead of as a broken tab icon.
  test("links favicons that exist, at the sizes they declare", async () => {
    const links = [
      ...html.matchAll(/<link rel="icon" href="([^"]+)"([^>]*)>/g),
    ].map((match) => ({ href: match[1] ?? "", attrs: match[2] ?? "" }));
    expect(links.length).toBeGreaterThan(0);
    for (const { href, attrs } of links) {
      expect(await Bun.file(publicPath(href)).exists()).toBe(true);
      const sizes = attrs.match(/sizes="(\d+)x(\d+)"/);
      if (!sizes) continue;
      expect(await pngSize(publicPath(href))).toEqual([
        Number(sizes[1]),
        Number(sizes[2]),
      ]);
    }
  });

  test("opts into the safe-area insets the layout pads for", () => {
    expect(html).toMatch(/name="viewport"[^>]*viewport-fit=cover/);
  });
});

describe("theme-color", () => {
  test("follows --color-bg-secondary in each theme", () => {
    expect<string | undefined>(THEME_COLORS.dark).toBe(
      cssColor(darkBlock, "bg-secondary"),
    );
    expect<string | undefined>(THEME_COLORS.light).toBe(
      cssColor(lightBlock, "bg-secondary"),
    );
  });

  test("the document's first-paint metas match, per system scheme", () => {
    const metas = [
      ...html.matchAll(
        /<meta name="theme-color" content="(#[0-9a-fA-F]{6})" media="\(prefers-color-scheme: (dark|light)\)"/g,
      ),
    ].map((match) => [match[2], match[1]?.toLowerCase()]);
    expect(Object.fromEntries(metas)).toEqual({ ...THEME_COLORS });
  });

  // NOTE: the inline script runs before React and overwrites both metas when the user forced a
  // theme; its literals are a copy of THEME_COLORS that nothing else would keep in sync.
  test("the inline theme script uses the same colors", () => {
    expect(html).toContain(
      `resolved === "dark" ? "${THEME_COLORS.dark}" : "${THEME_COLORS.light}"`,
    );
  });
});
