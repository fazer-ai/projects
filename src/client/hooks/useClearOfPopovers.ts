import { type RefObject, useLayoutEffect } from "react";

const POPPER = "[data-radix-popper-content-wrapper]";
// NOTE: how close a box may come to a toast before the toast gives way; the list pads itself by 16px.
const GAP_PX = 8;

export interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

// NOTE: how far from the bottom of the window the list stands so that it covers none of the boxes: right
// above the one in its way, or above the next one when that place is taken too. With no room above, it
// stays at the bottom.
export function raiseOver(
  list: { height: number; left: number; right: number },
  boxes: readonly Box[],
  windowHeight: number,
): number {
  let floor = windowHeight;
  for (let step = 0; step <= boxes.length; step++) {
    const top = floor - list.height + GAP_PX;
    const inTheWay = boxes.filter(
      (box) =>
        box.left < list.right &&
        box.right > list.left &&
        box.top < floor &&
        box.bottom > top,
    );
    if (inTheWay.length === 0) return windowHeight - floor;
    floor = Math.min(...inTheWay.map((box) => box.top));
    if (floor < list.height) return 0;
  }
  return 0;
}

// NOTE: fazer-ai/projects#1488. The toasts sit over everything, in the corner, and a picker opened there
// had its last option under one. The toast is the one that moves: the box is what the person is using,
// and it never changes place because of a notice. A tooltip is not such a box. See docs/modals.md.
export function useClearOfPopovers(
  listRef: RefObject<HTMLElement | null>,
  active: boolean,
) {
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!active || !list) return;
    let watched: Element[] = [];
    const place = () => {
      const { left, right } = list.getBoundingClientRect();
      const raise = raiseOver(
        { height: list.offsetHeight, left, right },
        watched.map((box) => box.getBoundingClientRect()),
        window.innerHeight,
      );
      list.style.bottom = raise > 0 ? `${raise}px` : "";
    };
    const sizes = new ResizeObserver(place);
    // NOTE: Radix places a box by its style, so that is what says it moved.
    const moves = new MutationObserver(place);
    const watch = () => {
      const now = [...document.querySelectorAll(POPPER)].filter(
        (box) => !box.querySelector("[role=tooltip]"),
      );
      if (
        now.length === watched.length &&
        now.every((box, index) => box === watched[index])
      )
        return;
      watched = now;
      sizes.disconnect();
      moves.disconnect();
      sizes.observe(list);
      for (const box of watched) {
        sizes.observe(box);
        moves.observe(box, { attributeFilter: ["style"] });
      }
      place();
    };
    const mounts = new MutationObserver(watch);
    sizes.observe(list);
    mounts.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", place);
    watch();
    return () => {
      mounts.disconnect();
      moves.disconnect();
      sizes.disconnect();
      window.removeEventListener("resize", place);
      list.style.bottom = "";
    };
  }, [active, listRef]);
}
