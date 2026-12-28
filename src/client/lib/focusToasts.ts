import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";
import {
  isPageBehindModalDialog,
  topmostModalDialog,
} from "@/client/lib/keyboard";

// NOTE: fazer-ai/projects#276. A modal Radix dialog traps the focus with FocusScope: its listeners on
// the document take back any focus that lands outside the dialog's content. The toasts' list is
// outside every dialog (rendered in the page, painted above them), so F8, the hotkey Radix gives it,
// left the focus in the dialog, and a toast's action over the task panel could be reached by mouse
// only. The list is made a place the trap lets through: our own listeners on the document, added when
// the provider mounts and so before any dialog's, stop the focus events that go into the list from
// reaching the trap. Leaving it is mostly the trap's: Tab past the last button and Shift+Tab land on
// one of Radix's focus proxies beside the list, outside it, and the trap takes the focus back to the
// element of the dialog that had it; only the key's own default is cancelled here. Escape, and a
// toast closing with the focus in it, move nothing the trap would see, so those hand the focus back
// here. See docs/modals.md.
// NOTE: the toasts' list on screen, read by the shortcut dispatcher; one provider per app.
let mountedViewport: HTMLElement | null = null;

// NOTE: a key pressed in the toasts while a modal dialog is open belongs to that dialog's moment,
// so the page's own shortcuts stay quiet there as they do in the dialog (`n` opened the quick
// capture over the task panel, Codex r6 on #346). The toasts' own keys are not shortcuts.
export function isInToastsOverDialog(target: EventTarget | null): boolean {
  return (
    target instanceof Node &&
    !!mountedViewport?.contains(target) &&
    topmostModalDialog() !== null
  );
}

// NOTE: only a modal dialog's trap lets the focus through to the toasts. A Radix menu is modal too
// and traps the focus the same way; with one open (the row's or the user's menu, over a dialog or
// not) the toasts stay out of its way, so F8 cannot leave it and Escape stays the menu's (Codex r7
// on #346).
function underDialogOnly(): boolean {
  return (
    topmostModalDialog() !== null &&
    document.querySelector('[role="menu"][data-state="open"]') === null
  );
}

export function useToastsReachableFromDialogs(
  viewportRef: RefObject<HTMLOListElement | null>,
  // NOTE: closes the toast around an element, or the newest one; closing gives the focus back.
  closeToastAt: (element: Element) => void,
): { leaveToasts: () => void; leaveToast: (toast: Element) => void } {
  // NOTE: the last element that had the focus outside the toasts, where leaving them returns.
  const returnTo = useRef<HTMLElement | null>(null);
  // NOTE: the element inside a toast the focus just left for the list itself. Radix moves the focus
  // there right before a toast holding it closes, and the close follows in the same task, so this
  // is cleared at the next microtask: F8 from a toast back to the list is not a handoff (Codex r8 on
  // #346).
  const handedFrom = useRef<Element | null>(null);
  const closeToast = useRef(closeToastAt);
  useLayoutEffect(() => {
    closeToast.current = closeToastAt;
  });

  const giveBack = useCallback(() => {
    const dialog = topmostModalDialog();
    if (!dialog) return;
    // NOTE: a target left in a dialog under the top one is fine: the top dialog's trap moves the focus
    // on to the element it had. One that cannot take the focus any more (disabled, hidden, gone)
    // leaves it where it was, so the answer is read back and the dialog's content takes it instead,
    // the same fallback as #314's return on close (Codex r2 on #346).
    const target = returnTo.current;
    target?.focus();
    if (dialog.contains(document.activeElement)) return;
    if (dialog.getAttribute("aria-modal") !== "false") {
      dialog.focus();
      return;
    }
    // NOTE: the problem report's card leaves the page in use, so a control of the page keeps the focus
    // it got back. The card's field takes it when that control is gone: the button that removes an
    // image is, by the time the toast's Undo is pressed (#1522).
    if (target?.isConnected && document.activeElement === target) return;
    dialog.querySelector<HTMLElement>("textarea")?.focus();
  }, []);

  // NOTE: listeners on one target run in the order they were added, and `stopImmediatePropagation`
  // keeps the later ones from running at all. The provider mounts with the app, and a dialog's
  // FocusScope adds its listeners when its content mounts, always in a later commit.
  useEffect(() => {
    mountedViewport = viewportRef.current;
    return () => {
      if (mountedViewport === viewportRef.current) mountedViewport = null;
    };
  }, [viewportRef]);

  useEffect(() => {
    // NOTE: an empty list is nowhere to go: F8 into it is left to the trap, which takes the focus
    // straight back to the dialog (verifier s7 on #346). Radix focuses the list itself either way.
    // A toast still leaving (closed, kept for its exit animation) does not count (Codex r10 on #346).
    const inList = (node: EventTarget | null): node is Node =>
      node instanceof Node &&
      !!viewportRef.current?.contains(node) &&
      !!viewportRef.current.querySelector('li[data-state="open"]');
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      // NOTE: with a dialog open, any other focus is inside it (the trap sees to that).
      if (inList(target)) {
        if (underDialogOnly()) event.stopImmediatePropagation();
        const from = event.relatedTarget;
        if (
          target === viewportRef.current &&
          from instanceof Element &&
          from !== target &&
          inList(from)
        ) {
          handedFrom.current = from;
          queueMicrotask(() => {
            if (handedFrom.current === from) handedFrom.current = null;
          });
        }
      } else if (
        target instanceof HTMLElement &&
        // NOTE: Radix's focus proxies sit beside the list inside its region: leaving the list lands
        // on one, and with a popover open in the dialog its trap is paused and does not take the
        // focus off it, so recorded it would replace the control the person left (#394).
        !viewportRef.current?.parentElement?.contains(target)
      )
        returnTo.current = target;
    };
    const onFocusOut = (event: FocusEvent) => {
      if (inList(event.relatedTarget) && underDialogOnly())
        event.stopImmediatePropagation();
    };
    // NOTE: in the capture phase, ahead of every Radix layer, the dialog's included: a toast older
    // than the dialog is under it, so the dialog took the key and closed. `preventDefault` is what
    // each layer, and each toast's own handler, checks before acting. Escape on a toast closes it, and
    // on the list itself the newest one, as Radix does with no dialog open.
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.key !== "Escape" || !inList(target)) return;
      // NOTE: with no dialog open the key stays Radix's, whose close hands the focus to the list
      // (Codex r1 on #346: closing it from here dropped the focus on <body>).
      if (!underDialogOnly()) return;
      event.preventDefault();
      if (target instanceof Element) closeToast.current(target);
    };
    // NOTE: at the list's edges (Tab past the last button, Shift+Tab on the list itself) Radix
    // focuses one of its proxies and leaves the key alone, the dialog's trap takes the focus back to
    // its element at once, and the browser's own Tab then ran from there, one element on (Codex r11
    // on #346). In the bubble phase, after Radix's handler on the list: a Tab from the list that
    // ended in the dialog has done its move, so its default is cancelled.
    const onTabDone = (event: KeyboardEvent) => {
      if (
        event.key !== "Tab" ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        !(event.target instanceof Node) ||
        !viewportRef.current?.contains(event.target) ||
        // NOTE: the problem report's card traps nothing, so Tab goes on to the page (#1522).
        !isPageBehindModalDialog() ||
        !underDialogOnly()
      )
        return;
      const dialog = topmostModalDialog();
      const active = document.activeElement;
      // NOTE: the trap could not restore its element (disabled or removed while the focus was in
      // the toasts), so the focus is still on Radix's proxy: the dialog takes it as on Escape, or the
      // browser's Tab went on from the proxy, out of the dialog (Codex r12 on #346).
      if (!dialog?.contains(active) && !viewportRef.current.contains(active))
        giveBack();
      if (dialog?.contains(document.activeElement)) event.preventDefault();
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("keydown", onTabDone);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("keydown", onTabDone);
    };
  }, [giveBack, viewportRef]);

  // NOTE: called as a toast closes: with the focus in it (its action ran, Dismiss or Escape was
  // pressed), the focus would fall to <body>, which the dialog's trap answers with the dialog's
  // content, not with the field it came from. Only for that toast: one that closes while the focus
  // is anywhere else, another toast included (expired, swiped, dismissed by the mouse), never moves
  // it (Codex r3 and r4 on #346). Radix hands the focus to the list itself just before a toast with
  // the focus closes, so the list counts when the focus was handed over from this one. And with the
  // focus on the list, the last toast closing leaves nothing there to hold it (Codex r8 on #346).
  const leaveToast = useCallback(
    (toast: Element) => {
      const active = document.activeElement;
      const viewport = viewportRef.current;
      const onList = !!viewport && active === viewport;
      const lastOpen =
        onList &&
        Array.from(viewport.querySelectorAll('li[data-state="open"]')).every(
          (open) => open === toast,
        );
      if (
        toast.contains(active) ||
        (onList &&
          !!handedFrom.current &&
          toast.contains(handedFrom.current)) ||
        lastOpen
      )
        giveBack();
    },
    [giveBack, viewportRef],
  );

  // NOTE: `leaveToasts` is for Escape in the list, which only ever fires with the focus there.
  return { leaveToasts: giveBack, leaveToast };
}
