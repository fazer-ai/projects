import type { LucideIcon } from "lucide-react";

// NOTE: the slim header every board group shares (#81): one line with its count, sticky on the
// page's scroller and opaque, so the rows scroll under it rather than through it. The inset is
// `top-0`, never negative: where an engine measures it from the scroller's padding box a negative
// inset puts the header partly above the visible edge, cutting its title. Where the engine insets
// sticky by the scroller's padding (`main`'s `--sticky-inset` in Layout.tsx), the header then sits
// that far below the edge, and the `before:` strip, in the same background, covers the gap above
// it so no row shows through there.
export const stickyHeadingCls =
  "sticky top-0 z-10 bg-bg-secondary before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-(--sticky-inset) before:bg-bg-secondary";

// NOTE: the strip stands above a header that is NOT stuck too, so a stack of sections with these
// headers has to keep at least the strip's height between them or the strip hides the bottom of
// the list above (#97). Both read `--sticky-inset` (public/index.css), so they cannot drift apart.
export const stickySectionStackCls = "flex flex-col gap-(--sticky-inset)";

// NOTE: an empty bucket is one quiet line, not a panel (#81).
export function EmptyLine({
  icon: Icon,
  title,
  description,
}: {
  icon?: LucideIcon;
  title: string;
  description?: string;
}) {
  return (
    <p className="flex min-w-0 items-center gap-2 rounded-lg border border-dashed border-border px-3 py-1.5 text-sm text-text-muted">
      {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />}
      <span className="min-w-0 truncate">
        <span className="text-text-secondary">{title}</span>
        {description && <span>{` · ${description}`}</span>}
      </span>
    </p>
  );
}
