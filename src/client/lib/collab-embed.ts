import { isEditableTarget } from "@/client/lib/keyboard";
import { hasUnsavedWork, onUnsavedWorkChange } from "@/client/lib/unsavedGuard";

// NOTE: fazer.ai collab shows this app in a panel, an iframe of another origin (FRAME_ANCESTORS,
// docs/deploy.md). A key pressed in here goes to this document and never to the collab's, so its
// ⌘ shortcuts (away, busy, back to the desk, mic and camera) stopped working while the focus was in
// the panel (fazer-ai/collab#122). This is the frame's side of the protocol the collab speaks
// (its `frame-shortcuts.ts`):
//
//   frame -> page:  { type: "fazer-ai:frame-ready" }, once, so the page announces its keys;
//   page -> frame:  { type: "fazer-ai:host-shortcuts", version: 1, keys: [{ key, shift }] },
//                   on every load of the frame and in answer to "ready";
//   frame -> page:  { type: "fazer-ai:keydown", key, metaKey, ctrlKey, shiftKey, altKey, repeat },
//                   for each announced ⌘ (Ctrl) key this app did not use itself;
//   frame -> page:  { type: "fazer-ai:frame-dirty", dirty }, whether this document holds unsaved
//                   work (the same that arms the reload prompt): on every announcement, so a new
//                   document never leaves the page with an old state, and on every change after
//                   that (fazer-ai/projects#1212). The collab asks before leaving the space while
//                   it is true (fazer-ai/collab#2379).
//
// Only the window around this one may announce, and only to its own origin do the keys go. Which
// pages may frame the app at all is the CSP's frame-ancestors, so a page that can announce is one
// the deployment listed. A key this app used (its handler called preventDefault before the event
// reached the window) stays here; so does ⇧⌘V in a text field, which is paste without formatting
// in the markdown editor and has no preventDefault to go by. A single letter is never forwarded.
export const HOST_SHORTCUTS_MESSAGE = "fazer-ai:host-shortcuts";
export const FRAME_READY_MESSAGE = "fazer-ai:frame-ready";
export const FRAME_KEYDOWN_MESSAGE = "fazer-ai:keydown";
export const FRAME_DIRTY_MESSAGE = "fazer-ai:frame-dirty";

// NOTE: the collab's rule for which modifier is ⌘ (its `isMacPlatform` in shortcuts.ts): Command on
// the Mac, Ctrl elsewhere, never the other one. Both run in the same browser, so they agree; a key
// with the other modifier is not a collab shortcut and is left alone (Ctrl+D is forward delete in a
// Mac text field).
export function isMacPlatform(nav: {
  platform?: string;
  userAgentData?: { platform?: string };
}): boolean {
  const platform = nav.userAgentData?.platform || nav.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

// NOTE: the chords this app answers from a window listener of its own, which may run after this
// one (it is installed before React mounts) and so could not have called preventDefault yet:
// ⌘B, the sidebar (useSidebarShortcut). The single-key shortcuts (shortcuts.ts) skip any modifier.
// A handler on an element always runs first, so only window listeners need a line here.
const APP_WINDOW_CHORDS: readonly HostKey[] = [{ key: "b", shift: false }];

interface HostKey {
  key: string;
  shift: boolean;
}

function hostKeys(data: unknown): HostKey[] | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as { type?: unknown; keys?: unknown };
  if (d.type !== HOST_SHORTCUTS_MESSAGE || !Array.isArray(d.keys)) return null;
  return d.keys.flatMap((k: unknown) => {
    const { key, shift } = (k ?? {}) as { key?: unknown; shift?: unknown };
    return typeof key === "string" &&
      key.length === 1 &&
      typeof shift === "boolean"
      ? [{ key: key.toLowerCase(), shift }]
      : [];
  });
}

// NOTE: `parent` is `window.parent`, a parameter for the tests. Returns the detach function; out
// of a frame (parent is the window itself) it installs nothing.
export function installCollabEmbed(win: Window, parent: Window): () => void {
  if (parent === win) return () => {};
  const mac = isMacPlatform(
    win.navigator as Navigator & {
      userAgentData?: { platform?: string };
    },
  );
  let keys: HostKey[] = [];
  let host = "";
  const tellDirty = (dirty: boolean) => {
    if (host) parent.postMessage({ type: FRAME_DIRTY_MESSAGE, dirty }, host);
  };
  const onMessage = (e: MessageEvent) => {
    if (e.source !== parent) return;
    const announced = hostKeys(e.data);
    if (!announced) return;
    keys = announced;
    host = e.origin;
    tellDirty(hasUnsavedWork());
  };
  const stopDirty = onUnsavedWorkChange(tellDirty);
  const onKeyDown = (e: KeyboardEvent) => {
    if (!host || e.defaultPrevented || e.isComposing) return;
    const mod = mac ? e.metaKey : e.ctrlKey;
    const otherMod = mac ? e.ctrlKey : e.metaKey;
    if (e.altKey || !mod || otherMod) return;
    const key = e.key.toLowerCase();
    if (!keys.some((k) => k.key === key && k.shift === e.shiftKey)) return;
    if (key === "v" && e.shiftKey && isEditableTarget(e.target)) return;
    if (APP_WINDOW_CHORDS.some((k) => k.key === key && k.shift === e.shiftKey))
      return;
    e.preventDefault();
    parent.postMessage(
      {
        type: FRAME_KEYDOWN_MESSAGE,
        key: e.key,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        repeat: e.repeat,
      },
      host,
    );
  };
  win.addEventListener("message", onMessage);
  win.addEventListener("keydown", onKeyDown);
  parent.postMessage({ type: FRAME_READY_MESSAGE }, "*");
  return () => {
    stopDirty();
    win.removeEventListener("message", onMessage);
    win.removeEventListener("keydown", onKeyDown);
  };
}
