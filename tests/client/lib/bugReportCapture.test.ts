import { describe, expect, test } from "bun:test";
import {
  anchorFor,
  dataUrlBytes,
  moveRedaction,
  nudgeRedaction,
  rectBetween,
  redactionFromDrag,
  redactionPixels,
} from "@/client/lib/bugReportCapture";

const BOX = { left: 100, top: 50, width: 400, height: 200 };

describe("redactionFromDrag", () => {
  test("a drag from any corner gives the same box, in fractions of the image", () => {
    const down = redactionFromDrag({ x: 140, y: 70 }, { x: 300, y: 150 }, BOX);
    const up = redactionFromDrag({ x: 300, y: 150 }, { x: 140, y: 70 }, BOX);
    expect(down).toEqual({ x: 0.1, y: 0.1, width: 0.4, height: 0.4 });
    expect(up).toEqual(down);
  });

  test("a drag past the image edge is clamped to it", () => {
    expect(redactionFromDrag({ x: 0, y: 0 }, { x: 900, y: 900 }, BOX)).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    });
  });

  test("a click is not a box", () => {
    expect(
      redactionFromDrag({ x: 140, y: 70 }, { x: 141, y: 71 }, BOX),
    ).toBeNull();
  });
});

describe("dataUrlBytes", () => {
  test("counts the decoded bytes, padding included", () => {
    expect(dataUrlBytes(`data:image/png;base64,${btoa("abc")}`)).toBe(3);
    expect(dataUrlBytes(`data:image/png;base64,${btoa("abcd")}`)).toBe(4);
    expect(dataUrlBytes(`data:image/png;base64,${btoa("abcde")}`)).toBe(5);
  });
});

describe("redactionPixels", () => {
  test("covers every pixel the fractional box touches, far edges rounded out", () => {
    // NOTE: x from 10.9 to 16.8 on a 100px image must cover columns 10 through 16.
    expect(
      redactionPixels(
        { x: 0.109, y: 0.109, width: 0.059, height: 0.059 },
        100,
        100,
      ),
    ).toEqual({ x: 10, y: 10, width: 7, height: 7 });
  });
});

test("a box moved or resized from the keyboard never leaves the image, and other keys do nothing", () => {
  const atEdge = { x: 0.7, y: 0, width: 0.3, height: 0.3 };
  expect(nudgeRedaction(atEdge, "ArrowRight", false)).toEqual(atEdge);
  expect(nudgeRedaction(atEdge, "ArrowUp", false)).toEqual(atEdge);
  expect(nudgeRedaction(atEdge, "ArrowRight", true)?.width).toBeCloseTo(0.3);
  const small = { x: 0, y: 0, width: 0.02, height: 0.02 };
  expect(nudgeRedaction(small, "ArrowLeft", true)?.width).toBeCloseTo(0.02);
  expect(nudgeRedaction(small, "Enter", false)).toBeNull();
});

// NOTE: #541, moving and resizing a box with the pointer.
describe("moveRedaction", () => {
  test("a box dragged past an edge stops against it, keeping its size", () => {
    const box = { x: 0.6, y: 0.1, width: 0.3, height: 0.2 };
    expect(moveRedaction(box, 0.5, -0.5)).toEqual({
      x: 0.7,
      y: 0,
      width: 0.3,
      height: 0.2,
    });
  });
});

describe("anchorFor", () => {
  test("the corner opposite the dragged one stays put, and pulling past it flips the box", () => {
    const box = { x: 0.2, y: 0.2, width: 0.4, height: 0.4 };
    const anchor = anchorFor(box, "nw");
    expect(anchor.x).toBeCloseTo(0.6);
    expect(anchor.y).toBeCloseTo(0.6);
    const flipped = rectBetween(anchor, { x: 0.8, y: 0.9 });
    expect(flipped.x).toBeCloseTo(0.6);
    expect(flipped.y).toBeCloseTo(0.6);
    expect(flipped.width).toBeCloseTo(0.2);
    expect(flipped.height).toBeCloseTo(0.3);
    expect(anchorFor(box, "se")).toEqual({ x: 0.2, y: 0.2 });
  });
});
