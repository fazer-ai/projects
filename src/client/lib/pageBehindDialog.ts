import { useCallback, useRef } from "react";

// NOTE: fazer-ai/projects#334. A modal Radix dialog marks everything outside its content
// `aria-hidden` with `hideOthers` (the `aria-hidden` package), which leaves alone every element
// carrying `aria-live` and keeps its ancestors, so the page's own live regions (the board's task
// count, the offline banner) and the landmarks around them stayed in the accessibility tree behind
// every modal. This runs the same walk without that exception, around the topmost open dialog only.
// What stays exposed behind it: its own content, the toasts' viewport (marked with
// TOAST_VIEWPORT_ATTR, fazer-ai/projects#320) and a live region portaled straight to <body>, which is
// where Radix puts a toast's announcement. `aria-hidden` rather than `inert`: inert would also take
// the focus away from the element a closing dialog hands it back to (#314). See docs/modals.md.
export const TOAST_VIEWPORT_ATTR = "data-toast-viewport";
export const HIDDEN_BEHIND_DIALOG_ATTR = "data-hidden-behind-dialog";

// NOTE: the content of every modal dialog on the page, mounted until its exit animation ends.
const contents = new Set<Element>();
// NOTE: what this module hid, and only that: a node hidden by Radix or by its own markup is never
// exposed by us.
let hidden: Element[] = [];
let observer: MutationObserver | null = null;

// NOTE: Radix portals each dialog to the end of <body> when it opens, and refs attach in the same
// order, so the last content registered is the last in the DOM: the one on top, also when several
// open in the same render.
function topmost(): Element | null {
  return [...contents].at(-1) ?? null;
}

// NOTE: what to hide around `content`, as a list: the caller applies only the difference.
function toHideAround(content: Element): Element[] {
  const targets = new Set<Node>([
    content,
    ...document.querySelectorAll(`[${TOAST_VIEWPORT_ATTR}]`),
  ]);
  for (const child of document.body.children)
    if (child.hasAttribute("aria-live")) targets.add(child);
  const ancestors = new Set<Node>();
  for (const target of targets)
    for (
      let node = target.parentNode;
      node && !ancestors.has(node);
      node = node.parentNode
    )
      ancestors.add(node);

  const wanted: Element[] = [];
  const walk = (parent: Element) => {
    for (const child of parent.children) {
      if (targets.has(child)) continue;
      if (ancestors.has(child)) {
        walk(child);
        continue;
      }
      if (
        child.getAttribute("aria-hidden") === "true" &&
        !child.hasAttribute(HIDDEN_BEHIND_DIALOG_ATTR)
      )
        continue;
      wanted.push(child);
    }
  };
  walk(document.body);
  return wanted;
}

// NOTE: one application at a time, recomputed whenever the set of dialogs changes and whenever
// someone else moves an `aria-hidden` while one is open. That second trigger is Radix: its
// `hideOthers` runs in an effect after our ref, per dialog, so two dialogs mounted in one render
// hide each other (Codex r1 on #335), and its undo on close can expose what we had left to it.
// Only the difference is written, so a recomputation that changes nothing writes nothing and our
// own writes cannot feed the observer forever.
function reconcile() {
  const top = topmost();
  const wanted = top ? toHideAround(top) : [];
  const keep = new Set(wanted);
  for (const node of hidden)
    if (!keep.has(node)) {
      node.removeAttribute("aria-hidden");
      node.removeAttribute(HIDDEN_BEHIND_DIALOG_ATTR);
    }
  for (const node of wanted) {
    if (node.getAttribute("aria-hidden") !== "true")
      node.setAttribute("aria-hidden", "true");
    node.setAttribute(HIDDEN_BEHIND_DIALOG_ATTR, "");
  }
  hidden = wanted;
  if (top?.getAttribute("aria-hidden") === "true")
    top.removeAttribute("aria-hidden");
  if (!top) {
    observer?.disconnect();
    observer = null;
    return;
  }
  if (!observer) {
    observer = new MutationObserver(reconcile);
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["aria-hidden"],
      subtree: true,
    });
  }
}

// NOTE: a callback ref for a modal dialog's `Content`: counts it as open while the node is mounted,
// which is how long Radix's own `hideOthers` lasts (through the exit animation too).
export function useHidesPageBehind(): (node: HTMLElement | null) => void {
  const current = useRef<HTMLElement | null>(null);
  return useCallback((node: HTMLElement | null) => {
    if (current.current) contents.delete(current.current);
    current.current = node;
    if (node) contents.add(node);
    reconcile();
  }, []);
}
