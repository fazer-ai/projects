import {
  type CSSProperties,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";

// NOTE: whoever scrolls something into the row's view leaves this much past it, or it stops under the fade.
export const FADE_PX = 24;

// NOTE: a row that scrolls sideways hides what is past its edges with nothing to say so. This
// fades the edge that has more content behind it (both, in the middle of the row; none, when it
// all fits), as a mask on the row itself, so it works over any background. Measured on scroll and
// on every resize of the row or of its content.
export function useEdgeFade(
  ref: RefObject<HTMLElement | null>,
  // NOTE: what changes the row's children (the number of tabs), so a tab added later is observed
  // too and its width counts.
  childrenKey: unknown,
  onResize?: () => void,
) {
  const [edges, setEdges] = useState({ start: false, end: false });

  // biome-ignore lint/correctness/useExhaustiveDependencies: `childrenKey` is the trigger: a new child is observed only after the effect runs again
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth;
      const next = { start: el.scrollLeft > 1, end: el.scrollLeft < max - 1 };
      setEdges((prev) =>
        prev.start === next.start && prev.end === next.end ? prev : next,
      );
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    if (typeof ResizeObserver === "undefined")
      return () => el.removeEventListener("scroll", measure);
    const observer = new ResizeObserver(() => {
      measure();
      onResize?.();
    });
    observer.observe(el);
    for (const child of Array.from(el.children)) observer.observe(child);
    return () => {
      el.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [ref, childrenKey, onResize]);

  if (!edges.start && !edges.end) return { edges, style: undefined };
  const from = edges.start ? `transparent 0, black ${FADE_PX}px` : "black 0";
  const to = edges.end
    ? `black calc(100% - ${FADE_PX}px), transparent 100%`
    : "black 100%";
  const mask = `linear-gradient(to right, ${from}, ${to})`;
  const style: CSSProperties = { maskImage: mask, WebkitMaskImage: mask };
  return { edges, style };
}
