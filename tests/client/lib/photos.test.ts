import { describe, expect, test } from "bun:test";
import {
  avatarSrc,
  centredCrop,
  clampCrop,
  drawnRect,
  isPhotoType,
  isUploadedPhoto,
  PHOTO_MAX_ZOOM,
  scaleOf,
  sourceRect,
  zoomCrop,
} from "@/client/lib/photos";

// NOTE: fazer-ai/projects#208, part 2. The crop math the dialog draws with and sends from.

describe("photo crop", () => {
  test("a landscape picture starts centred, its height filling the square", () => {
    const crop = centredCrop(800, 400, 200);
    expect(scaleOf(crop)).toBe(0.5);
    expect(crop).toMatchObject({ zoom: 1, x: -100, y: 0 });
    expect(sourceRect(crop)).toEqual({ sx: 200, sy: 0, side: 400 });
  });

  test("a portrait picture starts centred, its width filling the square", () => {
    const crop = centredCrop(300, 900, 300);
    expect(crop).toMatchObject({ x: 0, y: -300 });
    expect(sourceRect(crop)).toEqual({ sx: 0, sy: 300, side: 300 });
  });

  test("a pan never leaves a gap at an edge", () => {
    const crop = centredCrop(800, 400, 200);
    expect(clampCrop({ ...crop, x: 50, y: 50 })).toMatchObject({ x: 0, y: 0 });
    expect(clampCrop({ ...crop, x: -999, y: -999 })).toMatchObject({
      x: -200,
      y: 0,
    });
  });

  test("a zoom keeps the square's centre where it was, between 1 and the maximum", () => {
    const crop = centredCrop(400, 400, 200);
    const zoomed = zoomCrop(crop, 2);
    expect(zoomed).toMatchObject({ zoom: 2, x: -100, y: -100 });
    // NOTE: the middle of the picture is still the middle of the square.
    const { sx, side } = sourceRect(zoomed);
    expect(sx + side / 2).toBe(200);
    expect(zoomCrop(zoomed, 99).zoom).toBe(PHOTO_MAX_ZOOM);
    expect(zoomCrop(zoomed, 0.2)).toMatchObject({ zoom: 1, x: 0, y: 0 });
  });

  test("a zoom out near an edge is pulled back over the square", () => {
    const crop = clampCrop({
      ...zoomCrop(centredCrop(400, 400, 200), 4),
      x: 0,
    });
    const out = zoomCrop(crop, 1);
    expect(out).toMatchObject({ x: 0, y: 0 });
  });
});

// NOTE: fazer-ai/projects#441. A project's icon may zoom out until the whole logo fits the square.
describe("an icon's crop, which may fit the whole picture", () => {
  test("a wide logo starts whole and centred, the rest of the square left empty", () => {
    const crop = centredCrop(600, 300, 256, "contain");
    expect(crop).toMatchObject({ zoom: 0.5, minZoom: 0.5, x: 0, y: 64 });
    expect(drawnRect(crop)).toEqual({
      dx: 0,
      dy: 128,
      width: 512,
      height: 256,
    });
  });

  test("zoomed out it stays centred along the side that does not fill the square", () => {
    const crop = centredCrop(600, 300, 256, "contain");
    expect(clampCrop({ ...crop, x: -40, y: 10 })).toMatchObject({
      x: 0,
      y: 64,
    });
    expect(zoomCrop(crop, 0.1).zoom).toBe(0.5);
    // NOTE: zoomed in past covering, it pans as a photo does.
    const covering = zoomCrop(crop, 1);
    expect(covering).toMatchObject({ zoom: 1, y: 0 });
    expect(clampCrop({ ...covering, x: 50 }).x).toBe(0);
  });

  test("a profile photo never zooms out past covering the square", () => {
    const crop = centredCrop(600, 300, 256);
    expect(crop.minZoom).toBe(1);
    expect(zoomCrop(crop, 0.5).zoom).toBe(1);
  });
});

describe("photo URLs and types", () => {
  const photo = "/api/v1/photos/0b9a6f0e-6d0f-4d8e-9a43-1f0f6a1b2c3d";

  test("only the app's own photo URL is an uploaded photo", () => {
    expect(isUploadedPhoto(photo)).toBe(true);
    expect(isUploadedPhoto("https://lh3.googleusercontent.com/a/x")).toBe(
      false,
    );
    expect(isUploadedPhoto(null)).toBe(false);
    expect(isUploadedPhoto(undefined)).toBe(false);
  });

  test("a small avatar asks for the 64 px rendition of an uploaded photo only", () => {
    expect(avatarSrc(photo, true)).toBe(`${photo}?size=64`);
    expect(avatarSrc(photo, false)).toBe(photo);
    const google = "https://lh3.googleusercontent.com/a/x=s96-c";
    expect(avatarSrc(google, true)).toBe(google);
  });

  test("JPEG, PNG and WebP may be picked, nothing else", () => {
    expect(isPhotoType("image/jpeg")).toBe(true);
    expect(isPhotoType("image/png")).toBe(true);
    expect(isPhotoType("image/webp")).toBe(true);
    expect(isPhotoType("image/gif")).toBe(false);
    expect(isPhotoType("image/svg+xml")).toBe(false);
    expect(isPhotoType("")).toBe(false);
  });
});
