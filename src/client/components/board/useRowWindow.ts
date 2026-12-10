import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

// NOTE: how much of a list is mounted past the edges of what its scroller shows, in pixels.
export const ROW_OVERSCAN_PX = 480;
// NOTE: what an unmeasured row is taken to be, until the list has measured any of its own.
const DEFAULT_ROW_PX = 36;
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (
    let node = element.parentElement;
    node !== null;
    node = node.parentElement
  ) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

export interface RowWindow {
  ref: (element: HTMLUListElement | null) => void;
  // NOTE: the rows to mount, in order: the ones in (or near) the scroller's view and the pinned
  // ones. null mounts them all: a list that is not laid out (no scroller, or one with no height)
  // has no view to window.
  shown: number[] | null;
  // NOTE: the height of the rows `start` to `end` (not included), measured where the list has
  // seen them and estimated where it has not: the room a run of unmounted rows keeps.
  gap: (start: number, end: number) => number;
}

// The window of a long list (#102): only the rows in and near the view of the list's scroller are
// mounted, and the rest keep their room as empty space, so a project of hundreds of tasks renders
// and rereads a screenful of rows rather than all of them. Rows can differ in height (a phone wraps
// a row's details, the density changes it), so each row's height is measured once it has been
// mounted and estimated from the ones measured until then. `keys` names each row (its task id) and
// `pinned` lists the ones that stay mounted wherever they are: the row being dragged, the one
// holding the focus.
export function useRowWindow(
  keys: readonly string[],
  pinned: readonly string[] = [],
): RowWindow {
  const [list, setList] = useState<HTMLUListElement | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [range, setRange] = useState<{ start: number; end: number } | null>(
    // NOTE: none before the list has been placed once: its first layout effect works out the window
    // from where the list actually sits, in the same commit, before anything is painted. Rows
    // mounted ahead of that were a screenful for EVERY list, and a board grouped into many (My
    // tasks' due groups, past a few hundred tasks) mounted a screenful for each of them, most below
    // the fold (fazer-ai/projects#106).
    () => ({ start: 0, end: 0 }),
  );
  const heights = useRef(new Map<string, number>());
  const measuredTotal = useRef(0);
  // NOTE: bumped to render again when the heights changed under a range that did not: the gaps are
  // worked out from the heights at render time.
  const [, setMeasured] = useState(0);
  const keysRef = useRef(keys);
  keysRef.current = keys;

  const heightOf = useCallback((key: string) => {
    const known = heights.current.get(key);
    if (known !== undefined) return known;
    return heights.current.size === 0
      ? DEFAULT_ROW_PX
      : measuredTotal.current / heights.current.size;
  }, []);

  const compute = useCallback(() => {
    if (!list) return;
    const view = scroller;
    if (!view || view.clientHeight === 0) {
      setRange(null);
      return;
    }
    const top =
      list.getBoundingClientRect().top - view.getBoundingClientRect().top;
    const from = -top - ROW_OVERSCAN_PX;
    const to = -top + view.clientHeight + ROW_OVERSCAN_PX;
    const current = keysRef.current;
    let offset = 0;
    let start = current.length;
    let end = current.length;
    for (let index = 0; index < current.length; index++) {
      const height = heightOf(current[index] as string);
      if (start === current.length && offset + height > from) start = index;
      if (offset >= to) {
        end = index;
        break;
      }
      offset += height;
    }
    setRange((previous) =>
      previous && previous.start === start && previous.end === end
        ? previous
        : { start, end: Math.max(start, end) },
    );
  }, [list, scroller, heightOf]);

  const ref = useCallback((element: HTMLUListElement | null) => {
    setList(element);
    setScroller(element ? scrollerOf(element) : null);
  }, []);

  // NOTE: after every render: the rows just mounted are measured, and the window is worked out
  // again for what the list now holds. A height that changed renders again even when the range
  // holds, or the gaps would keep the old heights (Codex r1 on #103).
  useLayoutEffect(() => {
    if (!list) return;
    let changed = false;
    for (const child of list.children) {
      const key = (child as HTMLElement).dataset.taskId;
      if (key === undefined || !(child instanceof HTMLElement)) continue;
      const height = child.offsetHeight;
      const known = heights.current.get(key);
      if (height > 0 && known !== height) {
        measuredTotal.current += height - (known ?? 0);
        heights.current.set(key, height);
        changed = true;
      }
    }
    compute();
    if (changed) setMeasured((count) => count + 1);
  });

  useEffect(() => {
    if (!scroller) return;
    let frame: number | null = null;
    const onChange = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        compute();
      });
    };
    // NOTE: a new width reflows the rows (a phone's two-line row is one line on a wider page), so
    // every height measured before is dropped and the mounted rows are measured again. That takes a
    // render of its own: the window worked out from the estimates alone can come out the same, and
    // then nothing would render, measure the rows or redraw the gaps (Codex r5 on #103).
    let width = scroller.clientWidth;
    const onResize = () => {
      if (scroller.clientWidth !== width) {
        width = scroller.clientWidth;
        heights.current.clear();
        measuredTotal.current = 0;
        setMeasured((count) => count + 1);
      }
      onChange();
    };
    scroller.addEventListener("scroll", onChange, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(onResize);
    observer?.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onChange);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scroller, compute]);

  let shown: number[] | null = null;
  if (range !== null) {
    const indices = new Set<number>();
    for (
      let index = range.start;
      index < Math.min(range.end, keys.length);
      index++
    )
      indices.add(index);
    for (const key of pinned) {
      const index = keys.indexOf(key);
      if (index !== -1) indices.add(index);
    }
    shown = [...indices].sort((a, b) => a - b);
  }

  const gap = (start: number, end: number) => {
    let total = 0;
    for (let index = start; index < end; index++)
      total += heightOf(keys[index] as string);
    return total;
  };

  return { ref, shown, gap };
}
