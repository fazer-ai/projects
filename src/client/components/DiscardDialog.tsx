import * as DialogPrimitive from "@radix-ui/react-dialog";
import { type FocusEvent, type ReactNode, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTakesEscapeUnderToast } from "@/client/lib/keyboard";
import { useHidesPageBehind } from "@/client/lib/pageBehindDialog";
import { useReturnFocus } from "@/client/lib/returnFocus";
import { useScrollToTabbedControl } from "@/client/lib/tabScroll";
import { Button } from "./Button";
import { PortalContainerProvider } from "./PortalContainer";

const DISCARD_DIALOG_ATTR = "data-discard-dialog";

// NOTE: fazer-ai/projects#447. Whether a field's blur went INTO the discard confirmation, which takes
// the focus when it opens. A field that saves on blur (the task's title, its dates) must not save
// then: the user has not left the field, they are being asked whether to drop it, and a save there
// made Discard discard nothing. Keep editing gives the focus back to the field.
export function blurredIntoDiscard(event: FocusEvent): boolean {
  const next = event.relatedTarget;
  return (
    next instanceof Element && next.closest(`[${DISCARD_DIALOG_ATTR}]`) !== null
  );
}

// NOTE: deliberately NOT built on <Modal>. Every <Modal> renders one of these, so
// a <Modal>-based confirm would render its own confirm, forever. This is a thin
// Radix dialog instead, and it follows the same stacking rule as <Modal>: overlay
// and content both sit at --z-modal and let DOM order decide, which puts it above
// the modal it belongs to because Radix portals it to the end of <body> when it
// opens (see docs/modals.md).
export function DiscardDialog({
  open,
  onKeep,
  onDiscard,
}: {
  open: boolean;
  onKeep: () => void;
  onDiscard: () => void;
}) {
  const { t } = useTranslation();
  // NOTE: Escape here is still "keep editing" with a toast on screen (fazer-ai/projects#302).
  const escapeUnderToast = useTakesEscapeUnderToast(onKeep);
  // NOTE: back to the field Keep editing returns to, not <body> (fazer-ai/projects#314).
  const returnFocus = useReturnFocus(open);
  // NOTE: the modal under it and the page's live regions leave the accessibility tree (#334).
  const hidePageBehind = useHidesPageBehind();
  const scrollToTabbed = useScrollToTabbedControl();

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        // Esc or an outside click on THIS dialog means "never mind", not
        // "discard": the destructive answer must always be an explicit click.
        if (!next) onKeep();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-(--z-modal) bg-overlay data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          // NOTE: read by reportSuggestion.ts (fazer-ai/projects#654): no report suggestion while a modal
          // is open.
          data-app-modal=""
          ref={hidePageBehind}
          {...{ [DISCARD_DIALOG_ATTR]: "" }}
          {...escapeUnderToast}
          onCloseAutoFocus={returnFocus}
          // NOTE: fazer-ai/projects#1252. Scrolling, a button Tab wraps around to comes into view.
          {...scrollToTabbed}
          // NOTE: fazer-ai/projects#1252. Radix focuses Keep editing with `preventScroll`; below 30rem
          // the footer can sit below the scrolled area, so it is focused here with a scroll to it.
          onOpenAutoFocus={(event) => {
            const keep = (
              event.currentTarget as HTMLElement | null
            )?.querySelector("button");
            if (!keep) return;
            event.preventDefault();
            keep.focus();
          }}
          // NOTE: fazer-ai/projects#1252. Below 30rem of height (a short landscape screen, a high zoom)
          // the dialog scrolls, as Modal does, so Keep editing and Discard stay reachable.
          className="fixed top-[50dvh] left-1/2 z-(--z-modal) flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-border bg-bg-secondary focus:outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 [@media(max-height:30rem)]:overflow-y-auto"
        >
          <PortalContainerProvider>
            <div className="flex shrink-0 items-center justify-between border-b border-border px-6 py-4">
              <DialogPrimitive.Title className="text-xl font-semibold text-text-primary">
                {t("common.discardChanges", "Discard changes?")}
              </DialogPrimitive.Title>
            </div>
            <div className="px-6 py-4">
              {/* NOTE: a <Dialog.Description>, not a loose <p>. It carries the
                consequence of the destructive answer, and only this wires the
                dialog's aria-describedby; as a paragraph a screen reader would
                announce the title alone on open. Radix supplies the id. */}
              <DialogPrimitive.Description className="text-sm text-text-secondary">
                {t(
                  "common.discardChangesBody",
                  "You have unsaved changes. If you leave now, they will be lost.",
                )}
              </DialogPrimitive.Description>
            </div>
            {/* NOTE: fazer-ai/projects#1291 (review r6 of #1262). In Portuguese with the comfortable density the two
                answers are wider than the footer at 320px: they wrap, Discard below Keep editing,
                instead of overflowing to the left, where no scroll reaches. */}
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-6 py-4">
              <Button variant="secondary" onClick={onKeep}>
                {t("common.keepEditing", "Keep editing")}
              </Button>
              <Button variant="danger" onClick={onDiscard}>
                {t("common.discardChangesConfirm", "Discard")}
              </Button>
            </div>
          </PortalContainerProvider>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

// NOTE: fazer-ai/projects#528. An in-place editor's own Cancel (the task's description, a comment's
// edit, a reply, the changes asked in a review) closes it without leaving anything the panel's
// guard sees, so it asks here first: `ask(dirty, discard)` runs `discard` at once when nothing
// changed, and otherwise only after Discard. Render `dialog` once, unconditionally, next to the
// editor.
export function useConfirmDiscard(): {
  ask: (dirty: boolean, discard: () => void) => void;
  dialog: ReactNode;
} {
  const [pending, setPending] = useState<(() => void) | null>(null);
  const ask = useCallback((dirty: boolean, discard: () => void) => {
    if (dirty) setPending(() => discard);
    else discard();
  }, []);
  return {
    ask,
    dialog: (
      <DiscardDialog
        open={pending !== null}
        onKeep={() => setPending(null)}
        onDiscard={() => {
          setPending(null);
          pending?.();
        }}
      />
    ),
  };
}
