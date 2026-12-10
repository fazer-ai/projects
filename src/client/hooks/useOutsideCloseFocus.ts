import { type RefObject, useCallback, useRef } from "react";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function focusable(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(FOCUSABLE) !== null;
}

function nothingFocused(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body;
}

// NOTE: whether a pointer is pressed right now, page-wide, installed once on first use.
let pressed = false;
let tracking = false;
function trackPress() {
  if (tracking || typeof document === "undefined") return;
  tracking = true;
  document.addEventListener(
    "pointerdown",
    () => {
      pressed = true;
    },
    true,
  );
  const release = () => {
    pressed = false;
  };
  document.addEventListener("pointerup", release, true);
  document.addEventListener("pointercancel", release, true);
}

// Where the focus goes when a popover or menu closes because of a press outside it (#81): back to
// its trigger, unless the press landed on something that takes the focus itself (a button, a link,
// a field), which then keeps it. Radix leaves it wherever the browser put it after an outside
// press, which on an empty area is the body, so the keyboard lost its place.
//
// NOTE: decided when the content unmounts (`onCloseAutoFocus`). Radix may dismiss at the press's
// click (its default for a popover) or at pointerdown; in the second case the browser's own blur of
// the pressed empty area is still to come, so the focus is handed back on that press's pointerup
// instead of being undone by it.
export function useOutsideCloseFocus(trigger: RefObject<HTMLElement | null>) {
  trackPress();
  // NOTE: undefined while no outside press closed it (Escape, the trigger, a pick): Radix's own
  // return to the trigger applies then. After an outside press Radix's non-modal content already
  // skips that return (and prevents its default), so there is nothing to cancel here.
  const outside = useRef<EventTarget | null | undefined>(undefined);

  const onPointerDownOutside = useCallback(
    (event: { target: EventTarget | null }) => {
      outside.current = event.target;
    },
    [],
  );

  const onCloseAutoFocus = useCallback(() => {
    const target = outside.current;
    outside.current = undefined;
    if (target === undefined) return;
    if (focusable(target)) return;
    const giveBack = () => {
      if (nothingFocused()) trigger.current?.focus();
    };
    if (!pressed) {
      giveBack();
      return;
    }
    const afterPress = () => {
      document.removeEventListener("pointerup", afterPress, true);
      document.removeEventListener("pointercancel", afterPress, true);
      giveBack();
    };
    document.addEventListener("pointerup", afterPress, true);
    document.addEventListener("pointercancel", afterPress, true);
  }, [trigger]);

  return { onPointerDownOutside, onCloseAutoFocus };
}
