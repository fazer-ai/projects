import {
  type MouseEvent,
  type PointerEvent,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Skeleton } from "@/client/components/Skeleton";
import { StageMessage } from "@/client/components/tasks/AttachmentPreviews";
import type { ViewerItem } from "@/client/components/tasks/attachmentViewerContext";
import { useShortcut } from "@/client/hooks/useShortcut";
import {
  clampView,
  FITTED,
  isZoomed,
  maxZoom,
  type Point,
  toggleZoom,
  wheelFactor,
  ZOOM_STEP,
  type ZoomFrame,
  type ZoomView,
  zoomAt,
} from "@/client/lib/imageZoom";
import { withOrganizationParam } from "@/client/lib/pageOrganization";
import { cn } from "@/client/lib/utils";

// The viewer's image (fazer-ai/projects#268) and its zoom (#1380, docs/attachments.md), which works like the
// browser's own image page: a click zooms at that point and another goes back, with the cursor saying which.
// The layout only ever fits the image; the zoom is a transform on top of it, so nothing around it moves.

const TAP_MS = 300;
const DOUBLE_TAP_PX = 40;
// NOTE: a press that moves less than this is still a click, or a tap: no hand holds still.
const SLOP_PX = { mouse: 4, touch: 10 };

export interface ImageStageHandle {
  zoomIn: () => void;
  zoomOut: () => void;
}

export interface ZoomLimits {
  canZoomIn: boolean;
  canZoomOut: boolean;
}

export const NO_ZOOM: ZoomLimits = { canZoomIn: false, canZoomOut: false };

// NOTE: Safari's own trackpad pinch, which sends no wheel event; no other browser has it.
interface GestureEvent extends UIEvent {
  scale: number;
  clientX: number;
  clientY: number;
}

export function ImageStage({
  item,
  name,
  scope,
  ref,
  onLimits,
}: {
  item: ViewerItem;
  name: string;
  scope: RefObject<Element | null>;
  // NOTE: the zoom buttons are in the viewer's header, which outlives the image, so that a button keeps the
  // keyboard's focus from one file to the next.
  ref: Ref<ImageStageHandle>;
  onLimits: (limits: ZoomLimits) => void;
}) {
  const { t } = useTranslation();
  const [state, setState] = useState<"loading" | "loaded" | "failed">(
    "loading",
  );
  const [view, setView] = useState<ZoomView>(FITTED);
  const [frame, setFrame] = useState<ZoomFrame | null>(null);
  const [dragging, setDragging] = useState(false);
  // NOTE: a step is animated; what follows the hand (wheel, drag, pinch) is not, or it would lag behind.
  const [animated, setAnimated] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);

  // NOTE: `offsetWidth` is the fitted size whatever the transform is.
  const measure = useCallback(() => {
    const stage = stageRef.current;
    const image = imageRef.current;
    if (!stage || !image) return;
    const next = {
      image: { width: image.offsetWidth, height: image.offsetHeight },
      stage: { width: stage.clientWidth, height: stage.clientHeight },
      naturalWidth: image.naturalWidth,
    };
    setFrame(next);
    setView((current) => clampView(current, next));
  }, []);

  const loaded = state === "loaded";
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!loaded || !stage) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [loaded, measure]);

  const fromCenter = useCallback((clientX: number, clientY: number): Point => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    return {
      x: clientX - box.left - box.width / 2,
      y: clientY - box.top - box.height / 2,
    };
  }, []);

  const jump = (next: (view: ZoomView, frame: ZoomFrame) => ZoomView) => {
    if (!frame) return;
    setAnimated(true);
    setView((v) => next(v, frame));
  };
  const zoomIn = () => jump((v, f) => zoomAt(v, v.zoom * ZOOM_STEP, f));
  const zoomOut = () => jump((v, f) => zoomAt(v, v.zoom / ZOOM_STEP, f));
  const fit = () => jump(() => FITTED);
  useImperativeHandle(ref, () => ({ zoomIn, zoomOut }));
  useShortcut("+", zoomIn, { scope, enabled: loaded });
  useShortcut("-", zoomOut, { scope, enabled: loaded });
  useShortcut("0", fit, { scope, enabled: loaded });

  const zoomed = isZoomed(view);
  const canZoomIn = frame !== null && view.zoom < maxZoom(frame);
  useEffect(() => {
    onLimits({ canZoomIn, canZoomOut: zoomed });
    return () => onLimits(NO_ZOOM);
  }, [onLimits, canZoomIn, zoomed]);

  const pointers = useRef(new Map<number, Point>());
  // NOTE: listeners of its own because React's wheel listener is passive, and the page would zoom too.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !frame) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const at = fromCenter(event.clientX, event.clientY);
      const factor = wheelFactor(
        event.deltaY,
        event.deltaMode,
        event.ctrlKey || event.metaKey,
      );
      setAnimated(false);
      setView((v) => zoomAt(v, v.zoom * factor, frame, at));
    };
    let scale = 1;
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      scale = 1;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      // NOTE: on an iPhone the fingers are pointers too, and those already zoom.
      if (pointers.current.size > 0) return;
      const gesture = event as GestureEvent;
      const factor = gesture.scale / scale;
      scale = gesture.scale;
      const at = fromCenter(gesture.clientX, gesture.clientY);
      setAnimated(false);
      setView((v) => zoomAt(v, v.zoom * factor, frame, at));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", onGestureStart);
    stage.addEventListener("gesturechange", onGestureChange);
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
    };
  }, [frame, fromCenter]);

  // NOTE: where a press started, until it moves past the slop. A press that ends there is a click or a tap.
  const press = useRef<(Point & { onImage: boolean }) | null>(null);
  const lastTap = useRef<(Point & { time: number }) | null>(null);
  const touched = useRef(false);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    // NOTE: Ctrl with the click opens the menu on a Mac, which can keep the release: the drag would never end.
    if (!frame || event.button !== 0 || event.ctrlKey) return;
    touched.current = event.pointerType === "touch";
    const at = fromCenter(event.clientX, event.clientY);
    press.current =
      pointers.current.size === 0
        ? { ...at, onImage: event.target === imageRef.current }
        : null;
    // NOTE: a fitted image is left to the mouse, which can drag it out to a folder.
    if (!touched.current && !zoomed) return;
    pointers.current.set(event.pointerId, at);
    // NOTE: from the press on, so that a drag that leaves the window at once is still followed and ended.
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const from = pointers.current.get(event.pointerId);
    if (!frame || !from) return;
    const to = fromCenter(event.clientX, event.clientY);
    const start = press.current;
    if (start) {
      const slop = touched.current ? SLOP_PX.touch : SLOP_PX.mouse;
      if (distance(start, to) < slop) return;
      press.current = null;
    }
    setDragging(true);
    setAnimated(false);
    const other = [...pointers.current].find(
      ([id]) => id !== event.pointerId,
    )?.[1];
    pointers.current.set(event.pointerId, to);
    if (!other) {
      setView((v) =>
        clampView(
          { ...v, x: v.x + to.x - from.x, y: v.y + to.y - from.y },
          frame,
        ),
      );
      return;
    }
    const before = distance(from, other);
    if (before === 0) return;
    const factor = distance(to, other) / before;
    setView((v) =>
      zoomAt(v, v.zoom * factor, frame, middle(from, other), middle(to, other)),
    );
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size === 0) setDragging(false);
    if (event.type === "pointercancel") press.current = null;
    if (event.pointerType !== "touch") return;
    const tap = press.current;
    const last = lastTap.current;
    press.current = null;
    lastTap.current = null;
    if (!tap) return;
    // NOTE: read from the pointers and not from `dblclick`, which a phone does not always send.
    if (
      last &&
      event.timeStamp - last.time < TAP_MS &&
      distance(last, tap) < DOUBLE_TAP_PX
    ) {
      jump((v, f) => toggleZoom(v, f, tap));
      return;
    }
    lastTap.current = { ...tap, time: event.timeStamp };
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const pressed = press.current;
    press.current = null;
    // NOTE: a tap also sends a click, but its end already took the press: a single one does nothing, like in a
    // phone's gallery. The press says where it was: a captured pointer sends its click to the stage.
    if (!pressed?.onImage) return;
    const at = fromCenter(event.clientX, event.clientY);
    if (distance(pressed, at) >= SLOP_PX.mouse) return;
    jump((v, f) => toggleZoom(v, f, pressed));
  };

  if (state === "failed") {
    return (
      <StageMessage>
        {t(
          "task.attachments.viewer.imageFailed",
          "Could not load this image. It may have been removed, or you may no longer see this task.",
        )}
      </StageMessage>
    );
  }
  return (
    // NOTE: it takes the viewer's padding back, so a zoomed image reaches the dialog's edges.
    // biome-ignore lint/a11y/noStaticElementInteractions: the pointer's way to zoom; the header's buttons and the keys do the same
    // biome-ignore lint/a11y/useKeyWithClickEvents: `+`, `-` and `0` are its keys
    <div
      ref={stageRef}
      data-zoomed={zoomed}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onClick={onClick}
      className={cn(
        "absolute inset-0 flex touch-none items-center justify-center overflow-hidden p-2 select-none sm:p-4",
        { "cursor-grabbing": dragging },
      )}
    >
      {state === "loading" && (
        <div role="status" className="absolute inset-4">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-full w-full" />
        </div>
      )}
      <img
        ref={imageRef}
        src={withOrganizationParam(item.url)}
        alt={name}
        draggable={!zoomed}
        onLoad={() => setState("loaded")}
        onError={() => setState("failed")}
        style={
          zoomed
            ? {
                transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`,
              }
            : undefined
        }
        className={cn("relative max-h-full max-w-full object-contain", {
          "opacity-0": state === "loading",
          "cursor-zoom-in": loaded && !zoomed,
          "cursor-zoom-out": zoomed && !dragging,
          "transition-transform duration-200 motion-reduce:transition-none":
            animated,
        })}
      />
    </div>
  );
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function middle(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
