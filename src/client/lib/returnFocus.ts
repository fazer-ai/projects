import { useCallback, useRef } from "react";
import { topmostModalDialog } from "@/client/lib/keyboard";

// NOTE: fazer-ai/projects#314. A Radix dialog only returns focus to its own `Dialog.Trigger`: its
// `onCloseAutoFocus` cancels FocusScope's return to the element that was focused before and then
// focuses `triggerRef`, which is null for a dialog opened by code (every `useModalController`, the
// discard confirmation). Focus fell to <body>, and a keyboard user lost their place. This hook
// records what had focus when the dialog opened and puts it back on close, or the nearest place
// that still exists: the dialog still open on top (the one the opener lived in, when this one was
// nested), then the page's <main>. Never <body>.

const DIALOG_CLOSING =
  '[role="dialog"][data-state="closed"], [role="alertdialog"][data-state="closed"]';

// NOTE: a menu item that opens a dialog (a row's Delete) unmounts with its menu in the same commit
// that mounts the dialog, so the item is gone by the time the dialog closes. The control the user
// returns to is the menu's trigger, the element whose `aria-controls` names the menu (Radix sets it
// while the menu is open). A submenu's trigger lives in the parent menu, hence the loop.
function openerOf(active: Element | null): HTMLElement | null {
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  let element = active;
  for (;;) {
    const menu = element.closest<HTMLElement>('[role="menu"][id]');
    if (!menu) return element;
    const trigger = Array.from(
      document.querySelectorAll<HTMLElement>("[aria-controls]"),
    ).find(
      (candidate) =>
        candidate.getAttribute("aria-controls") === menu.id &&
        !menu.contains(candidate),
    );
    if (!trigger) return element;
    element = trigger;
  }
}

// NOTE: `focus()` on something that cannot take it (disabled, inert, hidden) does nothing and says
// nothing, so the answer is read back from `document.activeElement`. A dialog still fading out
// (`data-state="closed"`, a panel closing with the confirmation that deleted its task) is on its way
// out of the DOM and does not count as a place to land.
function tryFocus(element: HTMLElement | null | undefined): boolean {
  if (!element || element.closest(DIALOG_CLOSING)) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

// NOTE: takes the dialog's `open`; the result goes to `Dialog.Content`'s `onCloseAutoFocus`.
export function useReturnFocus(open: boolean): (event: Event) => void {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  // NOTE: read during the render that OPENS the dialog, not in an effect. By the time any effect of
  // that commit runs, a menu item that opened it has already been removed (focus is then on <body>),
  // and FocusScope moves focus into the dialog in its own effect.
  if (open && !wasOpen.current && typeof document !== "undefined") {
    opener.current = openerOf(document.activeElement);
  }
  wasOpen.current = open;

  return useCallback((event: Event) => {
    event.preventDefault();
    // NOTE: Radix calls this once the closing content is out of the DOM, so focus that was inside
    // it is on <body>. Focus anywhere else was put there on purpose (a dialog that opened as this
    // one closed, another dialog's own return), and is left alone.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    for (const candidate of [
      opener.current,
      // NOTE: a modal one: a popover open in the dialog under is a `role="dialog"` too (#346).
      topmostModalDialog(),
      document.getElementById("main-content"),
    ]) {
      if (tryFocus(candidate)) return;
    }
  }, []);
}
