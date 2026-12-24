import { Tooltip } from "@/client/components/Tooltip";
import { cn } from "@/client/lib/utils";

interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  // NOTE: fazer-ai/projects#1419. Why the switch cannot be used here, shown on hover and on focus. It
  // stays in the tab order (`aria-disabled`, not `disabled`), or the keyboard would never reach the
  // reason.
  unavailable?: string;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}

// NOTE: an on/off toggle as a <button role="switch">, not a checkbox. It needs an
// accessible name: pass `aria-label`, or `id` plus a <label htmlFor> (which is
// what <SwitchField> does — a button IS a labelable element, so the label's click
// forwards to it). The pointer cursor comes from the global `button` rule in
// public/index.css; never add `cursor-pointer` here.
export function Switch({
  checked,
  onCheckedChange,
  disabled,
  unavailable,
  id,
  ...aria
}: SwitchProps) {
  const button = (
    <button
      type="button"
      role="switch"
      id={id}
      aria-checked={checked}
      aria-label={aria["aria-label"]}
      aria-labelledby={aria["aria-labelledby"]}
      disabled={disabled}
      aria-disabled={unavailable ? true : undefined}
      onClick={() => {
        if (!unavailable) onCheckedChange(!checked);
      }}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-border-focus disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
        checked ? "bg-accent-solid" : "bg-bg-hover",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "inline-block h-4 w-4 rounded-full shadow transition-transform",
          checked
            ? "translate-x-4 bg-accent-foreground"
            : "translate-x-0.5 bg-text-muted",
        )}
      />
    </button>
  );
  return unavailable ? (
    <Tooltip content={unavailable}>{button}</Tooltip>
  ) : (
    button
  );
}
