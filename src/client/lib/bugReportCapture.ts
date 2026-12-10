import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";

// NOTE: "Capture screen" in the bug report panel (#509, docs/bug-reports.md). The page is rendered
// from the DOM by modern-screenshot (no permission prompt, works on phones), never through
// getDisplayMedia, which asks to share the screen and does not exist on iOS. Known limits: an image
// from another origin without CORS comes out blank, an iframe (the PDF viewer) comes out blank, and
// CSS the renderer does not reproduce differs from the screen.

// NOTE: every element of the report UI carries this attribute, and the render leaves it out, so a
// capture never shows the panel or the pill even if one is still painted.
export const BUG_REPORT_UI_ATTR = "data-bug-report-ui";

// NOTE: a rectangle the person drew over the capture to hide what is under it, in fractions of the
// image (0..1), so it holds whatever size the preview is shown at.
export interface Redaction {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureTools {
  // NOTE: a PNG data: URL of the visible part of the page.
  capturePage: () => Promise<string>;
  // NOTE: the capture with the redactions painted over, encoded to fit the attachment limit.
  finalize: (
    dataUrl: string,
    redactions: Redaction[],
  ) => Promise<{ dataUrl: string; contentType: string; size: number }>;
}

// NOTE: from two pointer positions inside the preview's box to a redaction in fractions, clamped to
// the image, whatever corner the drag started from. Null for a click or a sliver.
export function redactionFromDrag(
  start: { x: number; y: number },
  end: { x: number; y: number },
  box: { left: number; top: number; width: number; height: number },
): Redaction | null {
  if (box.width <= 0 || box.height <= 0) return null;
  return boxOrNull(
    rectBetween(pointFraction(start, box), pointFraction(end, box)),
  );
}

// NOTE: under 1% on either side is a click, not a box.
export function boxOrNull(rect: Redaction): Redaction | null {
  return rect.width < 0.01 || rect.height < 0.01 ? null : rect;
}

// NOTE: a pointer position as fractions of the preview's box, clamped to the image.
export function pointFraction(
  point: { x: number; y: number },
  box: { left: number; top: number; width: number; height: number },
): { x: number; y: number } {
  if (box.width <= 0 || box.height <= 0) return { x: 0, y: 0 };
  return {
    x: Math.min(1, Math.max(0, (point.x - box.left) / box.width)),
    y: Math.min(1, Math.max(0, (point.y - box.top) / box.height)),
  };
}

// NOTE: the rectangle between two points in fractions, whatever corner it started from. Drawn as
// is while a drag is in progress (#541: the box shows under the pointer before it is let go), so
// it is never null; `redactionFromDrag` decides whether what was let go is a box at all.
export function rectBetween(
  a: { x: number; y: number },
  b: { x: number; y: number },
): Redaction {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

// NOTE: a box dragged by (dx, dy) in fractions, kept whole inside the image: it slides along an
// edge it reaches instead of shrinking or leaving.
export function moveRedaction(r: Redaction, dx: number, dy: number): Redaction {
  return {
    ...r,
    x: Math.min(1 - r.width, Math.max(0, r.x + dx)),
    y: Math.min(1 - r.height, Math.max(0, r.y + dy)),
  };
}

export type RedactionCorner = "nw" | "ne" | "sw" | "se";

// NOTE: the corner opposite the one being dragged stays put; resizing is a drag from it to the
// pointer, so a corner pulled past the opposite one flips the box instead of inverting it.
export function anchorFor(r: Redaction, corner: RedactionCorner) {
  return {
    x: corner === "nw" || corner === "sw" ? r.x + r.width : r.x,
    y: corner === "nw" || corner === "ne" ? r.y + r.height : r.y,
  };
}

// NOTE: the keyboard way to place a box (#509): a new one starts in the middle of the image, arrow
// keys move it and Shift with an arrow resizes it, 2% of the image per press, always inside it.
export const KEYBOARD_REDACTION: Redaction = {
  x: 0.35,
  y: 0.35,
  width: 0.3,
  height: 0.3,
};
const STEP = 0.02;
export function nudgeRedaction(
  r: Redaction,
  key: string,
  resize: boolean,
): Redaction | null {
  const dx = key === "ArrowLeft" ? -STEP : key === "ArrowRight" ? STEP : 0;
  const dy = key === "ArrowUp" ? -STEP : key === "ArrowDown" ? STEP : 0;
  if (dx === 0 && dy === 0) return null;
  const clamp = (v: number, lo: number, hi: number) =>
    Math.min(hi, Math.max(lo, v));
  if (resize) {
    const width = clamp(r.width + dx, STEP, 1 - r.x);
    const height = clamp(r.height + dy, STEP, 1 - r.y);
    return { ...r, width, height };
  }
  return {
    ...r,
    x: clamp(r.x + dx, 0, 1 - r.width),
    y: clamp(r.y + dy, 0, 1 - r.height),
  };
}

// NOTE: a box in whole pixels that covers every pixel the fractional one touches: the origin rounds
// down and the far edge rounds up, so no column or row the preview hid is left in the image.
export function redactionPixels(r: Redaction, width: number, height: number) {
  const x0 = Math.floor(r.x * width);
  const y0 = Math.floor(r.y * height);
  const x1 = Math.ceil((r.x + r.width) * width);
  const y1 = Math.ceil((r.y + r.height) * height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// NOTE: base64 carries 3 bytes in 4 characters; the padding is the only correction.
export function dataUrlBytes(dataUrl: string): number {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

async function capturePage(): Promise<string> {
  const { domToPng } = await import("modern-screenshot");
  const root = document.documentElement;
  // NOTE: the visible part of the page, at 1x: what the person sees, at a size that fits the limit
  // far more often than a full-height page at the device's pixel ratio would.
  return domToPng(root, {
    width: window.innerWidth,
    height: window.innerHeight,
    scale: 1,
    backgroundColor: getComputedStyle(document.body).backgroundColor || null,
    style: {
      transform: `translate(${-window.scrollX}px, ${-window.scrollY}px)`,
    },
    // NOTE: the app scrolls inside main#main-content, not the window; without this the clone of a
    // scrolled container renders from its top instead of what is on screen.
    features: { restoreScrollPosition: true },
    filter: (node) =>
      !(node instanceof Element && node.hasAttribute(BUG_REPORT_UI_ATTR)),
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("the capture could not be decoded"));
    image.src = src;
  });
}

async function finalize(dataUrl: string, redactions: Redaction[]) {
  const image = await loadImage(dataUrl);
  const limit = BUG_REPORT_LIMITS.attachmentBytesMax;
  // NOTE: PNG first (sharp text); past the limit, JPEG, then smaller, until it fits. The redactions
  // are painted before any encoding, so no version of the image carries what they cover.
  let scale = 1;
  for (let attempt = 0; attempt < 6; attempt++) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d canvas");
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#000";
    for (const r of redactions) {
      const box = redactionPixels(r, canvas.width, canvas.height);
      ctx.fillRect(box.x, box.y, box.width, box.height);
    }
    for (const [type, quality] of [
      ["image/png", undefined],
      ["image/jpeg", 0.85],
    ] as const) {
      const out = canvas.toDataURL(type, quality);
      // NOTE: a browser without JPEG encoding answers PNG; the type is what came out.
      const contentType = out.slice(5, out.indexOf(";"));
      const size = dataUrlBytes(out);
      if (size <= limit) return { dataUrl: out, contentType, size };
    }
    scale *= 0.75;
  }
  throw new Error("the capture does not fit the attachment limit");
}

export const domCapture: CaptureTools = { capturePage, finalize };
