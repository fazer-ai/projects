// The arithmetic of the image viewer's zoom (fazer-ai/projects#1380, docs/attachments.md). A view is how
// far the image is from its fitted place: `zoom` is relative to the fit (1 is fitted) and `x`/`y` are
// how far its center sits from the stage's, in CSS pixels, which is what the CSS transform takes.

export interface ZoomView {
  zoom: number;
  x: number;
  y: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface ZoomFrame {
  // NOTE: the image as laid out when fitted, the stage around it, and the image's own width.
  image: { width: number; height: number };
  stage: { width: number; height: number };
  naturalWidth: number;
}

export const FITTED: ZoomView = { zoom: 1, x: 0, y: 0 };
export const ZOOM_STEP = 1.5;
const MAX_ZOOM = 8;
const NEAR_FIT = 1.03;
// NOTE: a click goes to the natural size between these two: at least a zoom one can see, also on an image
// that already fits at its own size, and not so deep into a large photo that the place is lost.
const MIN_CLICK_ZOOM = 2;
const MAX_CLICK_ZOOM = 4;

// NOTE: the zoom that shows the image at its natural size.
function naturalZoom(frame: ZoomFrame): number {
  return frame.image.width > 0 ? frame.naturalWidth / frame.image.width : 1;
}

// NOTE: a scroll back rarely ends exactly on 1, and a zoom too small to see would still take the next click.
// The view keeps it, instead of going back to 1, or a slow pinch would lose every step it gains.
export function isZoomed(view: ZoomView): boolean {
  return view.zoom >= NEAR_FIT;
}

export function maxZoom(frame: ZoomFrame): number {
  return Math.max(MAX_ZOOM, naturalZoom(frame));
}

// NOTE: an axis that fits is centered, and one that does not stops with its edge on the stage's, so no
// drag takes the image out of sight.
export function clampView(view: ZoomView, frame: ZoomFrame): ZoomView {
  const zoom = Math.min(Math.max(view.zoom, 1), maxZoom(frame));
  const hold = (offset: number, image: number, stage: number) => {
    const room = Math.max(0, (image * zoom - stage) / 2);
    return Math.min(Math.max(offset, -room), room);
  };
  return {
    zoom,
    x: hold(view.x, frame.image.width, frame.stage.width),
    y: hold(view.y, frame.image.height, frame.stage.height),
  };
}

// NOTE: `at` is where, from the stage's center, the image stays still; `to` is where that spot goes, for a
// pinch whose fingers also move.
export function zoomAt(
  view: ZoomView,
  zoom: number,
  frame: ZoomFrame,
  at: Point = { x: 0, y: 0 },
  to: Point = at,
): ZoomView {
  const next = Math.min(Math.max(zoom, 1), maxZoom(frame));
  const ratio = next / view.zoom;
  return clampView(
    {
      zoom: next,
      x: to.x - (at.x - view.x) * ratio,
      y: to.y - (at.y - view.y) * ratio,
    },
    frame,
  );
}

export function toggleZoom(
  view: ZoomView,
  frame: ZoomFrame,
  at: Point,
): ZoomView {
  if (isZoomed(view)) return FITTED;
  const zoom = Math.min(
    Math.max(naturalZoom(frame), MIN_CLICK_ZOOM),
    MAX_CLICK_ZOOM,
  );
  return zoomAt(view, zoom, frame, at);
}

const LINE_PX = 40;
const NOTCH = 0.24;

// NOTE: a mouse's notch (100 px or more, or 3 lines) is a step of about 1.27x. A trackpad's scroll sends
// many events of tens of pixels, and its pinch, which arrives as a wheel with Ctrl, a few pixels each, so
// a pinch counts five times as much per pixel.
export function wheelFactor(
  deltaY: number,
  deltaMode: number,
  pinch: boolean,
): number {
  const px = deltaMode === 0 ? deltaY : deltaY * LINE_PX;
  const step = px / (pinch ? 100 : 500);
  return Math.exp(-Math.min(Math.max(step, -NOTCH), NOTCH));
}
