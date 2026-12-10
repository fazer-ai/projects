import { describe, expect, test } from "bun:test";
import { Resvg } from "@resvg/resvg-js";
import {
  composeIcon,
  glyphSource,
  type IconSpec,
  iconsFor,
  measureInk,
  rasterSource,
  withoutLightGlyph,
} from "@/../scripts/generate-pwa-icons";

// NOTE: Renders a composed icon and measures it the way the generator measures a source, so each
// assertion is about the pixels a platform would show, not about the arithmetic that placed them.
function render(svg: string, size: number) {
  const out = new Resvg(svg, {
    fitTo: { mode: "width", value: size },
  }).render();
  return { pixels: out.pixels, width: out.width, height: out.height };
}

function inkOver(
  svg: string,
  size: number,
  background: [number, number, number],
) {
  const { pixels, width, height } = render(svg, size);
  return measureInk(pixels, width, height, background);
}

// NOTE: A wide glyph with its own margin: a 40x20 bar in a 100x100 viewBox, off centre.
const GLYPH = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="60" width="40" height="20"/></svg>`;
const ICON_BG: [number, number, number] = [0x0f, 0x0f, 0x0e];

const spec = (over: Partial<IconSpec>): IconSpec => ({
  file: "x.png",
  size: 200,
  source: "install",
  cornerRadius: 0,
  ...over,
});

describe("measureInk", () => {
  test("finds the box and the farthest pixel of what is drawn", () => {
    const width = 10;
    const height = 10;
    const pixels = new Uint8Array(width * height * 4);
    for (const [x, y] of [
      [2, 3],
      [5, 3],
      [2, 6],
    ]) {
      pixels.set([255, 255, 255, 255], ((y ?? 0) * width + (x ?? 0)) * 4);
    }
    const ink = measureInk(pixels, width, height);
    expect(ink).toMatchObject({ x: 0.2, y: 0.3, width: 0.4, height: 0.4 });
    // NOTE: centre (4, 5); the corner of (2, 3) farthest from it is (2, 3) itself: hypot(2, 2).
    expect(ink.radius * width).toBeCloseTo(Math.hypot(2, 2), 5);
  });

  test("ignores a background the source paints itself", () => {
    const width = 4;
    const height = 4;
    const pixels = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++)
      pixels.set([20, 20, 30, 255], i * 4);
    pixels.set([25, 22, 33, 255], (1 * width + 1) * 4);
    pixels.set([240, 240, 240, 255], (2 * width + 2) * 4);
    const ink = measureInk(pixels, width, height, [20, 20, 30]);
    expect(ink).toMatchObject({ x: 0.5, y: 0.5, width: 0.25, height: 0.25 });
  });

  test("refuses a source that draws nothing", () => {
    expect(() => measureInk(new Uint8Array(16), 2, 2)).toThrow(
      /renders nothing/,
    );
  });
});

describe("composeIcon", () => {
  const glyph = glyphSource(GLYPH);

  test("a fill puts the drawing's longer side at that share, centred, whatever margin the source had", () => {
    const ink = inkOver(composeIcon(glyph, spec({ fill: 0.5 })), 200, ICON_BG);
    expect(ink.width * 200).toBeCloseTo(100, -0.5);
    expect(ink.height * 200).toBeCloseTo(50, -0.5);
    expect((ink.x + ink.width / 2) * 200).toBeCloseTo(100, -0.5);
    expect((ink.y + ink.height / 2) * 200).toBeCloseTo(100, -0.5);
  });

  test("a safe radius keeps every pixel inside that circle", () => {
    const size = 512;
    const ink = inkOver(
      composeIcon(glyph, spec({ size, safeRadius: 0.36 })),
      size,
      ICON_BG,
    );
    expect(ink.radius * size).toBeLessThanOrEqual(0.36 * size + 2);
    expect(ink.radius * size).toBeGreaterThan(0.36 * size - 4);
  });

  test("a bare icon paints nothing but the drawing", () => {
    const { pixels } = render(
      composeIcon(glyph, spec({ size: 100, fill: 0.5, bare: true })),
      100,
    );
    expect(pixels[3]).toBe(0);
    const ink = measureInk(pixels, 100, 100);
    expect(ink.width * 100).toBeCloseTo(50, -0.5);
  });

  test("rounded corners are transparent; full-bleed ones are not", () => {
    const corner = (svg: string) => render(svg, 100).pixels[3];
    expect(
      corner(
        composeIcon(glyph, spec({ size: 100, fill: 0.5, cornerRadius: 0.22 })),
      ),
    ).toBe(0);
    expect(corner(composeIcon(glyph, spec({ size: 100, fill: 0.5 })))).toBe(
      255,
    );
  });

  test("a raster source keeps its own background and is measured against it", () => {
    const png = new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="#102030"/><circle cx="200" cy="100" r="40" fill="#ffffff"/></svg>`,
    )
      .render()
      .asPng();
    const raster = rasterSource(png);
    expect(raster.background).toBe("#102030");
    const svg = composeIcon(raster, spec({ fill: 0.5 }));
    const { pixels } = render(svg, 200);
    expect(Array.from(pixels.slice(0, 3))).toEqual([0x10, 0x20, 0x30]);
    const ink = inkOver(svg, 200, [0x10, 0x20, 0x30]);
    expect(ink.width * 200).toBeCloseTo(100, -0.5);
    expect((ink.x + ink.width / 2) * 200).toBeCloseTo(100, -0.5);
  });
});

describe("glyphSource", () => {
  // NOTE: the root's attributes are resvg's to read; a regex over them refused single quotes and
  // turned padded whitespace into a zero aspect ratio and NaN coordinates.
  test("reads any valid spelling of the root's viewBox", () => {
    const spellings = [
      GLYPH,
      GLYPH.replace('viewBox="0 0 100 100"', "viewBox='0 0 100 100'"),
      GLYPH.replace('viewBox="0 0 100 100"', 'viewBox="  0,0 , 100 100 "'),
    ];
    const reference = glyphSource(spellings[0] ?? "");
    for (const svg of spellings) {
      const source = glyphSource(svg);
      expect(source.aspect).toBe(1);
      expect(source.ink).toEqual(reference.ink);
      expect(composeIcon(source, spec({ fill: 0.5 }))).not.toContain("NaN");
    }
  });

  test("keeps a fill the glyph sets on its root", () => {
    const red = glyphSource(GLYPH.replace("<svg ", '<svg fill="#ff0000" '));
    const { pixels, width } = render(
      composeIcon(red, spec({ fill: 0.5 })),
      200,
    );
    const centre = (100 * width + 100) * 4;
    expect(Array.from(pixels.slice(centre, centre + 3))).toEqual([255, 0, 0]);
  });
});

describe("iconsFor", () => {
  // NOTE: the template keeps the fazer.ai favicons and sidebar mark it commits; only a project
  // with its own branding has them generated.
  test("writes the small icons only with the project's own branding", () => {
    const small = (branded: boolean) =>
      iconsFor(branded)
        .filter((icon) => icon.source !== "install")
        .map((icon) => icon.file);
    expect(small(false)).toEqual([]);
    expect(small(true)).toEqual(
      expect.arrayContaining([
        "favicon-light.png",
        "favicon-dark.png",
        "assets/logo-mark.png",
      ]),
    );
  });

  test("every spec says how big its drawing is", () => {
    for (const icon of [...iconsFor(false), ...iconsFor(true)]) {
      expect(icon.fill !== undefined || icon.safeRadius !== undefined).toBe(
        true,
      );
    }
  });

  // NOTE: The W3C safe zone is a circle of 40%, but an Android launcher shows the middle 72 of the
  // adaptive icon's 108dp and masks that again, so what survives is about a third of the canvas.
  test("the maskable icon keeps its drawing inside what an Android launcher shows", () => {
    const maskable = iconsFor(true).find((icon) =>
      icon.file.includes("maskable"),
    );
    expect(maskable?.safeRadius).toBeLessThan(72 / 108 / 2);
  });

  // NOTE: the glyph is drawn for a dark surface, so bare on the light theme it could vanish.
  test("without a light glyph, the light-theme icons keep the dark tile", () => {
    const light = iconsFor(true)
      .filter((icon) => icon.source === "glyph-light")
      .map(withoutLightGlyph);
    expect(light.length).toBeGreaterThan(0);
    for (const icon of light) {
      expect(icon.source).toBe("glyph");
      expect(icon.bare).toBe(false);
      const { pixels } = render(
        composeIcon(glyphSource(GLYPH), icon),
        icon.size,
      );
      const centre = ((icon.size / 2) * icon.size + 1) * 4;
      expect(pixels[centre + 3]).toBe(255);
    }
    const dark = iconsFor(true).filter((icon) => icon.source === "glyph");
    expect(dark.map(withoutLightGlyph)).toEqual(dark);
  });

  // NOTE: one tile behind both themes read as a dark square on the light one.
  test("the small branded icons are bare, and the light-theme ones draw the light glyph", () => {
    const small = iconsFor(true).filter((icon) => icon.source !== "install");
    expect(small.every((icon) => icon.bare)).toBe(true);
    for (const icon of small) {
      expect(icon.source).toBe(
        icon.file.includes("-light") ? "glyph-light" : "glyph",
      );
    }
  });
});
