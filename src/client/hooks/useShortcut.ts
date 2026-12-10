import { type RefObject, useEffect, useRef } from "react";
import { registerShortcut, type ShortcutHandler } from "@/client/lib/shortcuts";

// Registers a single-key shortcut while the calling component is mounted (and `enabled`). See
// src/client/lib/shortcuts.ts for which key presses count and which registration answers.
export function useShortcut(
  key: string,
  handler: ShortcutHandler,
  options: { enabled?: boolean; scope?: RefObject<Element | null> } = {},
) {
  const { enabled = true, scope } = options;
  // NOTE: read through a ref so a new closure on every render does not re-register, which would
  // also move this registration to the top of the "most recent wins" order.
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (!enabled) return;
    return registerShortcut({
      key,
      handler: (event) => handlerRef.current(event),
      scope,
    });
  }, [key, enabled, scope]);
}
