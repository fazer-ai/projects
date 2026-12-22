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
  // NOTE: fazer-ai/projects#1343. For a narrow column such as the sidebar, where the centered
  // block's circle and padding outweigh the rows around it: the same icon, title, line of help and
  // action, with a smaller circle beside the text, left-aligned like the rows. Overrides `compact`, and brings
  // no padding of its own: it sits in a row, a cell or a column whose spacing the caller knows.
  inline?: boolean;
}

// Centered zero-state block. Use it as the `empty` slot of <DataBoundary>, or
// inside a <Card> when a section is empty on its own.
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  compact = false,
  inline = false,
  className,
}: EmptyStateProps) {
  if (inline) {
    // NOTE: the action goes under the whole row, not under the text, so a narrow column (the sidebar
    // at its 200px minimum) still fits an icon-bearing button (Codex r2 on #1344).
    return (
      <div className={cn("flex flex-col items-start gap-2", className)}>
        <div className="flex items-start gap-2.5">
          {Icon && (
            <div className="shrink-0 rounded-full bg-bg-tertiary p-1.5">
              <Icon className="h-4 w-4 text-text-muted" aria-hidden="true" />
            </div>
          )}
          <div className="min-w-0">
            {/* NOTE: fazer-ai/projects#1343. The padding makes the title's first line as tall as the
                circle (h-4 plus p-1.5 twice, 7 steps), so their centers meet in either density, with a
                description or a title that wraps too, where centering the row would lower the icon. */}
            <p className="py-[calc((--spacing(7)-1lh)/2)] text-sm font-medium text-text-primary">
              {title}
            </p>
            {description && (
              <p className="text-xs text-text-secondary">{description}</p>
            )}
          </div>
        </div>
        {action}
      </div>
    );
  }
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
