import { useCallback, useSyncExternalStore } from "react";
import { useSignedInId } from "@/client/contexts/AuthContext";
import { useMe } from "@/client/contexts/MeContext";

// NOTE: fazer-ai/projects#1302 (docs/forge-files.md). Whether a file card wraps its long lines. On by
// default, since a card is narrow and nobody wants to scroll sideways inside it; a person who wants
// the exact indentation turns it off. The choice is the viewer's, kept on this device under their
// own id so another person signed in on the same browser keeps theirs, and every card on the page
// follows it at once. Storage that throws (private window, blocked site data) falls back to on.
const listeners = new Set<() => void>();
const memory = new Map<string, boolean>();

function keyOf(userId: string | undefined): string {
  return `projects:forge-file-wrap:${userId ?? "anonymous"}`;
}

function read(key: string): boolean {
  const kept = memory.get(key);
  if (kept !== undefined) return kept;
  try {
    return window.localStorage.getItem(key) !== "off";
  } catch {
    return true;
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useForgeFileWrap(): [boolean, (wrap: boolean) => void] {
  const { me } = useMe();
  // NOTE: the session's id first: it is known before /me answers, and a failed /me must not file the
  // choice under the anonymous key (Codex r2 on #1304).
  const key = keyOf(useSignedInId() ?? me?.user.id);
  const wrap = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => true,
  );
  const setWrap = useCallback(
    (next: boolean) => {
      try {
        if (next) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, "off");
        memory.delete(key);
      } catch {
        // NOTE: nowhere to keep it; the cards still follow it until the page is reloaded.
        memory.set(key, next);
      }
      for (const listener of listeners) listener();
    },
    [key],
  );
  return [wrap, setWrap];
}
