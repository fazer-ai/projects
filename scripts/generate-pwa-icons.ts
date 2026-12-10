#!/usr/bin/env bun
// NOTE: Renders the app's icons, so a derived project swaps its sources and runs `bun pwa:icons`
// instead of exporting PNGs by hand. Two modes, chosen by APP_BRAND in src/client/lib/brand.ts:
// - null (the template's default): the install icons from scripts/pwa/glyph.svg, the fazer.ai
//   mark. The favicons and the sidebar mark stay the committed fazer.ai files.
// - set, once a project has its own branding: the favicons and the sidebar mark from the glyph
//   too (the light-theme ones from scripts/pwa/glyph-light.svg when there is one), and the install
//   icons from scripts/pwa/icon-source.png (a detailed raster on its own opaque background) when
//   there is one, or from the glyph.
// Sources are measured by their ink, so a margin left in one is ignored: every target applies its
// own. The outputs are committed: the build copies public/ verbatim and the Docker image never
// runs this. tests/client/pwa-manifest.test.ts fails if a PNG's real pixel size stops matching
// what the manifest declares for it.
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";
import { APP_BRAND } from "@/client/lib/brand";

const GLYPH_PATH = path.join(import.meta.dir, "pwa", "glyph.svg");
const GLYPH_LIGHT_PATH = path.join(import.meta.dir, "pwa", "glyph-light.svg");
const ICON_SOURCE_PATH = path.join(import.meta.dir, "pwa", "icon-source.png");
const PUBLIC_DIR = path.join(import.meta.dir, "..", "public");

// NOTE: The dark surface (`--color-bg-primary`) and a white glyph. The manifest's
// background_color is the same value, so the Android splash screen and the icon agree.
const ICON_BACKGROUND = "#0a0f1e";
const GLYPH_FILL = "#ffffff";

export interface IconSpec {
  // NOTE: Relative to public/.
  file: string;
  size: number;
  // NOTE: "glyph" always draws the glyph, "glyph-light" its light-theme version (glyph-light.svg,
  // or the glyph itself without one); "install" draws icon-source.png when there is one.
  source: "glyph" | "glyph-light" | "install";
  // NOTE: How big the drawing is. `fill` is the share of the canvas its longer side takes.
  // `safeRadius` puts its farthest pixel from the centre at that share of the canvas, which is
  // what a mask cropping to a circle cares about: a round drawing can be larger than a square one.
  fill?: number;
  safeRadius?: number;
  // NOTE: Corner radius as a share of the canvas; 0 paints a full-bleed square.
  cornerRadius: number;
  // NOTE: No background at all: the drawing on transparency, for a surface the page paints.
  bare?: boolean;
}

// NOTE: The install icons follow each platform:
// - "any" is drawn as-is (desktop shelf, Windows start menu, the install dialog), so it carries
//   its own rounded tile.
// - "maskable" is cropped by the OS to a circle, squircle or teardrop. Only the centre circle of
//   80% diameter is guaranteed visible (W3C manifest spec, "safe zone"), so the drawing stays
//   inside it and the background bleeds to every edge.
// - apple-touch-icon is masked by iOS to its own rounded square and loses any transparency to
//   black, so it is a full-bleed square too.
// The template's numbers are the ones its fazer.ai icons were drawn with.
const TEMPLATE_ICONS: IconSpec[] = [
  {
    file: "assets/pwa/icon-192.png",
    size: 192,
    source: "install",
    fill: 0.58,
    cornerRadius: 0.22,
  },
  {
    file: "assets/pwa/icon-512.png",
    size: 512,
    source: "install",
    fill: 0.58,
    cornerRadius: 0.22,
  },
  {
    file: "assets/pwa/icon-maskable-512.png",
    size: 512,
    source: "install",
    fill: 0.5,
    cornerRadius: 0,
  },
  {
    file: "assets/pwa/apple-touch-icon.png",
    size: 180,
    source: "install",
    fill: 0.58,
    cornerRadius: 0,
  },
];

// NOTE: With the project's own branding the small icons are generated too, under the names the
// template already links (index.html, the themed sidebar mark), so nothing else changes. They are
// the bare drawing, the way an app shows its own mark: a tile behind it read as a dark square on
// the light theme, and a dark square on the dark one. So the light-theme files (favicon-light,
// logo-mark-light) draw glyph-light.svg, the drawing redrawn for a light surface. The maskable
// icon is sized by the drawing's farthest pixel. The W3C safe zone is a circle of 40%, but Android
// shows an adaptive icon's middle 72 of 108dp and masks that again, so the circle a launcher keeps
// is about a third of the canvas: 0.36 lost the drawing's edges on a phone, 0.26 keeps them.
const BRANDED_ICONS: IconSpec[] = [
  ...(
    [
      ["favicon-dark.png", "glyph"],
      ["favicon-light.png", "glyph-light"],
    ] as const
  ).map(
    ([file, source]): IconSpec => ({
      file,
      size: 32,
      source,
      fill: 0.94,
      cornerRadius: 0,
      bare: true,
    }),
  ),
  ...(
    [
      ["assets/logo-mark.png", "glyph"],
      ["assets/logo-mark-light.png", "glyph-light"],
    ] as const
  ).map(
    ([file, source]): IconSpec => ({
      file,
      size: 256,
      source,
      fill: 0.94,
      cornerRadius: 0,
      bare: true,
    }),
  ),
  {
    file: "assets/pwa/icon-192.png",
    size: 192,
    source: "install",
    fill: 0.75,
    cornerRadius: 0.22,
  },
  {
    file: "assets/pwa/icon-512.png",
    size: 512,
    source: "install",
    fill: 0.75,
    cornerRadius: 0.22,
  },
  {
    file: "assets/pwa/icon-maskable-512.png",
    size: 512,
    source: "install",
    safeRadius: 0.26,
    cornerRadius: 0,
  },
  {
    file: "assets/pwa/apple-touch-icon.png",
    size: 180,
    source: "install",
    fill: 0.7,
    cornerRadius: 0,
  },
];

export function iconsFor(branded: boolean): IconSpec[] {
  return branded ? BRANDED_ICONS : TEMPLATE_ICONS;
}

// NOTE: Without glyph-light.svg the light-theme files draw the glyph itself, which is usually light
// (a dark-surface drawing), and bare on a light surface it would vanish. So they keep the dark tile
// the branded icons had before the light glyph existed: a square on the light theme, but visible.
export function withoutLightGlyph(spec: IconSpec): IconSpec {
  if (spec.source !== "glyph-light") return spec;
  return {
    ...spec,
    source: "glyph",
    bare: false,
    fill: 0.85,
    cornerRadius: 0.22,
  };
}

// NOTE: Where the ink is, as shares of the source's own box (0..1 on each axis), plus the
// distance from the ink's centre to its farthest pixel as a share of the box's width.
export interface Ink {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

export interface IconSource {
  // NOTE: The source as an element of the icon, drawn into the given box.
  element: (x: number, y: number, width: number, height: number) => string;
  aspect: number;
  background: string;
  ink: Ink;
}

// NOTE: A pixel is ink when it is opaque enough and, for a raster with its own background, far
// enough from that background. 12% of the RGB range clears the noise and soft vignettes image
// models leave in a "plain" background without eating a glow.
const ALPHA_INK = 8;
const BACKGROUND_DISTANCE = 0.12 * 3 * 255;

export function measureInk(
  pixels: Uint8Array,
  width: number,
  height: number,
  background?: [number, number, number],
): Ink {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const isInk = (i: number) => {
    if ((pixels[i + 3] ?? 0) < ALPHA_INK) return false;
    if (!background) return true;
    const d =
      Math.abs((pixels[i] ?? 0) - background[0]) +
      Math.abs((pixels[i + 1] ?? 0) - background[1]) +
      Math.abs((pixels[i + 2] ?? 0) - background[2]);
    return d > BACKGROUND_DISTANCE;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isInk((y * width + x) * 4)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) throw new Error("the icon source renders nothing");
  const cx = (minX + maxX + 1) / 2;
  const cy = (minY + maxY + 1) / 2;
  let radius = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!isInk((y * width + x) * 4)) continue;
      // NOTE: The pixel's far corner, so a one-pixel drawing still has a radius.
      const dx = Math.max(Math.abs(x - cx), Math.abs(x + 1 - cx));
      const dy = Math.max(Math.abs(y - cy), Math.abs(y + 1 - cy));
      radius = Math.max(radius, Math.hypot(dx, dy));
    }
  }
  return {
    x: minX / width,
    y: minY / height,
    width: (maxX + 1 - minX) / width,
    height: (maxY + 1 - minY) / height,
    radius: radius / width,
  };
}

const MEASURE_WIDTH = 1024;

export function glyphSource(svg: string): IconSource {
  // NOTE: Placed as an <image> rather than spliced into the icon, so the glyph's own root
  // attributes (a viewBox in any spelling, width/height, preserveAspectRatio) are read by resvg,
  // not by a regex. A root without a fill takes GLYPH_FILL, which every unfilled shape inherits.
  const root = svg.match(/<svg\b[^>]*>/)?.[0];
  if (!root) throw new Error("the glyph has no <svg> element");
  const filled = /\sfill\s*=/.test(root)
    ? svg
    : svg.replace(/<svg\b/, `<svg fill="${GLYPH_FILL}"`);
  const href = `data:image/svg+xml;base64,${Buffer.from(filled).toString("base64")}`;
  const element = (x: number, y: number, width: number, height: number) =>
    `<image x="${x}" y="${y}" width="${width}" height="${height}" preserveAspectRatio="none" href="${href}"/>`;
  const rendered = new Resvg(filled, {
    fitTo: { mode: "width", value: MEASURE_WIDTH },
  }).render();
  return {
    element,
    aspect: rendered.width / rendered.height,
    background: ICON_BACKGROUND,
    ink: measureInk(rendered.pixels, rendered.width, rendered.height),
  };
}

// NOTE: width and height sit at fixed offsets of a PNG's IHDR chunk, so no decoder is needed.
function pngSize(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  if (view.getUint32(12) !== 0x49484452) throw new Error("not a PNG");
  return [view.getUint32(16), view.getUint32(20)];
}

const hex = (rgb: [number, number, number]) =>
  `#${rgb.map((c) => c.toString(16).padStart(2, "0")).join("")}`;

export function rasterSource(png: Uint8Array): IconSource {
  const [w, h] = pngSize(png);
  const href = `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
  const element = (x: number, y: number, width: number, height: number) =>
    `<image x="${x}" y="${y}" width="${width}" height="${height}" preserveAspectRatio="none" href="${href}"/>`;
  const rendered = new Resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${element(0, 0, w, h)}</svg>`,
  ).render();
  // NOTE: The background is read from a corner, a few pixels in, past any antialiased edge.
  const corner = (4 * w + 4) * 4;
  const background: [number, number, number] = [
    rendered.pixels[corner] ?? 0,
    rendered.pixels[corner + 1] ?? 0,
    rendered.pixels[corner + 2] ?? 0,
  ];
  return {
    element,
    aspect: w / h,
    background: hex(background),
    ink: measureInk(
      rendered.pixels,
      rendered.width,
      rendered.height,
      background,
    ),
  };
}

// NOTE: Three decimals is a thousandth of a canvas pixel, far below what a render can show, and it
// keeps a composed SVG free of 16-digit floats, which read as card numbers to the leak guard on
// push should one ever be committed.
const round = (n: number) => Math.round(n * 1000) / 1000;

export function composeIcon(source: IconSource, spec: IconSpec): string {
  const { size, cornerRadius } = spec;
  const { ink, aspect } = source;
  // NOTE: The source box's width in canvas pixels, chosen so the ink lands at the spec's size.
  let boxWidth: number;
  if (spec.safeRadius !== undefined) {
    boxWidth = (spec.safeRadius * size) / ink.radius;
  } else if (spec.fill !== undefined) {
    boxWidth = (spec.fill * size) / Math.max(ink.width, ink.height / aspect);
  } else {
    throw new Error(`${spec.file} sets neither fill nor safeRadius`);
  }
  const boxHeight = boxWidth / aspect;
  const x = size / 2 - (ink.x + ink.width / 2) * boxWidth;
  const y = size / 2 - (ink.y + ink.height / 2) * boxHeight;
  const radius = size * cornerRadius;
  const drawing = source.element(
    round(x),
    round(y),
    round(boxWidth),
    round(boxHeight),
  );
  if (spec.bare) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  ${drawing}
</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <clipPath id="tile"><rect width="${size}" height="${size}" rx="${radius}"/></clipPath>
  <g clip-path="url(#tile)">
    <rect width="${size}" height="${size}" fill="${source.background}"/>
    ${drawing}
  </g>
</svg>`;
}

if (import.meta.main) {
  const glyph = glyphSource(await Bun.file(GLYPH_PATH).text());
  const lightFile = Bun.file(GLYPH_LIGHT_PATH);
  const hasLight = await lightFile.exists();
  const glyphLight = hasLight ? glyphSource(await lightFile.text()) : glyph;
  const raster = Bun.file(ICON_SOURCE_PATH);
  const install =
    APP_BRAND && (await raster.exists())
      ? rasterSource(await raster.bytes())
      : glyph;
  for (const listed of iconsFor(APP_BRAND !== null)) {
    const spec = hasLight ? listed : withoutLightGlyph(listed);
    const source = { glyph, "glyph-light": glyphLight, install }[spec.source];
    const svg = composeIcon(source, spec);
    const png = new Resvg(svg, { fitTo: { mode: "width", value: spec.size } })
      .render()
      .asPng();
    await Bun.write(path.join(PUBLIC_DIR, spec.file), png);
    console.log(`  ${spec.file} (${spec.size}x${spec.size})`);
  }
}
