import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./Button";
import { useToast } from "./Toast";

const COPY_FEEDBACK_MS = 1500;

// NOTE: fazer-ai/projects#633, from bunfire. A button that copies a value that is shown elsewhere
// on the screen (the 2FA key, the recovery codes), where a CopyField would print it twice.

// NOTE: `text` replaces the visible "Copy" where what is copied must be told apart on sight (a task's
// session id, which is data, next to the commands the other rows copy, fazer-ai/projects#1033).
export function CopyButton({
  value,
  label,
  text,
  className,
  variant = "secondary",
}: {
  value: string;
  label: string;
  text?: string;
  className?: string;
  // NOTE: the connect card's one main action copies too, so it takes the primary fill.
  variant?: "primary" | "secondary";
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    } catch {
      showToast(t("common.copyFailed", "Could not copy"), "error");
    }
  };

  return (
    <Button
      variant={variant}
      size="sm"
      onClick={copy}
      aria-label={label}
      className={className}
    >
      {copied ? (
        <Check
          className={variant === "primary" ? undefined : "text-success"}
          aria-hidden="true"
        />
      ) : (
        <Copy aria-hidden="true" />
      )}
      {copied
        ? t("common.copied", "Copied")
        : (text ?? t("common.copy", "Copy"))}
    </Button>
  );
}
