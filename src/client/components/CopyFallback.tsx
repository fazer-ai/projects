import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { Modal, useModalController } from "@/client/components/Modal";
import { Textarea } from "@/client/components/Textarea";
import { useToast } from "@/client/components/Toast";

// NOTE: fazer-ai/projects#1490. The browser refuses the clipboard to a panel inside another site
// that grants no `clipboard-write`, and to a page without focus or HTTPS. The text then goes on
// screen, selected, for the person to copy: most of what is copied is written nowhere else.
const CopyFallbackContext = createContext<((text: string) => void) | null>(
  null,
);

export function CopyFallbackProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const modal = useModalController();
  const { open, close } = modal;
  // NOTE: what is copied may be a key shown once, so the text goes once the dialog is gone: after its
  // exit, or at once when the page under it changes (Claude r3 on #1492).
  const isOpen = useRef(false);
  isOpen.current = modal.isOpen;
  const forget = useCallback(() => {
    if (!isOpen.current) setText("");
  }, []);
  const { pathname } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes on each change of page.
  useEffect(() => close(), [pathname, close]);
  const show = useCallback(
    (value: string) => {
      setText(value);
      open();
    },
    [open],
  );
  const textRef = useRef<HTMLTextAreaElement>(null);
  return (
    <CopyFallbackContext.Provider value={show}>
      {children}
      <Modal
        modal={modal}
        title={t("common.copyByHandTitle", "Copy the text below")}
        description={t(
          "common.copyByHandHint",
          "The browser did not let this page copy by itself. The text is already selected: press Ctrl+C, or ⌘C on a Mac.",
        )}
        initialFocus={textRef}
      >
        <CopyFallbackText text={text} textRef={textRef} onGone={forget} />
      </Modal>
    </CopyFallbackContext.Provider>
  );
}

function CopyFallbackText({
  text,
  textRef,
  onGone,
}: {
  text: string;
  textRef: RefObject<HTMLTextAreaElement | null>;
  onGone: () => void;
}) {
  const { t } = useTranslation();
  useEffect(() => onGone, [onGone]);
  return (
    <Textarea
      ref={textRef}
      readOnly
      rows={8}
      value={text}
      onFocus={(event) => event.currentTarget.select()}
      aria-label={t("common.copyByHandText", "Text to copy")}
      className="font-mono"
    />
  );
}

// NOTE: every copy of the app goes through here. Resolves to whether the clipboard took the text;
// when it did not, the text is on screen, or, outside the provider, `failed` is a toast.
export function useCopyText(): (
  text: string,
  failed?: string,
) => Promise<boolean> {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const showText = useContext(CopyFallbackContext);
  return useCallback(
    async (text, failed) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        if (showText) showText(text);
        else {
          showToast(
            failed ?? t("common.copyFailed", "Could not copy"),
            "error",
          );
        }
        return false;
      }
    },
    [showText, showToast, t],
  );
}
