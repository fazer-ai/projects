import type { Page } from "playwright";

// NOTE: fazer-ai/projects#194. Finds every visible interactive control that another element paints
// over, in a real browser. happy-dom has no layout, so the unit suite cannot see this class of bug
// (#97, #194): a decorative layer that sits on top of a control and hides part of it.
//
// How: every element and pseudo-element is made hit-testable first (`pointer-events: auto`), since
// the layers that cause this are decorative and usually `pointer-events: none` (the sticky header's
// `before:` strip in #194), which `elementFromPoint` would otherwise look straight through. Then, for
// each control, a few points just inside its edges and its center are hit-tested; a hit on an
// element that is neither the control, inside it, nor one of its ancestors, and that paints at that
// point (a background on itself or on a pseudo-element, or an image), is an occlusion. Points that
// an ancestor's overflow clips away, or that fall outside the viewport, are not checked: a control
// scrolled out of its scroller is hidden on purpose, not covered.
const CONTROLS = [
  "button",
  "a[href]",
  "input:not([type=hidden])",
  "select",
  "textarea",
  "[role=button]",
  "[role=tab]",
  "[role=radio]",
  "[role=switch]",
  "[role=checkbox]",
  "[role=combobox]",
  "[role=menuitem]",
  // NOTE: a label that wraps its input is what is clicked when the input is visually hidden (each
  // segment of a SegmentedControl is a label around an `sr-only` radio of 1px, which the size
  // check skips), so the label is examined as the control (fazer-ai/projects#198).
  "label:has(input)",
].join(",");

function findOcclusions(selector: string): string[] {
  const style = document.createElement("style");
  style.textContent =
    "*, *::before, *::after { pointer-events: auto !important; }" +
    // NOTE: the probe below hit-tests one box of an element at a time: its own, or one pseudo.
    "[data-occlusion-probe], [data-occlusion-probe]::before, [data-occlusion-probe]::after { pointer-events: none !important; }" +
    '[data-occlusion-probe="self"], [data-occlusion-probe="::before"]::before, [data-occlusion-probe="::after"]::after { pointer-events: auto !important; }';
  document.head.append(style);
  try {
    // NOTE: only a fourth component is an alpha; `rgb(0, 0, 0)` is opaque black (Codex r3 on #195).
    const transparent = (color: string) => {
      if (color === "transparent") return true;
      const parts = color.match(/\(([^)]*)\)/)?.[1]?.split(/[\s,/]+/) ?? [];
      return parts.length === 4 && Number.parseFloat(parts[3] ?? "1") === 0;
    };
    // NOTE: a layer at opacity 0, or inside one, paints nothing even with a background.
    const invisible = (el: Element) => {
      for (let node: Element | null = el; node; node = node.parentElement) {
        if (Number(getComputedStyle(node).opacity) === 0) return true;
      }
      return false;
    };
    // NOTE: the hit can come from any of the element's boxes, so only a box that is at the point
    // (Codex r5 on #195) and above the control there (Codex r7) counts: a transparent overlay is not
    // paint because its `::after` is painted elsewhere, nor a sibling whose background sits below a
    // positioned control while only its transparent pseudo-element is above it.
    const above = (
      el: Element,
      pseudo: string | null,
      control: Element,
      x: number,
      y: number,
    ) => {
      el.setAttribute("data-occlusion-probe", pseudo ?? "self");
      try {
        const stack = document.elementsFromPoint(x, y);
        const at = stack.indexOf(el);
        const own = stack.findIndex(
          (hit) => hit === control || control.contains(hit),
        );
        return at !== -1 && (own === -1 || at < own);
      } finally {
        el.removeAttribute("data-occlusion-probe");
      }
    };
    // NOTE: an ancestor's own background is what the control sits on, never a cover, but its
    // pseudo-elements can be drawn above the control (Codex r7 on #195).
    const paints = (el: Element, control: Element, x: number, y: number) => {
      if (invisible(el)) return false;
      if (/^(IMG|SVG|CANVAS|VIDEO)$/i.test(el.tagName)) return true;
      const ancestor = el.contains(control);
      for (const pseudo of [null, "::before", "::after"]) {
        if (ancestor && !pseudo) continue;
        const cs = getComputedStyle(el, pseudo);
        if (pseudo && (cs.content === "none" || cs.content === "normal")) {
          continue;
        }
        // NOTE: a box (the element's own or a pseudo-element's) that is hidden or at opacity 0
        // paints no background (Codex r4 on #195).
        if (cs.visibility !== "visible" || Number(cs.opacity) === 0) continue;
        if (
          (!transparent(cs.backgroundColor) || cs.backgroundImage !== "none") &&
          above(el, pseudo, control, x, y)
        ) {
          return true;
        }
      }
      return false;
    };
    const describe = (el: Element) => {
      const label =
        el.getAttribute("aria-label") ??
        (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 30);
      const cls = String(el.getAttribute("class") ?? "")
        .split(/\s+/)
        .slice(0, 4)
        .join(".");
      return `${el.tagName.toLowerCase()}${cls ? `.${cls}` : ""}${label ? ` "${label}"` : ""}`;
    };
    // NOTE: a point is visible only when every ancestor that clips (overflow other than visible)
    // contains it; otherwise the control is scrolled or cut out of view on purpose.
    const visibleAt = (el: Element, x: number, y: number) => {
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false;
      for (let node = el.parentElement; node; node = node.parentElement) {
        const cs = getComputedStyle(node);
        if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
        // NOTE: overflow clips at the padding box, inside the border and any scrollbar: a tab with
        // `-mb-px` in a tab bar with `overflow-y: hidden` and a bottom border has its last pixel cut
        // off, not covered (measured in the task panel, fazer-ai/projects#198). Computed from the
        // borders, since `clientHeight` is rounded to a whole pixel.
        const r = node.getBoundingClientRect();
        const border = (side: string) =>
          Number.parseFloat(cs.getPropertyValue(`border-${side}-width`)) || 0;
        const scrollbarX = Math.max(
          0,
          node.offsetWidth -
            node.clientWidth -
            border("left") -
            border("right"),
        );
        const scrollbarY = Math.max(
          0,
          node.offsetHeight -
            node.clientHeight -
            border("top") -
            border("bottom"),
        );
        if (
          x < r.left + border("left") ||
          x >= r.right - border("right") - (scrollbarX > 1 ? scrollbarX : 0) ||
          y < r.top + border("top") ||
          y >= r.bottom - border("bottom") - (scrollbarY > 1 ? scrollbarY : 0)
        ) {
          return false;
        }
      }
      return true;
    };
    // NOTE: an icon drawn over a control by its own wrapper (the check glyph on a task's checkbox)
    // is part of the control, not a cover: a sibling graphic hidden from assistive tech and drawn
    // inside the control's box, smaller than it. A sibling graphic that spans the control is a
    // cover like any other (Codex r9 on #195).
    const ownGlyph = (el: Element, hit: Element) => {
      const glyph = hit.closest("svg, img") ?? hit;
      if (!/^(svg|img)$/i.test(glyph.tagName)) return false;
      if (glyph.parentElement !== el.parentElement) return false;
      if (glyph.getAttribute("aria-hidden") !== "true") return false;
      const g = glyph.getBoundingClientRect();
      const c = el.getBoundingClientRect();
      return (
        g.left >= c.left &&
        g.right <= c.right &&
        g.top >= c.top &&
        g.bottom <= c.bottom &&
        g.width * g.height < c.width * c.height
      );
    };
    // NOTE: a sticky element that is stuck covers what scrolls under it by design (the Gantt's title
    // column over the bars once the chart scrolls to today, a section header over its rows). One
    // that is NOT stuck has no business on top of anything: that is #194, the header's strip over
    // the toolbar with nothing scrolled. Stuck is measured, not inferred from a scroll offset: the
    // element sits elsewhere than it would as static. A `top: 0` header in a chart scrolled only
    // sideways is not displaced, so it is not exempt (Codex r11 on #195).
    const stuck = (hit: Element) => {
      for (let node: Element | null = hit; node; node = node.parentElement) {
        if (getComputedStyle(node).position !== "sticky") continue;
        if (!(node instanceof HTMLElement)) return false;
        const at = node.getBoundingClientRect();
        const value = node.style.getPropertyValue("position");
        const priority = node.style.getPropertyPriority("position");
        node.style.setProperty("position", "static", "important");
        const unstuck = node.getBoundingClientRect();
        node.style.setProperty("position", value, priority);
        if (!value) node.style.removeProperty("position");
        return (
          Math.abs(at.left - unstuck.left) > 0.5 ||
          Math.abs(at.top - unstuck.top) > 0.5
        );
      }
      return false;
    };
    // NOTE: an open popover or menu floats over the page by design; it covers what is under it, and
    // the controls inside it are examined like any other (fazer-ai/projects#198).
    const floating = (el: Element, hit: Element) => {
      const layer = hit.closest("[data-radix-popper-content-wrapper]");
      return !!layer && !layer.contains(el);
    };
    const dialogs = [
      ...document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
    ].filter((dialog) => {
      const box = dialog.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && !invisible(dialog);
    });
    const active = dialogs.at(-1);
    const found: string[] = [];
    for (const el of document.querySelectorAll(selector)) {
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility !== "visible" || invisible(el)) continue;
      // NOTE: with a layer open (a dialog, the mobile drawer, a popover) the page behind it is
      // covered on purpose, so only the active layer is examined: the topmost open dialog, and
      // nothing marked `aria-hidden` or `inert`. Not `aria-hidden` alone: Radix spares from it every
      // ancestor of an `aria-live` region, and the app root holds one, so the page behind the task
      // panel is not marked (measured, fazer-ai/projects#198).
      if (el.closest('[aria-hidden="true"], [inert]')) continue;
      if (active && !active.contains(el)) continue;
      // NOTE: an `sr-only` element (a skip link before it is focused) is clipped to nothing, though
      // its padding still gives it a box.
      if (
        /inset\(50%\)/.test(cs.clipPath) ||
        /rect\(0(px)?,? 0/.test(cs.clip)
      ) {
        continue;
      }
      // NOTE: sampled per box fragment: a link that wraps is several line boxes, and points of
      // their union can fall beside its shorter last line, on a neighbour (Codex r8 on #195).
      // NOTE: 1px in from each edge: inside a 1px overlap (the #194 strip over "Todas / Hoje / 7
      // dias" on main), outside the pixel a fractional edge that only touches the control is snapped
      // to (0.5px reported every touching neighbour).
      const inset = 1;
      const points: [number, number][] = [...el.getClientRects()]
        .filter((f) => f.width >= 4 && f.height >= 4)
        .flatMap((f): [number, number][] => [
          [f.left + f.width / 2, f.top + inset],
          [f.left + f.width / 2, f.bottom - inset],
          [f.left + inset, f.top + f.height / 2],
          [f.right - inset, f.top + f.height / 2],
          [f.left + f.width / 2, f.top + f.height / 2],
        ]);
      for (const [x, y] of points) {
        if (!visibleAt(el, x, y)) continue;
        // NOTE: the whole stack at the point, top first, down to the control: a transparent wrapper
        // on top of an opaque layer must not hide the layer (Codex r1 on #195).
        const stack = document.elementsFromPoint(x, y);
        const own = stack.findIndex((hit) => hit === el || el.contains(hit));
        const cover = stack
          .slice(0, own === -1 ? stack.length : own)
          .find(
            (hit) =>
              paints(hit, el, x, y) &&
              !ownGlyph(el, hit) &&
              !stuck(hit) &&
              !floating(el, hit),
          );
        if (!cover) continue;
        found.push(
          `${describe(el)} is covered at (${Math.round(x)}, ${Math.round(y)}) by ${describe(cover)}`,
        );
        break;
      }
    }
    return found;
  } finally {
    style.remove();
  }
}

export function occlusions(page: Page): Promise<string[]> {
  return page.evaluate(findOcclusions, CONTROLS);
}
