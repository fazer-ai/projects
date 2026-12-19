import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

// NOTE: fazer-ai/projects#1252, from fullstack-master#741 (ported there from collab#1336). A Radix tooltip or popover is placed against its
// trigger's box, and keeps no box of its own when the trigger loses one: with the trigger out of the
// page, or under a `display: none` (a row's actions shown on hover, `hidden group-hover:flex`, when
// the row stops being hovered under a pointer that did not move, so no pointerleave fires), the
// content is placed against a rect of zeros and lands in the top left corner, open, until something
// else closes it. Nothing in Radix closes it (docs/help-and-tooltips.md).
export function isShown(el: Element | null): boolean {
  if (!el?.isConnected) return false;
  // NOTE: `checkVisibility` answers for a `display: none` on any ancestor (Chrome 105, Firefox 106,
  // Safari 17.4); without it, an element that renders no box has no client rects.
  // fazer-ai/projects#1252: and a trigger under `visibility: hidden` (`invisible`, a row's actions
  // hidden that way) keeps its box but is not seen, so a box left open beside it points at nothing.
  if (typeof el.checkVisibility === "function")
    return el.checkVisibility({ visibilityProperty: true });
  if (el.getClientRects().length === 0) return false;
  return getComputedStyle(el).visibility !== "hidden";
}

// NOTE: the ref to put on the trigger. `close` runs, with the trigger, when the trigger stops being
// shown while `open` (taken out of the page, replaced by another element, or under a `display:
// none`), and when an open is asked for a trigger that is not shown (a delayed open whose trigger was
// hidden in the meantime). Closing goes through the owner's state, so the trigger that comes back
// finds it closed.
//
// `content` is the open box. It is hidden on the spot, before the close: positioned against a
// trigger with no box it is in the top left corner, and closed the usual way it would play its exit
// animation there (seen frame by frame by the verifier of #743, and in the collab app by a
// browser test). With `display: none` Radix's Presence unmounts it without the animation. The spot is the commit that takes the trigger out (its ref is cleared
// before anything is painted, and given back if the same element is set again in that commit), the
// ResizeObserver callback of a trigger whose box goes away (delivered in the same frame as the one
// that positions the box), and, for what neither sees (an inline trigger, which a ResizeObserver
// never reports), the next frame.
export function useTriggerShown(
  open: boolean,
  close: (trigger: HTMLElement | null) => void,
  content?: RefObject<HTMLElement | null>,
) {
  const [state, setTrigger] = useState<HTMLElement | null>(null);
  // NOTE: fazer-ai/projects#1252. The element the ref was last given, read in the commit that gives
  // it: a box open from the first render (`defaultOpen`, or `open` already true) finds its trigger
  // in the first layout effect, before the state that holds it has rendered.
  const given = useRef<HTMLElement | null>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const openRef = useRef(open);
  openRef.current = open;
  // NOTE: the element the box was opened on. Another one in its place did not open it (the same
  // element in a new commit did: React clears and sets a ref whose callback changed, as a child's
  // inline ref does on any render).
  const openedOn = useRef<HTMLElement | null>(null);
  const hiddenHere = useRef(false);

  const hide = useCallback(() => {
    const box = content?.current;
    if (!box) return;
    box.style.setProperty("display", "none");
    // NOTE: a box already closing is in its exit animation, which `display: none` cuts short with
    // no end Radix's Presence waits for: hidden, it would stay mounted, and its dismissable layer
    // would take the next Escape. Its end is reported, and Presence unmounts it.
    if (openRef.current) return;
    const name = getComputedStyle(box).animationName.split(",")[0]?.trim();
    if (!name || name === "none") return;
    const end = new Event("animationend", { bubbles: true });
    Object.defineProperty(end, "animationName", { value: name });
    box.dispatchEvent(end);
  }, [content]);

  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (!el && (openRef.current || content?.current?.isConnected)) {
        hide();
        hiddenHere.current = openRef.current;
      } else if (hiddenHere.current && el && el === openedOn.current) {
        content?.current?.style.removeProperty("display");
        hiddenHere.current = false;
      }
      given.current = el;
      setTrigger(el);
    },
    [hide, content],
  );

  // NOTE: a layout effect, so an open asked for a trigger that is not shown closes before the box
  // is painted. Closed, the box can still be on screen for its exit animation (Radix's Presence
  // keeps it until the animation ends), and a trigger that loses its box meanwhile (a Tab out of a
  // row whose actions show on focus hides them as the tooltip fades) would carry it to the corner
  // for the rest of it (seen by the verifier of collab#1339): it is watched the same way
  // until it unmounts, and only hidden, since it is already closing.
  useLayoutEffect(() => {
    const trigger = state ?? given.current;
    if (open) {
      openedOn.current ??= trigger;
    } else {
      openedOn.current = null;
      hiddenHere.current = false;
    }
    const lose = () => {
      hide();
      if (open) closeRef.current(trigger);
    };
    if (open && (trigger !== openedOn.current || !isShown(trigger))) {
      lose();
      return;
    }
    // NOTE: a box hidden while it faded out and still mounted (its animation end not reported, on a
    // browser that does not let it through) opens shown.
    if (open) content?.current?.style.removeProperty("display");
    const watching = () => open || !!content?.current?.isConnected;
    if (!watching()) return;
    let frame = 0;
    let watch: ResizeObserver | null = null;
    // NOTE: closed, the watch ends with the box: an observer left on every
    // trigger whose tooltip was ever opened would outlive it until the next open.
    const done = () => {
      cancelAnimationFrame(frame);
      watch?.disconnect();
    };
    const check = () => {
      if (!watching()) {
        done();
        return;
      }
      if (!isShown(trigger)) {
        done();
        lose();
        return;
      }
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    if (trigger && typeof ResizeObserver === "function") {
      watch = new ResizeObserver(() => {
        if (!watching()) {
          done();
          return;
        }
        if (isShown(trigger)) return;
        done();
        lose();
      });
      watch.observe(trigger);
    }
    return done;
  }, [open, state, hide, content]);

  return ref;
}
