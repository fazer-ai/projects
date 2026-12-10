import type { LucideIcon } from "lucide-react";
import { Link } from "react-router";
import { cn } from "@/client/lib/utils";
import { UpdateDot } from "./UpdateDot";

export interface SectionNavItem {
  to: string;
  label: string;
  // NOTE: the label in the phone's row, where a column of the whole label does not fit 390 px
  // ("Agentes e chaves", "Exclusões agendadas"). The side column shows `label`, and the link is
  // named by `label` in both, so the short label must be a part of it (WCAG 2.5.3, label in name: a
  // voice user says the word on screen).
  shortLabel?: string;
  icon: LucideIcon;
  // NOTE: fazer-ai/projects#654. A dot over the icon, in both layouts (Settings' "update in your
  // reports").
  dot?: boolean;
  // NOTE: a number beside the label in the column, and a dot over the icon in the row, where the
  // columns leave no room for it. `countLabel` says it in words for a screen reader in both.
  count?: number;
  countLabel?: string;
}

// NOTE: every class is written out per breakpoint so Tailwind sees it. Both follow the width of a
// named size container around the nav, not the viewport: beside the app's sidebar a wide window
// still leaves the content too narrow for a side column (Settings, review round 1 of #79). The
// Admin's breakpoint is in `em` of its container, whose font-size is four steps of `--spacing`
// (AdminLayout), so it grows with the density like the column and the users table beside it do.
// NOTE: no gap between the links of the phone's row, in both layouts, so they read the same and a
// label gets the width a gap would take. The column keeps its gap. The row's labels are `text-2xs`:
// Settings' five columns at 390 px leave about 70 px a label, which "Notificações" and
// "Preferências" overflow at `text-xs` in either density (measured on #986).
const CLASSES = {
  settings: {
    nav: "@3xl/settings:flex @3xl/settings:w-48 @3xl/settings:shrink-0 @3xl/settings:flex-col @3xl/settings:gap-1",
    link: "@3xl/settings:flex-row @3xl/settings:gap-2 @3xl/settings:px-2.5 @3xl/settings:py-1.5 @3xl/settings:text-sm",
    label: "@3xl/settings:truncate @3xl/settings:text-left",
    short: "@3xl/settings:hidden",
    long: "hidden @3xl/settings:inline",
    count: "hidden @3xl/settings:inline",
    countDot: "@3xl/settings:hidden",
  },
  admin: {
    nav: "@min-[64em]/admin:flex @min-[64em]/admin:w-52 @min-[64em]/admin:shrink-0 @min-[64em]/admin:flex-col @min-[64em]/admin:gap-1",
    link: "@min-[64em]/admin:flex-row @min-[64em]/admin:gap-2 @min-[64em]/admin:px-2.5 @min-[64em]/admin:py-1.5 @min-[64em]/admin:text-sm",
    label: "@min-[64em]/admin:truncate @min-[64em]/admin:text-left",
    short: "@min-[64em]/admin:hidden",
    long: "hidden @min-[64em]/admin:inline",
    count: "hidden @min-[64em]/admin:inline",
    countDot: "@min-[64em]/admin:hidden",
  },
} as const;

// NOTE: the phone's row is a grid of equal columns in at most two rows, the second aligned under
// the first from the left: as many columns as half the sections, rounded up (the Admin's seven are
// 4 + 3, Settings' nine are 5 + 4). Content-sized columns spread the second row apart and out of
// line with the first (verifier on #986). Indexed by the number of sections; every class is written
// out so Tailwind sees it.
const GRID_COLUMNS = [
  "grid-cols-1",
  "grid-cols-1",
  "grid-cols-1",
  "grid-cols-2",
  "grid-cols-2",
  "grid-cols-3",
  "grid-cols-3",
  "grid-cols-4",
  "grid-cols-4",
  "grid-cols-5",
  "grid-cols-5",
  "grid-cols-6",
  "grid-cols-6",
] as const;

// NOTE: on a phone a label wraps inside its column, between words and, in a word longer than the
// column (320 px leaves Settings about 56 px a link in the comfortable density), inside it, so it is
// read whole; beside the content each section has a row of its own and truncates (Codex r9 on #986).
const LABEL =
  "max-w-full text-center leading-tight wrap-break-word hyphens-auto";

// NOTE: the section links of a layout with one route per section (Settings, the Admin panel). On a
// phone every section stays visible as a column (icon over label), instead of a strip that scrolls
// with no hint that more sections exist past the edge, or a select that hides them. From the
// container's breakpoint up, a column of rows beside the content.
export function SectionNav({
  label,
  items,
  current,
  layout,
}: {
  label: string;
  items: SectionNavItem[];
  // NOTE: the `to` of the section on screen; the caller decides how its path matches.
  current: string | undefined;
  layout: keyof typeof CLASSES;
}) {
  const classes = CLASSES[layout];
  return (
    <nav
      aria-label={label}
      className={cn(
        "grid",
        GRID_COLUMNS[Math.min(items.length, GRID_COLUMNS.length - 1)],
        classes.nav,
      )}
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = item.to === current;
        const count = item.count ?? 0;
        const countLabel = count > 0 ? item.countLabel : undefined;
        return (
          <Link
            key={item.to}
            to={item.to}
            aria-current={active ? "page" : undefined}
            aria-label={
              item.shortLabel
                ? [item.label, countLabel].filter(Boolean).join(", ")
                : undefined
            }
            className={cn(
              "flex min-w-0 flex-col items-center gap-1 rounded-md px-0 py-2 text-2xs font-medium transition-colors",
              classes.link,
              {
                "bg-bg-hover text-text-primary": active,
                "text-text-muted hover:bg-bg-tertiary hover:text-text-primary":
                  !active,
              },
            )}
          >
            <span className="relative shrink-0">
              <Icon className="h-4 w-4" aria-hidden="true" />
              {item.dot && (
                <UpdateDot className="absolute -top-0.5 -right-0.5 ring-2 ring-bg-secondary" />
              )}
              {count > 0 && (
                <span data-new-dot className={classes.countDot}>
                  <UpdateDot
                    label={false}
                    className="absolute -top-0.5 -right-0.5 ring-2 ring-bg-secondary"
                  />
                </span>
              )}
            </span>
            {item.shortLabel ? (
              <>
                <span
                  data-label
                  className={cn(LABEL, classes.label, classes.short)}
                >
                  {item.shortLabel}
                </span>
                <span
                  data-label
                  className={cn(LABEL, classes.label, classes.long)}
                >
                  {item.label}
                </span>
              </>
            ) : (
              <span data-label className={cn(LABEL, classes.label)}>
                {item.label}
              </span>
            )}
            {count > 0 && (
              <>
                <span
                  aria-hidden="true"
                  className={cn(
                    "rounded-full bg-accent-solid px-1.5 text-xs leading-5 text-accent-foreground tabular-nums",
                    classes.count,
                  )}
                >
                  {count}
                </span>
                {countLabel && !item.shortLabel && (
                  <span className="sr-only">{countLabel}</span>
                )}
              </>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
