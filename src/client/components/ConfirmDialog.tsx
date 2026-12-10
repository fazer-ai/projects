import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./Button";
import { Modal, type ModalController, useOnModalOpen } from "./Modal";

export interface ConfirmPayload {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  // NOTE: awaited. The dialog stays open with a busy confirm button until it
  // settles, then closes. THROW to keep it open on failure (the caller shows its
  // own error toast) — a resolved promise is what means "done, you may close".
  onConfirm: () => void | Promise<void>;
}

// One confirm modal per page, driven by a payload-carrying controller:
//
//   const confirm = useModalController<ConfirmPayload>();
//   confirm.open({ title, message, danger: true, onConfirm: () => remove(id) });
//   ...
//   <ConfirmDialog modal={confirm} />
//
// NOTE: render it unconditionally (the always-render rule in docs/modals.md,
// enforced by biome-plugins/always-render-modal.grit). While the action runs, the
// close paths are disabled so a half-finished mutation cannot be dismissed.
//
// NOTE: `message` goes through the modal's `description`, not its children. It
// carries the context the decision needs (which account, what happens), and a
// plain paragraph is not wired to the dialog: without <Dialog.Description>
// there is no aria-describedby and a screen reader announces the title alone.
export function ConfirmDialog({
  modal,
  holdsBackWhileBusy = false,
}: {
  modal: ModalController<ConfirmPayload>;
  // NOTE: fazer-ai/projects#985. Back waits for the action too, like every other way out, instead of
  // reaching the page below (`holdBackWhileCloseDisabled`). For a confirmation over a page form whose
  // guard would otherwise offer Discard while the request still runs.
  holdsBackWhileBusy?: boolean;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const payload = modal.payload;

  // NOTE: reset on the NEXT open, per docs/modals.md, not when the action
  // resolves. `modal.close()` only STARTS Radix's exit animation: the dialog
  // stays mounted, hit-testable and `pointer-events: auto` for the ~170ms it
  // runs (measured). Clearing `busy` there re-enables Confirm inside that
  // window, and a fast second click runs a non-idempotent action twice.
  useOnModalOpen(modal, () => setBusy(false));

  // NOTE: fazer-ai/projects#997. The action closes only the confirmation it answered: once its dialog
  // left the screen (its page swapped for a refusal, which closed it), whatever the shared controller
  // holds when the action settles was opened since, and must not be dismissed unanswered.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleConfirm() {
    if (!payload) return;
    setBusy(true);
    try {
      await payload.onConfirm();
      if (mountedRef.current) modal.close();
    } catch {
      // NOTE: a throwing onConfirm means "it failed, keep the dialog open so the
      // user can retry"; the caller surfaces its own error. Swallowed here rather
      // than rethrown because nothing awaits this handler (it runs from onClick),
      // so a rethrow would only become an unhandled rejection. The dialog is
      // staying, so this is the one path that clears `busy` right away.
      setBusy(false);
    }
  }

  return (
    <Modal
      modal={modal}
      size="sm"
      title={payload?.title ?? ""}
      description={payload?.message}
      // NOTE: not `onCloseRequest`, which only silences the dismissal paths and
      // would leave the header's X looking pressable while doing nothing.
      closeDisabled={busy}
      holdBackWhileCloseDisabled={holdsBackWhileBusy}
      footer={
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => modal.close()}
            disabled={busy}
          >
            {payload?.cancelLabel ?? t("common.cancel", "Cancel")}
          </Button>
          <Button
            variant={payload?.danger ? "danger" : "primary"}
            onClick={handleConfirm}
            loading={busy}
          >
            {payload?.confirmLabel ?? t("common.confirm", "Confirm")}
          </Button>
        </div>
      }
    />
  );
}
