import { useEffect, useRef } from "react";
import { useToast } from "@/client/components/Toast";
import { usePwa } from "@/client/hooks/usePwa";
import { applyUpdate } from "@/client/lib/pwa";

// t('pwa.updateReady', 'A new version is available.')
// t('pwa.reload', 'Reload')
const UPDATE_MESSAGE = {
  key: "pwa.updateReady",
  defaultValue: "A new version is available.",
};
const RELOAD_LABEL = { key: "pwa.reload", defaultValue: "Reload" };

// NOTE: Announces a new deploy once its worker is installed and waiting. The reload is the
// user's call, not ours: it would throw away whatever is on screen, and a form with unsaved input
// still gets the browser's leave prompt from the unsaved-changes guard. See docs/pwa.md.
// The text goes in as translation keys, resolved when the toast renders: the toast stays until
// dismissed, and an installed app opens in the device language (its storage is separate from the
// browser's), so a user switching language with it on screen used to keep it in English.
export function ServiceWorkerUpdater() {
  const { showToast } = useToast();
  const { updateGeneration } = usePwa();
  // NOTE: one toast per announced update.
  const shownGeneration = useRef(0);

  useEffect(() => {
    if (updateGeneration <= shownGeneration.current) return;
    shownGeneration.current = updateGeneration;
    showToast(UPDATE_MESSAGE, "info", {
      id: "pwa-update",
      persistent: true,
      action: {
        label: RELOAD_LABEL,
        onClick: applyUpdate,
        variant: "primary",
      },
    });
  }, [updateGeneration, showToast]);

  return null;
}
