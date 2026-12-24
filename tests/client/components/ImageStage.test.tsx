import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef, useState } from "react";
import {
  ImageStage,
  type ImageStageHandle,
  NO_ZOOM,
} from "@/client/components/tasks/ImageStage";

// NOTE: fazer-ai/projects#1380. The DOM of the tests has no layout, so the boxes are given: a 4000 x 2000
// image fitted at 1000 x 500 in a stage of 1000 x 700 at the page's corner.
const BOXES = {
  offsetWidth: 1000,
  offsetHeight: 500,
  clientWidth: 1000,
  clientHeight: 700,
};
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  for (const [key, value] of Object.entries(BOXES)) {
    saved.set(key, Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      get: () => value,
    });
  }
});

afterEach(() => {
  cleanup();
  for (const [key, descriptor] of saved) {
    if (descriptor) {
      Object.defineProperty(HTMLElement.prototype, key, descriptor);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, key);
    }
  }
  saved.clear();
});

// NOTE: the viewer's header in small: the buttons' own look is in AttachmentViewer.tsx.
function Harness() {
  const scope = useRef<HTMLDivElement>(null);
  const image = useRef<ImageStageHandle>(null);
  const [zoom, setZoom] = useState(NO_ZOOM);
  return (
    <div ref={scope} role="dialog" aria-label="viewer">
      <button
        type="button"
        aria-disabled={!zoom.canZoomIn}
        onClick={() => image.current?.zoomIn()}
      >
        in
      </button>
      <button
        type="button"
        aria-disabled={!zoom.canZoomOut}
        onClick={() => image.current?.zoomOut()}
      >
        out
      </button>
      <ImageStage
        item={{
          id: "1",
          fileName: "a.png",
          url: "http://localhost/a.png",
          kind: "image",
        }}
        name="a.png"
        scope={scope}
        ref={image}
        onLimits={setZoom}
      />
    </div>
  );
}

function open() {
  render(<Harness />);
  const image = screen.getByRole("img") as HTMLImageElement;
  Object.defineProperty(image, "naturalWidth", { value: 4000 });
  const stage = image.parentElement as HTMLElement;
  stage.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 700);
  const captured: number[] = [];
  stage.setPointerCapture = (id) => captured.push(id);
  fireEvent.load(image);
  return {
    image,
    stage,
    captured,
    zoomIn: screen.getByRole("button", { name: "in" }),
    zoomOut: screen.getByRole("button", { name: "out" }),
    scale: () => Number(/scale\((.+)\)/.exec(image.style.transform)?.[1] ?? 1),
  };
}

// NOTE: the tests' DOM drops the modifiers and the position from a wheel event's init.
function wheel(target: Element, init: WheelEventInit) {
  const event = new WheelEvent("wheel", {
    deltaY: init.deltaY,
    bubbles: true,
    cancelable: true,
  });
  for (const [key, value] of Object.entries(init)) {
    Object.defineProperty(event, key, { value });
  }
  return fireEvent(target, event);
}

const touch = (pointerId: number, clientX: number, clientY: number) => ({
  pointerId,
  clientX,
  clientY,
  pointerType: "touch",
  button: 0,
});
const mouse = (clientX: number, clientY = 350) => ({
  pointerId: 9,
  pointerType: "mouse",
  button: 0,
  clientX,
  clientY,
});

function click(target: Element, x: number, to = x) {
  fireEvent.pointerDown(target, mouse(x));
  if (to !== x) fireEvent.pointerMove(target, mouse(to));
  fireEvent.pointerUp(target, mouse(to));
  fireEvent.click(target, { clientX: to, clientY: 350 });
}

describe("ImageStage", () => {
  test("a click zooms at that point and another goes back, and the cursor says which", () => {
    const { image, scale } = open();
    expect(image).toHaveClass("cursor-zoom-in");
    click(image, 750);
    // NOTE: 250 px right of the center, which stays there: the center goes 3 times that to the left.
    expect(image.style.transform).toBe("translate(-750px, 0px) scale(4)");
    expect(image).toHaveClass("cursor-zoom-out");
    // NOTE: a hand that shakes 2 px is still clicking.
    click(image, 500, 502);
    expect(scale()).toBe(1);
    expect(image).toHaveClass("cursor-zoom-in");
  });

  test("a click beside the image does nothing", () => {
    const { stage, scale } = open();
    click(stage, 500);
    expect(scale()).toBe(1);
  });

  test("the end of a drag is not a click, and the image stops at its edge", () => {
    const { image, captured } = open();
    click(image, 500);
    fireEvent.pointerDown(image, mouse(500));
    // NOTE: held before it moves, or a drag that leaves the window at once would never end.
    expect(captured).toEqual([9]);
    fireEvent.pointerUp(image, mouse(500));
    click(image, 500, 400);
    expect(image).toHaveClass("cursor-zoom-out");
    expect(image.style.transform).toBe("translate(-100px, 0px) scale(4)");
    click(image, 500, -9000);
    expect(image.style.transform).toBe("translate(-1500px, 0px) scale(4)");
    fireEvent.pointerMove(image, mouse(0));
    expect(image.style.transform).toBe("translate(-1500px, 0px) scale(4)");
  });

  test("a Mac's Ctrl+click, whose release the menu may keep, leaves no drag behind", () => {
    const { image, scale } = open();
    click(image, 500);
    fireEvent.pointerDown(image, { ...mouse(500), ctrlKey: true });
    fireEvent.pointerMove(image, mouse(400));
    expect(image.style.transform).toBe("translate(0px, 0px) scale(4)");
    click(image, 500);
    expect(scale()).toBe(1);
  });

  test("a fitted image is left to the browser's own drag, whose end is not a click either", () => {
    const { image, captured, scale } = open();
    expect(image).toHaveAttribute("draggable", "true");
    fireEvent.pointerDown(image, mouse(500));
    fireEvent.pointerMove(image, mouse(400));
    fireEvent.pointerCancel(image, mouse(400));
    fireEvent.click(image, { clientX: 500, clientY: 350 });
    expect(captured).toEqual([]);
    expect(scale()).toBe(1);
    click(image, 500);
    expect(image).toHaveAttribute("draggable", "false");
  });

  test("the buttons and the keys step the zoom, and each button is off at its end", () => {
    const { zoomIn, zoomOut, scale } = open();
    expect(zoomOut).toHaveAttribute("aria-disabled", "true");
    expect(zoomIn).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(zoomIn);
    fireEvent.keyDown(zoomIn, { key: "+" });
    expect(scale()).toBe(2.25);
    fireEvent.click(zoomOut);
    expect(scale()).toBe(1.5);
    fireEvent.keyDown(zoomIn, { key: "-" });
    expect(scale()).toBe(1);
    for (let i = 0; i < 8; i++) fireEvent.click(zoomIn);
    expect(scale()).toBe(8);
    expect(zoomIn).toHaveAttribute("aria-disabled", "true");
    expect(zoomOut).toHaveAttribute("aria-disabled", "false");
    fireEvent.keyDown(zoomIn, { key: "0" });
    expect(scale()).toBe(1);
  });

  test("the wheel zooms at the pointer, with or without Ctrl, instead of the page", () => {
    const { image, stage, scale } = open();
    // NOTE: false: the page's own scroll or zoom was prevented.
    expect(wheel(stage, { deltaY: -120, clientX: 1000, clientY: 350 })).toBe(
      false,
    );
    expect(scale()).toBeCloseTo(1.27, 2);
    // NOTE: the right edge was under the pointer and still is.
    expect(image.style.transform).toStartWith("translate(-135");
    expect(
      wheel(stage, {
        deltaY: 120,
        ctrlKey: true,
        clientX: 500,
        clientY: 350,
      }),
    ).toBe(false);
    expect(scale()).toBe(1);
  });

  test("two quick taps on one spot toggle once; one tap, or two apart in place or in time, do not", () => {
    const { image, scale } = open();
    const tap = (x: number, id: number, timeStamp: number) => {
      fireEvent.pointerDown(image, touch(id, x, 350));
      const up = createEvent.pointerUp(image, touch(id, x, 350));
      Object.defineProperty(up, "timeStamp", { value: timeStamp });
      fireEvent(image, up);
      // NOTE: the browser sends a click after every tap.
      fireEvent.click(image, { clientX: x, clientY: 350 });
    };
    tap(100, 1, 1000);
    tap(800, 2, 1100);
    tap(800, 3, 1600);
    expect(scale()).toBe(1);
    tap(805, 4, 1700);
    expect(scale()).toBe(4);
  });

  test("two fingers apart zoom, and the one left on the screen keeps dragging", () => {
    const { image, stage } = open();
    fireEvent.pointerDown(stage, touch(1, 400, 350));
    fireEvent.pointerDown(stage, touch(2, 600, 350));
    fireEvent.pointerMove(stage, touch(1, 200, 350));
    fireEvent.pointerMove(stage, touch(2, 800, 350));
    expect(image.style.transform).toBe("translate(0px, 0px) scale(3)");
    fireEvent.pointerUp(stage, touch(1, 200, 350));
    fireEvent.pointerMove(stage, touch(2, 850, 370));
    expect(image.style.transform).toBe("translate(50px, 20px) scale(3)");
  });
});
