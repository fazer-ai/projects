import { Check, Copy, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";
import { useCopyText } from "./CopyFallback";
import { Tooltip } from "./Tooltip";

type CopyStatus = "idle" | "copied" | "error";

const FEEDBACK_DURATION_MS = 1500;

interface CopyFieldProps {
  value: string;
  // NOTE: names the button ("Copy token", "Copy command"): several of these can share a screen, and
  // "Copy" alone would announce them all the same.
  copyLabel: string;
  className?: string;
}

// A read-only value in a monospace box with a copy button beside it. The value wraps instead of
// scrolling, so a long token or command is readable and selectable by hand on a phone too.
export function CopyField({ value, copyLabel, className }: CopyFieldProps) {
  const { t } = useTranslation();
  const copyText = useCopyText();
  const [status, setStatus] = useState<CopyStatus>("idle");
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    },
    [],
  );

  const handleCopy = async () => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    setStatus((await copyText(value)) ? "copied" : "error");
    timeoutRef.current = setTimeout(
      () => setStatus("idle"),
      FEEDBACK_DURATION_MS,
    );
  };

  const Icon = status === "copied" ? Check : status === "error" ? X : Copy;
  const feedback =
    status === "copied"
      ? t("common.copied", "Copied")
      : status === "error"
        ? t("common.copyFailed", "Could not copy")
        : "";

  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border border-border bg-bg-tertiary px-3 py-2",
        className,
      )}
    >
      <code className="min-w-0 flex-1 font-mono text-sm wrap-anywhere text-text-primary">
        {value}
      </code>
      <Tooltip content={copyLabel}>
        <button
          type="button"
          onClick={handleCopy}
          aria-label={copyLabel}
          className="shrink-0 rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          <Icon
            aria-hidden="true"
            className={cn("h-4 w-4", {
              "text-success": status === "copied",
              "text-error": status === "error",
            })}
          />
        </button>
      </Tooltip>
      {/* NOTE: the icon swap is visual only; this is what tells a screen reader it worked. */}
      <span className="sr-only" aria-live="polite">
        {feedback}
      </span>
    </div>
  );
}
