import type { LucideIcon } from "lucide-react";
import { type ReactNode, useId, useRef } from "react";
import { cn } from "@/client/lib/utils";

export interface TabItem {
  key: string;
  label: string;
  icon?: LucideIcon;
  // NOTE: optional count pill, rendered only when greater than zero.
  badge?: number;
  // NOTE: "muted" is a count to read, not a call to act: a quiet grey pill instead of the accent one.
  badgeTone?: "accent" | "muted";
}

interface TabsProps {
  items: TabItem[];
  value: string;
  onChange: (key: string) => void;
  // NOTE: the active panel's content. When given, this renders the matching
  // <div role="tabpanel"> and completes the ARIA tabs contract (aria-controls on
  // the selected tab, aria-labelledby back on the panel). Omit it only for a
  // bare tablist that drives something the caller wires up itself: the tabs then
  // carry no aria-controls at all, because a reference to an id that is not in
  // the document is worse than no reference.
  children?: ReactNode;
  className?: string;
  panelClassName?: string;
  "aria-label"?: string;
}

// In-page tablist with roving focus: only the selected tab is tabbable, and the
// arrow keys move the selection (the ARIA tabs pattern).
//
// NOTE: for sections that should be linkable and survive a refresh, use routes +
// <Outlet> instead (see SettingsLayout). Tabs are for in-page state only.
export function Tabs({
  items,
  value,
  onChange,
  children,
  className,
  panelClassName,
  ...aria
}: TabsProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const baseId = useId();
  const hasPanel = children !== undefined;
  const selectedIndex = items.findIndex((item) => item.key === value);
  // NOTE: roving focus needs exactly one tab in the tab order. When `value`
  // matches no item (dynamic items filtered or swapped out from under it),
  // every tab would be tabIndex={-1} and the keyboard could never enter the
  // tablist to recover. The first tab holds the tab stop in that case;
  // `aria-selected` still tells the truth, which is that nothing is selected.
  const focusIndex = Math.max(selectedIndex, 0);
  // NOTE: keyed by INDEX, not by `item.key`. A key is arbitrary caller text and
  // an id cannot hold whitespace: a key like "in progress" would produce an
  // invalid id, and the panel's aria-labelledby would then parse as two id
  // references and resolve to neither, leaving the panel unnamed.
  const tabId = (index: number) => `${baseId}-tab-${index}`;
  // NOTE: one id, not one per tab. Only the selected panel is ever in the DOM
  // (the caller renders `children` from `value`), so pointing every tab at its
  // own panel id would leave every inactive tab with a dangling aria-controls.
  const panelId = `${baseId}-panel`;

  function onKeyDown(event: React.KeyboardEvent, index: number) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const next = (index + direction + items.length) % items.length;
    const target = items[next];
    if (!target) return;
    onChange(target.key);
    refs.current[next]?.focus();
  }

  return (
    <>
      <div
        role="tablist"
        aria-label={aria["aria-label"]}
        // NOTE: overflow-y-hidden is load-bearing. `overflow-x: auto` alone makes the
        // y axis compute to `auto` too (per spec), and the tabs' -mb-px (1px over the
        // container border) is then enough to trigger a spurious vertical scrollbar.
        className={cn(
          "relative flex gap-1 overflow-x-auto overflow-y-hidden border-b border-border",
          className,
        )}
      >
        {items.map((item, index) => {
          const active = item.key === value;
          const Icon = item.icon;
          return (
            <button
              key={item.key}
              ref={(el) => {
                refs.current[index] = el;
              }}
              type="button"
              role="tab"
              id={tabId(index)}
              aria-selected={active}
              aria-controls={hasPanel && active ? panelId : undefined}
              tabIndex={index === focusIndex ? 0 : -1}
              onClick={() => onChange(item.key)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={cn(
                "-mb-px flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors",
                active
                  ? "border-accent text-text-primary"
                  : "border-transparent text-text-muted hover:text-text-secondary",
              )}
            >
              {Icon && <Icon className="h-4 w-4" aria-hidden="true" />}
              {item.label}
              {item.badge != null && item.badge > 0 && (
                <span
                  className={cn(
                    "inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-2xs leading-none font-medium",
                    item.badgeTone === "muted"
                      ? "bg-bg-tertiary text-text-secondary"
                      : "bg-accent-solid text-accent-foreground",
                  )}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {hasPanel &&
        (selectedIndex >= 0 ? (
          <div
            role="tabpanel"
            id={panelId}
            aria-labelledby={tabId(selectedIndex)}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: the ARIA tabs pattern asks for a focusable tabpanel so a panel whose content holds nothing focusable is still reachable from the tab that opened it; Radix does the same unconditionally.
            tabIndex={0}
            className={panelClassName}
          >
            {children}
          </div>
        ) : (
          // NOTE: `value` matches no item, so no tab owns this content. Keeping
          // the tabpanel role here would mount a focusable region with no name
          // and no tab pointing at it, which is worse than not claiming the
          // relationship: it announces itself as part of a tab structure it is
          // not part of. Dropping the panel entirely is worse still, since the
          // caller's content would vanish. So the content stays, plainly, and
          // becomes a real panel again the moment the selection is valid.
          <div className={panelClassName}>{children}</div>
        ))}
    </>
  );
}
