import { type ReactNode, useId } from "react";
import { cn } from "@/client/lib/utils";
import { Switch } from "./Switch";

interface SwitchFieldProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
  id?: string;
  className?: string;
}

// NOTE: switch + clickable label as one unit, and the reason it is `inline-flex`:
// the clickable area is exactly the content width, so it never stretches across
// empty space to the right where a stray click would toggle the switch.
// The label carries `data-clickable` so the global cursor rule in public/index.css
// gives it a pointer only while it is actually clickable.
export function SwitchField({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
  className,
}: SwitchFieldProps) {
  const reactId = useId();
  const switchId = id ?? reactId;

  return (
    <div
      className={cn(
        "inline-flex items-center gap-2 text-sm text-text-secondary",
        className,
      )}
    >
      <Switch
        id={switchId}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
      />
      <label
        htmlFor={switchId}
        data-clickable={disabled ? undefined : "true"}
        className={cn("select-none", { "opacity-50": !!disabled })}
      >
        {label}
      </label>
    </div>
  );
}
