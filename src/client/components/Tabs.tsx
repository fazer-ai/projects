import type { LucideIcon } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
} from "react";
import { FADE_PX, useEdgeFade } from "@/client/hooks/useEdgeFade";
import { cn } from "@/client/lib/utils";

interface TabItemBase {
  key: string;
  label: string;
  // NOTE: optional count pill, rendered only when greater than zero.
  badge?: number;
  // NOTE: "muted" is a count to read, not a call to act: a quiet grey pill instead of the accent one.
  badgeTone?: "accent" | "muted";
}

/**
 * A tab with its icon. The icon is required: it is what tells the tabs apart at a glance, and on a
 * narrow screen it is what still shows of a tab scrolled half out of view. Pick the lucide icon the
 * app already uses for the same thing (the sidebar, a page heading, an empty state), so the same
 * concept has the same face everywhere. Name what each tab shows and search lucide.dev for it.
 *
 * A tablist with no icons at all is the rare exception (the labels are numbers, years or sizes,
 * and an icon would say nothing the label does not). It is a different component,
 * `<IconlessTabs reason="<why>">`, so the choice is written down where a reviewer reads it. Never
 * mix tabs with and without icons.
 */
export type TabItem = TabItemBase & { icon: LucideIcon };
export type IconlessTabItem = TabItemBase & { icon?: never };

type TabsViewProps = TabsShared & {
  items: (TabItemBase & { icon?: LucideIcon })[];
};

type TabsShared = {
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
};

// In-page tablist with roving focus: only the selected tab is tabbable, and the
// arrow keys move the selection (the ARIA tabs pattern).
//
// NOTE: for sections that should be linkable and survive a refresh, use routes +
// <Outlet> instead (see SettingsLayout). Tabs are for in-page state only, and they switch between
// different content (a record's details, its history, its files). How the same content is shown
// (a list's filter or order, a chart's period, a setting's value) is a <SegmentedControl>.
//
// NOTE: on a screen too narrow for every tab the row scrolls sideways, never wraps, and the edge
// that hides a tab fades out so the row says there is more of it.
export type TabsProps = TabsShared & { items: TabItem[] };

export function Tabs(props: TabsProps) {
  return <TabsView {...props} />;
}

/**
 * Tabs with no icon on any of them, the exception to `TabItem`'s rule. `reason` says why in a few
 * words a reviewer can judge ("page sizes, the number is the label"); it is not shown.
 */
export function IconlessTabs({
  reason: _reason,
  ...props
}: TabsShared & { items: IconlessTabItem[]; reason: string }) {
  return <TabsView {...props} />;
}

function TabsView({
  items,
  value,
  onChange,
  children,
  className,
  panelClassName,
  ...aria
}: TabsViewProps) {
  const tabs = items;
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const baseId = useId();
  const hasPanel = children !== undefined;
  const selectedIndex = tabs.findIndex((item) => item.key === value);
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

  // NOTE: the selected tab is scrolled into the row's view when it changes (a tab chosen by
  // keyboard past the edge, or a value set from outside) and when the row or its tabs change size
  // (a narrowed window), by moving the row itself: scrollIntoView would also scroll the page.
  const reveal = useCallback(() => {
    const list = listRef.current;
    const tab = refs.current[selectedIndex];
    if (!list || !tab) return;
    // NOTE: the row is `relative`, so in a browser it is the tab's offset parent and offsetLeft is
    // already measured from it. From any other offset parent the row's own offset comes off.
    const left =
      tab.offsetParent === list
        ? tab.offsetLeft
        : tab.offsetLeft - list.offsetLeft;
    // NOTE: fazer-ai/projects#1300. An edge fades while a tab is past it, so the chosen one stops short of the
    // fade. One too wide for the room between the two shows its start.
    const from = left - (selectedIndex > 0 ? FADE_PX : 0);
    const to =
      left + tab.offsetWidth + (selectedIndex < tabs.length - 1 ? FADE_PX : 0);
    if (from < list.scrollLeft) list.scrollLeft = from;
    else if (to > list.scrollLeft + list.clientWidth)
      list.scrollLeft = Math.min(from, to - list.clientWidth);
  }, [selectedIndex, tabs.length]);
  useLayoutEffect(reveal, [reveal]);
  const fade = useEdgeFade(listRef, tabs.length, reveal);

  function onKeyDown(event: React.KeyboardEvent, index: number) {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const next = (index + direction + tabs.length) % tabs.length;
    const target = tabs[next];
    if (!target) return;
    onChange(target.key);
    refs.current[next]?.focus();
  }

  return (
    <>
      <div
        ref={listRef}
        role="tablist"
        aria-label={aria["aria-label"]}
        // NOTE: overflow-y-hidden is load-bearing. `overflow-x: auto` alone makes the
        // y axis compute to `auto` too (per spec), and the tabs' -mb-px (1px over the
        // container border) is then enough to trigger a spurious vertical scrollbar.
        className={cn(
          "relative flex gap-1 overflow-x-auto overflow-y-hidden border-b border-border",
          className,
        )}
        style={fade.style}
      >
        {tabs.map((item, index) => {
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
