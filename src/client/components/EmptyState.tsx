import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/client/lib/utils";

interface EmptyStateProps {
  icon?: LucideIcon;
  title: string;
  description?: string;
  // NOTE: the call to action that makes the state exitable ("Create the first
  // one"). An empty state without one is a dead end unless the emptiness is the
  // result of a filter the user can clear.
  action?: ReactNode;
  className?: string;
  // NOTE: inside a card or a section, where the page-level padding is too tall for a one-line
  // state. A prop, not a padding class through `className`: `cn` concatenates without merging, so
  // the default `py-12` would win over a caller's `py-8` by stylesheet order.
  compact?: boolean;
}

// Centered zero-state block. Use it as the `empty` slot of <DataBoundary>, or
// inside a <Card> when a section is empty on its own.
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-3 px-6 text-center",
        { "py-12": !compact, "py-8": compact },
        className,
      )}
    >
      {Icon && (
        <div className="rounded-full bg-bg-tertiary p-3">
          <Icon className="h-6 w-6 text-text-muted" aria-hidden="true" />
        </div>
      )}
      <div>
        <p className="font-medium text-text-primary">{title}</p>
        {description && (
          <p className="mt-1 text-sm text-text-secondary">{description}</p>
        )}
      </div>
      {action}
    </div>
  );
}
