import { isInToastsOverDialog } from "@/client/lib/focusToasts";
import {
  isEditableTarget,
  isInsideOverlay,
  isPageBehindModalDialog,
  ownsArrowKeys,
} from "@/client/lib/keyboard";

// Single-key shortcuts (`n`, `c`, `p`, `/`), registered by whatever is on screen and dispatched by
// one window listener. Module-level on purpose, like unsavedGuard: registrations come and go with
// the components that own them, and the listener has to outlive any one of them.
//
// Three rules decide whether a key press is a shortcut at all:
//   - never while typing: a text field, a select or a contenteditable owns every key;
//   - never with Ctrl, Meta or Alt, which belong to the browser and the OS (AltGr, which some
//     layouts need to type `/`, is not one of them);
//   - never twice: an event a handler already defaulted is left alone;
//   - never an arrow that the focused control moves with itself (a radio group, a slider, a media
//     element's controls, an area that scrolls on that axis), see `ownsArrowKeys`.
// And one decides WHICH registration answers:
//   - a registration with a `scope` answers only for keys pressed inside it (or inside the dialog
//     that contains it); one without answers only for keys pressed outside every dialog, menu and
//     listbox, and neither in the toasts nor with the focus nowhere while a modal dialog is open.
//     The most recent registration wins inside each group, and scoped ones go first.

export type ShortcutHandler = (event: KeyboardEvent) => void;

export interface ShortcutRegistration {
  key: string;
  handler: ShortcutHandler;
  scope?: { current: Element | null };
}

const registrations: ShortcutRegistration[] = [];
let listening = false;

// NOTE: letters are matched case-insensitively so Caps Lock does not disable them, but not with
// Shift held: `N` with Shift is left free for a future shortcut. Anything else (`/`, `?`) is
// matched on `event.key` exactly, whatever it took to type it: `/` is Shift+7 on some layouts.
export function matchesKey(event: KeyboardEvent, key: string): boolean {
  if (/^[a-z]$/.test(key)) {
    return event.key.toLowerCase() === key && !event.shiftKey;
  }
  return event.key === key;
}

function hasBlockingModifier(event: KeyboardEvent): boolean {
  if (event.getModifierState?.("AltGraph")) return event.metaKey;
  return event.ctrlKey || event.metaKey || event.altKey;
}

function inScope(registration: ShortcutRegistration, target: Element): boolean {
  const scope = registration.scope?.current;
  if (!scope) return false;
  // NOTE: the dialog around the scope counts as inside it. Focus often sits on the dialog's own
  // content element (clicking a non-focusable area of it lands there), which is an ancestor of
  // whatever element the owner could hand in as its scope.
  const root = scope.closest('[role="dialog"], [role="alertdialog"]') ?? scope;
  return root.contains(target);
}

function pick(event: KeyboardEvent): ShortcutRegistration | null {
  const target = event.target instanceof Element ? event.target : null;
  const candidates = registrations.filter((r) => matchesKey(event, r.key));
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (candidate?.scope && target && inScope(candidate, target)) {
      return candidate;
    }
  }
  if (isInsideOverlay(target) || isInToastsOverDialog(target)) return null;
  // NOTE: what held the focus in a dialog can go away and leave it on <body> with the dialog still
  // open; the page under it stays quiet all the same (fazer-ai/projects#686: `v` there closed the
  // task panel).
  if (target === document.body && isPageBehindModalDialog()) return null;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i];
    if (candidate && !candidate.scope) return candidate;
  }
  return null;
}

function onKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.repeat || event.isComposing) return;
  if (hasBlockingModifier(event)) return;
  if (isEditableTarget(event.target)) return;
  if (ownsArrowKeys(event.target, event.key)) return;
  const registration = pick(event);
  if (!registration) return;
  // NOTE: before the handler, so a handler that moves focus into a text field (`/` focusing the
  // search box) does not also get the key typed into it.
  event.preventDefault();
  registration.handler(event);
}

export function registerShortcut(
  registration: ShortcutRegistration,
): () => void {
  registrations.push(registration);
  if (!listening) {
    listening = true;
    window.addEventListener("keydown", onKeyDown);
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = registrations.lastIndexOf(registration);
    if (index >= 0) registrations.splice(index, 1);
    if (registrations.length === 0 && listening) {
      listening = false;
      window.removeEventListener("keydown", onKeyDown);
    }
  };
}
