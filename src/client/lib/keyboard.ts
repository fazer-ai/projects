import { useEffect, useId, useLayoutEffect, useRef } from "react";

// Small predicates shared by every keyboard handler that is not a form field's own.

// NOTE: an `<input>` whose type takes no text (a checkbox, a radio, a plain button) has nothing for
// a letter key to type INTO, so treating every `<input>` as editable blocked a row's own shortcuts
// the moment its checkbox (the row's first tab stop) had focus: `c`/`p` never reached
// `useShortcut()` because the dispatcher thought the checkbox was mid-edit (round 17 review). Only
// these are excluded; anything else (`text`, `email`, `number`, a future type browsers default to
// text-like behavior for) stays editable, the safer default for an unrecognized type.
const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    return !NON_TEXT_INPUT_TYPES.has((target as HTMLInputElement).type);
  }
  return target.isContentEditable;
}

// NOTE: a field text is edited in, where macOS gives Ctrl+A, E, K, D and others a meaning of their
// own. A <select> takes letters (typeahead) and no text, so it is editable above and not here.
export function isTextField(target: EventTarget | null): boolean {
  return isEditableTarget(target) && !(target instanceof HTMLSelectElement);
}

// NOTE: a dialog, a menu or a listbox owns the keys pressed inside it: a letter there is typeahead,
// or it belongs to whatever the dialog is about. Radix portals each of them to the end of <body>,
// so "inside" is a DOM question, not a React one.
const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

export function isInsideOverlay(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(OVERLAY_SELECTOR) !== null;
}

// NOTE: Escape reaches a Radix dialog BEFORE the element that has focus: DismissableLayer listens
// on the document in the capture phase. Anything inside a dialog that closes something of its own
// on Escape (a suggestion list, an inline editor) marks itself with this attribute while that
// something is open, and <Modal> leaves that Escape alone instead of closing the whole dialog.
export const CAPTURES_ESCAPE_ATTR = "data-captures-escape";

export function escapeIsCaptured(event: Event): boolean {
  const target = event.target;
  return (
    target instanceof Element &&
    target.closest(`[${CAPTURES_ESCAPE_ATTR}="true"]`) !== null
  );
}

// NOTE: a focused control that moves with the arrows itself keeps them, so no arrow shortcut takes
// them away (Codex r1 on #299, where the viewer's arrows changed the file from a Rendered/Source
// radio): a radio or a range, anything inside a widget whose keyboard model is the arrows, a media
// element's own controls, and an area that scrolls on the arrow's axis, or a control inside one.
const ARROW_WIDGETS =
  'audio, video, input[type="radio"], input[type="range"], [role="radiogroup"], [role="radio"], [role="slider"], [role="spinbutton"], [role="scrollbar"], [role="tablist"], [role="tab"], [role="listbox"], [role="menu"], [role="menubar"], [role="tree"], [role="treegrid"], [role="grid"]';
const SCROLLS = new Set(["auto", "scroll"]);

export function ownsArrowKeys(
  target: EventTarget | null,
  key: string,
): boolean {
  if (!key.startsWith("Arrow") || !(target instanceof Element)) return false;
  if (target.closest(ARROW_WIDGETS)) return true;
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  // NOTE: up to the dialog around the target, or the page's own scroller, which is not a control.
  for (
    let el: Element | null = target;
    el && el !== document.body && el !== document.documentElement;
    el = el.parentElement
  ) {
    const style = getComputedStyle(el);
    // NOTE: the shorthand too, which happy-dom does not expand into its longhands.
    const overflow =
      (horizontal ? style.overflowX : style.overflowY) || style.overflow;
    const room = horizontal
      ? el.scrollWidth > el.clientWidth
      : el.scrollHeight > el.clientHeight;
    if (SCROLLS.has(overflow) && room) return true;
    if (el.matches('[role="dialog"], [role="alertdialog"]')) break;
  }
  return false;
}

// NOTE: Radix hands Escape to the topmost layer only, and a toast is a layer: one raised while a
// dialog is open sits above it and took the dialog's Escape, closing itself and leaving the dialog
// open (fazer-ai/projects#302). A dialog that calls `useTakesEscapeUnderToast(onEscape)` and spreads
// its result on its content gets that Escape back: the toast's own Escape handler asks
// `passEscapeToDialog`, which picks the dialog and runs its `onEscape`, and the toast stays.
// The dialog is the nearest Escape owner around the focus, or, with the focus outside every layer
// (on <body>, once whatever held it unmounted), the topmost open dialog. A floating layer open inside
// it is above it and answers instead (each is portaled into the dialog's content, see
// docs/modals.md): a help popover or a date picker keeps the focus on its trigger, in the dialog
// itself, so focus alone cannot see it. Every popover takes the key back (`RadixPopover`, `Popover`),
// so an open picker closes and the toast stays (fazer-ai/projects#1366). A menu, a tooltip or any
// other layer that does not take it leaves the key with the toast.
export const TAKES_ESCAPE_UNDER_TOAST_ATTR = "data-takes-escape-under-toast";

// NOTE: the wrapper Radix puts around every floating layer it positions (dropdown, popover, select,
// hover card), whatever role that layer carries. The layer is its only child.
const POPPER_SELECTOR = "[data-radix-popper-content-wrapper]";
const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';
const escapeHandlers = new Map<string, (event: KeyboardEvent) => void>();

// NOTE: every Radix floating layer opened from inside a dialog is portaled into the dialog's content
// (`usePortalContainer`, fenced by portal-container-fence.test.ts), so an open one found in there is
// a layer stacked above the dialog, whether or not the focus went into it. Radix keeps its layer
// stack to itself; the DOM is the stack we can read. A layer leaving on its exit animation is
// `data-state="closed"` and no longer counts.
// The last one in document order is the newest, so the topmost.
function topmostLayerInside(owner: Element): Element | null {
  const open = Array.from(owner.querySelectorAll(POPPER_SELECTOR)).filter(
    (wrapper) =>
      wrapper.firstElementChild?.getAttribute("data-state") !== "closed",
  );
  return open.at(-1)?.firstElementChild ?? null;
}

// NOTE: a floating layer is the owner of everything in it, its own list of options (`role="listbox"`)
// included, as it is for Radix. Outside one, it is the nearest dialog, menu or listbox.
function nearestEscapeOwner(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  return (
    target.closest(POPPER_SELECTOR)?.firstElementChild ??
    target.closest(OVERLAY_SELECTOR)
  );
}

// NOTE: Radix portals each open dialog to the end of <body>, so the last open one in document order
// is the topmost. A popover is a dialog too and comes after the dialog it is portaled into, so an
// open one is the last.
function topmostOpenDialog(): Element | null {
  const open = Array.from(document.querySelectorAll(DIALOG_SELECTOR)).filter(
    (dialog) => dialog.getAttribute("data-state") !== "closed",
  );
  return open.at(-1) ?? null;
}

// NOTE: a popover is a Radix dialog too (`role="dialog"`, positioned inside the popper wrapper), but
// it is not modal and traps nothing, and a help popover's box takes no focus by design: where the
// focus is handed back, only a modal dialog counts (Codex r3 on #346). The card that reports a problem
// is counted too, though it says it is not modal: a toast closing gives the focus back to it (#1522).
export function topmostModalDialog(): HTMLElement | null {
  return openDialogsOutsidePoppers().at(-1) ?? null;
}

// NOTE: with that card open the page behind it stays in use, its shortcuts included.
export function isPageBehindModalDialog(): boolean {
  return openDialogsOutsidePoppers().some(
    (dialog) => dialog.getAttribute("aria-modal") !== "false",
  );
}

function openDialogsOutsidePoppers(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(DIALOG_SELECTOR),
  ).filter(
    (dialog) =>
      dialog.getAttribute("data-state") !== "closed" &&
      !dialog.closest("[data-radix-popper-content-wrapper]"),
  );
}

export function passEscapeToDialog(event: KeyboardEvent): boolean {
  const owner = nearestEscapeOwner(event.target) ?? topmostOpenDialog();
  const top = owner && (topmostLayerInside(owner) ?? owner);
  const onEscape = escapeHandlers.get(
    top?.getAttribute(TAKES_ESCAPE_UNDER_TOAST_ATTR) ?? "",
  );
  if (!onEscape) return false;
  onEscape(event);
  return true;
}

export function useTakesEscapeUnderToast(
  onEscape: (event: KeyboardEvent) => void,
) {
  const id = useId();
  const latest = useRef(onEscape);
  useLayoutEffect(() => {
    latest.current = onEscape;
  });
  useEffect(() => {
    escapeHandlers.set(id, (event) => latest.current(event));
    return () => {
      escapeHandlers.delete(id);
    };
  }, [id]);
  return { [TAKES_ESCAPE_UNDER_TOAST_ATTR]: id };
}
