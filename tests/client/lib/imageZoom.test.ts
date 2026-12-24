import { describe, expect, test } from "bun:test";
import {
  clampView,
  FITTED,
  maxZoom,
  toggleZoom,
  wheelFactor,
  type ZoomFrame,
  zoomAt,
} from "@/client/lib/imageZoom";

// NOTE: fazer-ai/projects#1380. A 4000 x 2000 image fitted at 1000 x 500 in a stage of 1000 x 700.
const wide: ZoomFrame = {
  image: { width: 1000, height: 500 },
  stage: { width: 1000, height: 700 },
  naturalWidth: 4000,
};
const small: ZoomFrame = {
  image: { width: 100, height: 100 },
  stage: { width: 1000, height: 700 },
  naturalWidth: 100,
};

describe("imageZoom", () => {
  test("the point under the pointer stays where it is while the image grows", () => {
    const before = { zoom: 2, x: 100, y: 50 };
    const at = { x: 200, y: 100 };
    const after = zoomAt(before, 4, wide, at);
    const spot = (v: typeof before) => [
      (at.x - v.x) / v.zoom,
      (at.y - v.y) / v.zoom,
    ];
    expect(after.zoom).toBe(4);
    expect(spot(after)).toEqual(spot(before));
  });

  test("a pinch whose fingers move carries the image with them", () => {
    expect(
      zoomAt({ zoom: 4, x: 0, y: 0 }, 4, wide, { x: 0, y: 0 }, { x: 30, y: 9 }),
    ).toEqual({ zoom: 4, x: 30, y: 9 });
  });

  test("a drag stops with the image's edge on the stage's, and an axis that fits stays centered", () => {
    // NOTE: at 1.2 the image is 1200 x 600: 100 to spare on each side, and no height to drag.
    expect(clampView({ zoom: 1.2, x: -900, y: 900 }, wide)).toEqual({
      zoom: 1.2,
      x: -100,
      y: 0,
    });
  });

  test("the zoom goes from the fit to 8 times it, or to the natural size when that is further", () => {
    expect(zoomAt(FITTED, 0.2, wide).zoom).toBe(1);
    expect(zoomAt(FITTED, 99, wide).zoom).toBe(8);
    const huge = { ...wide, naturalWidth: 12_000 };
    expect(maxZoom(huge)).toBe(12);
  });

  test("a zoom too small to see still clicks in, and is kept, so a slow pinch adds up", () => {
    const rest = zoomAt({ zoom: 1.2, x: -40, y: 0 }, 1.01, wide);
    expect(rest.zoom).toBe(1.01);
    expect(toggleZoom(rest, wide, { x: 0, y: 0 }).zoom).toBe(4);
  });

  test("a click goes to the natural size and back, never less than 2 times the fit nor more than 4", () => {
    const at = { x: 10, y: 10 };
    const wider = (naturalWidth: number) => ({ ...wide, naturalWidth });
    const natural = toggleZoom(FITTED, wider(3000), at);
    expect(natural.zoom).toBe(3);
    expect(toggleZoom(natural, wider(3000), at)).toEqual(FITTED);
    expect(toggleZoom(FITTED, small, at).zoom).toBe(2);
    expect(toggleZoom(FITTED, wider(12_000), at).zoom).toBe(4);
  });

  test("a mouse's notch is one step, whatever it is counted in, and a pinch counts more per pixel than a scroll", () => {
    expect(wheelFactor(-120, 0, false)).toBeCloseTo(1.27, 2);
    expect(wheelFactor(-3, 1, false)).toBeCloseTo(1.27, 2);
    expect(wheelFactor(-120, 0, true)).toBeCloseTo(1.27, 2);
    expect(wheelFactor(-10, 0, true)).toBeCloseTo(1.105, 2);
    expect(wheelFactor(-10, 0, false)).toBeCloseTo(1.02, 2);
  });
});
