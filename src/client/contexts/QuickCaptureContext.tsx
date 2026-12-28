import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useModalController } from "@/client/components/Modal";
import {
  QuickCapture,
  type QuickCaptureListSubmit,
  type QuickCaptureSubmit,
  type QuickCaptureTarget,
} from "@/client/components/QuickCapture";
import { useShortcut } from "@/client/hooks/useShortcut";

interface QuickCaptureContextValue {
  open: () => void;
}

const QuickCaptureContext = createContext<QuickCaptureContextValue | null>(
  null,
);

// NOTE: its own context, so a page naming its project does not re-render every trigger.
const QuickCaptureTargetContext = createContext<
  ((target: QuickCaptureTarget | null) => void) | null
>(null);

// Owns the quick capture for the signed-in shell: the `n` shortcut, the modal, and `open()` for
// the header button (a phone has no `n`). Both open the same modal, so both go to the same place:
// the project the page names through `useQuickCaptureTarget`, or the Inbox.
export function QuickCaptureProvider({
  children,
  onSubmit,
  onSubmitList,
}: {
  children: ReactNode;
  onSubmit?: QuickCaptureSubmit;
  onSubmitList?: QuickCaptureListSubmit;
}) {
  const modal = useModalController();
  const [target, setTarget] = useState<QuickCaptureTarget | null>(null);
  // NOTE: where the open modal creates is fixed when it opens, not read live from the page: a
  // failed refresh of the project detail makes the page hand back null for a moment, and a modal
  // following it would quietly send the task to the Inbox. The capture has no control of its own to
  // change the destination, so it holds for the whole time the modal stays open.
  const [destination, setDestination] = useState<QuickCaptureTarget | null>(
    null,
  );
  const targetRef = useRef(target);
  targetRef.current = target;
  const openRef = useRef(modal.isOpen);
  openRef.current = modal.isOpen;
  const { open: openModal } = modal;
  const open = useCallback(() => {
    if (!openRef.current) setDestination(targetRef.current);
    openModal();
  }, [openModal]);
  useShortcut("n", () => open());
  const value = useMemo(() => ({ open }), [open]);
  return (
    <QuickCaptureContext.Provider value={value}>
      <QuickCaptureTargetContext.Provider value={setTarget}>
        {children}
      </QuickCaptureTargetContext.Provider>
      <QuickCapture
        modal={modal}
        onSubmit={onSubmit}
        onSubmitList={onSubmitList}
        target={destination}
      />
    </QuickCaptureContext.Provider>
  );
}

// NOTE: null outside the provider (a page rendered on its own, a test), so a trigger can simply not
// render instead of throwing.
export function useQuickCapture(): QuickCaptureContextValue | null {
  return useContext(QuickCaptureContext);
}

// NOTE: a page that shows one project hands it here while it is mounted, and the header's "New
// task" and `n` create in it; leaving the page puts the capture back on the Inbox.
export function useQuickCaptureTarget(target: QuickCaptureTarget | null) {
  const setTarget = useContext(QuickCaptureTargetContext);
  const id = target?.id ?? null;
  const title = target?.title ?? null;
  useEffect(() => {
    if (!setTarget) return;
    setTarget(id !== null && title !== null ? { id, title } : null);
    return () => setTarget(null);
  }, [setTarget, id, title]);
}
