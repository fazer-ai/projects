import { appFetch } from "@/client/lib/api";
import { withOrganizationParam } from "@/client/lib/pageOrganization";

// NOTE: fazer-ai/projects#208, part 2. The browser crops the picture to a square and draws it at
// `PHOTO_OUTPUT_SIZE`, so what goes up is small whatever the camera took; the server checks it,
// makes the 64 and 256 px renditions and keeps them (`PUT /api/v1/me/photo`,
// `PUT /api/v1/agents/:id/photo`). The image travels as the request body, which the Eden client
// would serialize, so it goes through `appFetch`.

export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
// NOTE: what the person may pick. Larger than the server's 5 MB on purpose: a phone photo passes it,
// and the crop makes it a fraction of that before it is sent.
export const PHOTO_PICK_MAX_BYTES = 25 * 1024 * 1024;
export const PHOTO_OUTPUT_SIZE = 512;
// NOTE: how far the crop can zoom in, over the smallest scale that still covers the square.
export const PHOTO_MAX_ZOOM = 4;

export function isPhotoType(type: string): boolean {
  return (PHOTO_TYPES as readonly string[]).includes(type);
}

export interface CropFrame {
  // NOTE: the picture's natural size.
  width: number;
  height: number;
  // NOTE: the square the picture is shown in, in CSS pixels.
  frame: number;
  // NOTE: 1 is the smallest scale that covers the square, up to PHOTO_MAX_ZOOM.
  zoom: number;
  // NOTE: how far it may zoom out: 1 (the picture always covers the square, a profile photo) or
  // less, down to the whole picture inside the square with the rest left transparent (a project's
  // icon, fazer-ai/projects#441, so a wide logo is not cut at the sides).
  minZoom: number;
  // NOTE: where the picture's top left corner sits in the square, in CSS pixels (0 or less).
  x: number;
  y: number;
}

export function scaleOf({
  width,
  height,
  frame,
  zoom,
}: Pick<CropFrame, "width" | "height" | "frame" | "zoom">): number {
  return (frame / Math.min(width, height)) * zoom;
}

// NOTE: along each side, a picture wider than the square never leaves a gap at an edge, whatever the
// pan or the zoom; one narrower (zoomed out past covering it) stays centred.
export function clampCrop(crop: CropFrame): CropFrame {
  const scale = scaleOf(crop);
  const along = (offset: number, drawn: number) =>
    drawn >= crop.frame
      ? Math.min(0, Math.max(crop.frame - drawn, offset))
      : (crop.frame - drawn) / 2;
  return {
    ...crop,
    x: along(crop.x, crop.width * scale),
    y: along(crop.y, crop.height * scale),
  };
}

// NOTE: the picture centred in the square at the smallest zoom: covering it (`cover`, a profile
// photo) or whole inside it (`contain`, a project's icon).
export function centredCrop(
  width: number,
  height: number,
  frame: number,
  fit: "cover" | "contain" = "cover",
): CropFrame {
  const minZoom =
    fit === "contain" ? Math.min(width, height) / Math.max(width, height) : 1;
  const scale = scaleOf({ width, height, frame, zoom: minZoom });
  return {
    width,
    height,
    frame,
    zoom: minZoom,
    minZoom,
    x: (frame - width * scale) / 2,
    y: (frame - height * scale) / 2,
  };
}

// NOTE: a zoom about the square's centre, so what is in the middle stays there.
export function zoomCrop(crop: CropFrame, zoom: number): CropFrame {
  const next = Math.min(PHOTO_MAX_ZOOM, Math.max(crop.minZoom, zoom));
  const ratio = next / crop.zoom;
  const centre = crop.frame / 2;
  return clampCrop({
    ...crop,
    zoom: next,
    x: centre - (centre - crop.x) * ratio,
    y: centre - (centre - crop.y) * ratio,
  });
}

// NOTE: the part of the picture, in its own pixels, that the square shows.
export function sourceRect(crop: CropFrame): {
  sx: number;
  sy: number;
  side: number;
} {
  const scale = scaleOf(crop);
  // NOTE: `0 - x` rather than `-x`, which is -0 at the edge.
  return {
    sx: (0 - crop.x) / scale,
    sy: (0 - crop.y) / scale,
    side: crop.frame / scale,
  };
}

// NOTE: where the picture lands on the PHOTO_OUTPUT_SIZE square, which is the frame scaled up:
// past an edge for a picture covering the square, inside it (the rest transparent) for one that
// was zoomed out to fit.
export function drawnRect(crop: CropFrame): {
  dx: number;
  dy: number;
  width: number;
  height: number;
} {
  const ratio = PHOTO_OUTPUT_SIZE / crop.frame;
  const scale = scaleOf(crop) * ratio;
  return {
    dx: crop.x * ratio,
    dy: crop.y * ratio,
    width: crop.width * scale,
    height: crop.height * scale,
  };
}

// NOTE: the square drawn at PHOTO_OUTPUT_SIZE, as WebP where the browser encodes it (a browser that
// cannot answers PNG, which the server takes too). Both keep a transparent background.
export async function croppedPhoto(
  image: CanvasImageSource,
  crop: CropFrame,
): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = PHOTO_OUTPUT_SIZE;
  canvas.height = PHOTO_OUTPUT_SIZE;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("no canvas");
  const { dx, dy, width, height } = drawnRect(crop);
  context.imageSmoothingQuality = "high";
  context.drawImage(image, dx, dy, width, height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("no image"))),
      "image/webp",
      0.9,
    ),
  );
}

const photoPath = (agentId?: string) =>
  agentId ? `/api/v1/agents/${agentId}/photo` : "/api/v1/me/photo";

export async function uploadPhoto(
  blob: Blob,
  agentId?: string,
): Promise<string | null> {
  const response = await appFetch(photoPath(agentId), {
    method: "PUT",
    headers: { "content-type": blob.type || "image/png" },
    body: blob,
  });
  return ((await response.json()) as { avatarUrl: string | null }).avatarUrl;
}

export async function removePhoto(agentId?: string): Promise<string | null> {
  const response = await appFetch(photoPath(agentId), { method: "DELETE" });
  return ((await response.json()) as { avatarUrl: string | null }).avatarUrl;
}

export function isUploadedPhoto(avatarUrl: string | null | undefined): boolean {
  return avatarUrl?.startsWith("/api/v1/photos/") ?? false;
}

// NOTE: an uploaded photo is the app's own URL and comes in two sizes; an avatar of 32 px or less asks
// for the 64 px one. A Google picture is left as it is.
export function avatarSrc(avatarUrl: string, small: boolean): string {
  return withOrganizationParam(
    small && isUploadedPhoto(avatarUrl) ? `${avatarUrl}?size=64` : avatarUrl,
  );
}
