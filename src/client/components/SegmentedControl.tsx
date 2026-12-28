import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { menuContentCls, menuItemCls } from "@/client/components/menu-classes";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { Tooltip } from "@/client/components/Tooltip";
import { cn } from "@/client/lib/utils";

type SegmentIcon = ComponentType<SVGProps<SVGSVGElement>>;

interface SegmentedOptionBase<T extends string> {
  value: T;
  label: string;
  // NOTE: a number beside the label ("Unread 4"), shown in both layouts. Kept out of the label so
  // the compact layout can show it the same way and a screen reader reads it after the name.
  count?: number;
}

/**
 * An option with its icon. The icon is required: it tells the options apart at a glance. Pick the
 * lucide icon the app already uses for the same thing (Sun and Moon for the theme, the sidebar's
 * icon for a section), so the same concept has the same face everywhere.
 *
 * A group with no icons at all is the rare exception (the values are numbers, sizes or years, and
 * an icon would say nothing the label does not). It is a different component,
 * `<IconlessSegmentedControl reason="<why>">`, so the choice is written down where a reviewer
 * reads it. Never mix options with and without icons.
 */
export type SegmentedOption<T extends string> = SegmentedOptionBase<T> & {
  icon: SegmentIcon;
};
export type IconlessSegmentedOption<T extends string> =
  SegmentedOptionBase<T> & { icon?: never };

type SegmentedShared<T extends string> = {
  value: T;
  onChange: (value: T) => void;
  // NOTE: #684. The group takes the width its parent offers and the options share it (a control
  // that spans a popover or a form column). Without it the group is as wide as its options.
  fill?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
};

// NOTE: a radio group drawn as one segmented pill, for a setting with two to
// four mutually exclusive values. Real radio inputs, so arrow keys move the
// selection and the group is announced as one choice. It changes how the same content is shown:
// a list's filter ("To review / Approved / All") or order, a chart's period, a setting's value.
// Moving between different content (a record's details, its history) is <Tabs>.
//
// NOTE: the pill never wraps (Primer: "avoid wrapping buttons onto multiple lines"). Where its
// options do not fit on one line, the options not chosen drop their names and keep their icons and
// counts. Where even that does not fit, it becomes a button showing the chosen option, which opens
// the rest as a menu (Primer: "use icons only or replace the control with an ActionMenu"). It measures the width it
// is given, not the window's, so the control takes the whole line it sits on.
export function SegmentedControl<T extends string>({
  hideLabels = false,
  shortcut,
  ...props
}: SegmentedShared<T> & {
  options: SegmentedOption<T>[];
  // NOTE: icon-only segments (#81, the board's list/Kanban toggle): the label stays the radio's
  // accessible name and becomes the tooltip, so it is still announced and still shown on hover. A
  // row of icons is already as narrow as the control gets, so it never condenses nor turns into a
  // menu.
  hideLabels?: boolean;
  // NOTE: the single key that moves to the next option, with what it does ("next layout"). Shown in
  // every option's tooltip, so it reads as the group's key and not as that option's. The caller
  // registers the key (`useShortcut`); only the icon-only group shows it.
  shortcut?: { key: string; label: string };
}) {
  if (hideLabels) return <IconOnlyGroup {...props} shortcut={shortcut} />;
  return <SegmentedView {...props} />;
}

function IconOnlyGroup<T extends string>({
  value,
  options,
  onChange,
  className,
  fill: _fill,
  shortcut,
  ...aria
}: SegmentedShared<T> & {
  options: SegmentedOption<T>[];
  shortcut?: { key: string; label: string };
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={aria["aria-label"]}
      aria-labelledby={aria["aria-labelledby"]}
      aria-describedby={aria["aria-describedby"]}
      aria-keyshortcuts={shortcut?.key}
      className={cn(
        "inline-flex w-fit max-w-full shrink-0 gap-0.5 rounded-md border border-border bg-bg-tertiary p-0.5",
        className,
      )}
    >
      {options.map((option) => {
        const selected = option.value === value;
        const Icon = option.icon;
        return (
          <Tooltip
            key={option.value}
            content={
              shortcut ? (
                <span className="flex flex-col gap-1">
                  {option.label}
                  <span className="flex items-center gap-1.5 text-text-muted">
                    <kbd className="rounded border border-border px-1 font-mono text-2xs">
                      {shortcut.key.toUpperCase()}
                    </kbd>
                    {shortcut.label}
                  </span>
                </span>
              ) : (
                option.label
              )
            }
          >
            <label
              data-clickable="true"
              className={cn(
                // NOTE: 26px plus the group's padding and border is 32px, the height of the
                // toolbar controls beside it.
                "relative inline-flex h-6.5 w-7 items-center justify-center rounded-sm text-sm transition-colors focus-within:ring-2 focus-within:ring-border-focus",
                {
                  "bg-bg-hover font-medium text-text-primary": selected,
                  "text-text-muted hover:text-text-primary": !selected,
                },
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                checked={selected}
                onChange={() => onChange(option.value)}
                className="absolute inset-0 opacity-0"
              />
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="sr-only">{option.label}</span>
            </label>
          </Tooltip>
        );
      })}
    </div>
  );
}

/**
 * A segmented control with no icon on any option, the exception to `SegmentedOption`'s rule.
 * `reason` says why in a few words a reviewer can judge ("page sizes, the number is the label");
 * it is not shown.
 */
export function IconlessSegmentedControl<T extends string>({
  reason: _reason,
  ...props
}: SegmentedShared<T> & {
  options: IconlessSegmentedOption<T>[];
  reason: string;
}) {
  return <SegmentedView {...props} />;
}

type Layout = "full" | "condensed" | "menu";

function SegmentedView<T extends string>({
  value,
  options,
  onChange,
  fill = false,
  className,
  ...aria
}: SegmentedShared<T> & {
  options: (SegmentedOptionBase<T> & { icon?: SegmentIcon })[];
}) {
  const all = options;
  const name = useId();
  // NOTE: the menu portals into the modal or popover around the control, if any, so a modal's
  // scroll lock does not cancel the menu's own scrolling (fazer-ai/projects#237).
  const portalContainer = usePortalContainer();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const fullRef = useRef<HTMLDivElement | null>(null);
  const condensedRef = useRef<HTMLDivElement | null>(null);
  // NOTE: the open menu portals out of the box, so focus on one of its items is the control's too:
  // a choice there that lets the condensed layout fit again removes the menu with focus inside.
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState<Layout>("full");
  // NOTE: set when a layout change removes the element that had focus (a radio, or the menu button
  // after the menu restored focus to it), so focus moves to the control that replaced it instead
  // of falling to the document.
  const refocus = useRef(false);
  const labelId = useId();
  const valueId = useId();
  // NOTE: condensing needs an icon on every option: an option without one would be left with
  // nothing on screen. IconlessSegmentedControl goes from the full pill straight to the menu.
  const canCondense = all.every((option) => option.icon);

  useLayoutEffect(() => {
    const box = boxRef.current;
    const full = fullRef.current;
    const condensed = condensedRef.current;
    if (!box || !full) return;
    const measure = () => {
      // NOTE: both widths come from hidden copies laid out at their natural width (w-max), so the
      // choice never depends on which layout is showing.
      const room = box.clientWidth + 0.5;
      const next: Layout =
        full.scrollWidth <= room
          ? "full"
          : condensed && condensed.scrollWidth <= room
            ? "condensed"
            : "menu";
      const active = document.activeElement;
      const owned = box.contains(active) || !!menuRef.current?.contains(active);
      setLayout((prev) => {
        if (prev !== next && owned) refocus.current = true;
        return next;
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(full);
    if (condensed) observer.observe(condensed);
    return () => observer.disconnect();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `layout` is the trigger: focus moves once the new layout is in the DOM
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    const box = boxRef.current;
    const target =
      box?.querySelector<HTMLElement>("[role=radiogroup] input:checked") ??
      box?.querySelector<HTMLElement>("button[aria-haspopup=menu]");
    target?.focus();
  }, [layout]);

  const selected = all.find((option) => option.value === value);
  const SelectedIcon = selected?.icon;
  const track = "border-border bg-bg-tertiary gap-0.5 rounded-md border p-0.5";

  // NOTE: one pill, in two widths. "condensed" keeps the chosen option whole and leaves the others
  // their icon and count (Primer: "for narrow spaces, use icons only"), so every choice is still
  // one tap away and the label of any of them is one tap from showing. The name stays in the radio's
  // accessible name either way.
  function pill(mode: "full" | "condensed", live: boolean) {
    return all.map((option) => {
      const isSelected = option.value === value;
      const Icon = option.icon;
      const showLabel = mode === "full" || isSelected;
      const Segment = live ? "label" : "span";
      const segment = (
        // NOTE: #311. The radio covers its whole segment, transparent, instead
        // of being an sr-only pixel: a hit test aimed at the radio (Playwright's
        // `check()`) used to land on the icon painted over that pixel and was
        // refused. Covering the label keeps it inside it (#303) and on top of
        // the icon and text, so every point of the segment is the radio.
        <Segment
          key={option.value}
          data-clickable={live ? "true" : undefined}
          className={cn(
            "relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-sm px-2.5 text-sm whitespace-nowrap transition-colors focus-within:ring-2 focus-within:ring-border-focus",
            {
              "flex-1 justify-center": fill,
              "bg-bg-hover font-medium text-text-primary": isSelected,
              "text-text-muted hover:text-text-primary": !isSelected,
            },
          )}
        >
          {live && (
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={isSelected}
              onChange={() => onChange(option.value)}
              className="absolute inset-0 opacity-0"
            />
          )}
          {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
          <span className={cn({ "sr-only": !showLabel })}>{option.label}</span>
          {option.count != null && (
            <span className="text-xs text-text-muted tabular-nums">
              {option.count}
            </span>
          )}
        </Segment>
      );
      // NOTE: fazer-ai/projects#1300. The name an icon alone does not show. Around every segment, the chosen
      // one's turned off, so a choice never replaces the radio that has the focus.
      return live && mode === "condensed" ? (
        <Tooltip
          key={option.value}
          content={option.label}
          disabled={isSelected}
        >
          {segment}
        </Tooltip>
      ) : (
        segment
      );
    });
  }

  const copy = "flex w-max flex-nowrap";

  return (
    // NOTE: only `fill` takes the whole row. Otherwise the box sizes to the full pill (the sizer
    // below) and shrinks from there, so it shares a wrapping row with its neighbours.
    <div
      ref={boxRef}
      className={cn(
        "relative min-w-0",
        fill ? "w-full" : "max-w-full",
        className,
      )}
    >
      {/* NOTE: the copies measured for each layout's natural width. Clipped inside the box, so a
          copy wider than the screen never gives the page a horizontal scrollbar. */}
      <div
        aria-hidden="true"
        className="pointer-events-none invisible absolute inset-0 overflow-hidden"
      >
        <div ref={fullRef} className={cn(track, copy, "absolute top-0 left-0")}>
          {pill("full", false)}
        </div>
        {canCondense && (
          <div
            ref={condensedRef}
            className={cn(track, copy, "absolute top-0 left-0")}
          >
            {pill("condensed", false)}
          </div>
        )}
      </div>
      {/* NOTE: what sizes the box where its parent sizes to content (a settings row, a toolbar):
          the full pill, wrapping, at no height. Its widest line is the full pill, so the box asks
          for room for every label whatever layout is showing, and it can still shrink to the
          widest option. Without it a box that once condensed kept the condensed width. */}
      <div
        aria-hidden="true"
        className={cn(
          track,
          "pointer-events-none invisible flex h-0 flex-wrap overflow-hidden border-y-0 py-0",
        )}
      >
        {pill("full", false)}
      </div>
      {layout !== "menu" && (
        <div
          role="radiogroup"
          aria-label={aria["aria-label"]}
          aria-labelledby={aria["aria-labelledby"]}
          aria-describedby={aria["aria-describedby"]}
          className={cn(track, "flex w-max max-w-full flex-nowrap", {
            "min-w-full": fill,
          })}
        >
          {pill(layout, true)}
        </div>
      )}
      {layout === "menu" && (
        // NOTE: where the pill does not fit, a button that shows the chosen option (its icon, name
        // and count) and opens the others as a menu, each with its icon and a check on the chosen
        // one: guiche-artes' order menu, in UserMenu's look. Never a native <select>: its options
        // cannot carry an icon or a count, and it reads as a form field, not a view switch.
        <DropdownMenuPrimitive.Root>
          <DropdownMenuPrimitive.Trigger
            // NOTE: the group's name and then the chosen option, so a screen reader says "Show,
            // Unread 4" without opening the menu (an aria-label alone would replace the visible
            // value).
            aria-labelledby={`${aria["aria-labelledby"] ?? labelId} ${valueId}`}
            aria-describedby={aria["aria-describedby"]}
            data-segmented-menu=""
            className={cn(
              track,
              "group flex h-8 w-full items-center gap-1.5 px-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
            )}
          >
            {SelectedIcon && (
              <SelectedIcon
                className="h-3.5 w-3.5 shrink-0 text-text-primary"
                aria-hidden="true"
              />
            )}
            {aria["aria-label"] && !aria["aria-labelledby"] && (
              <span id={labelId} hidden>
                {aria["aria-label"]}
              </span>
            )}
            <span id={valueId} className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-text-primary">
                {selected?.label}
              </span>
              {selected?.count != null && (
                <span className="text-xs text-text-muted tabular-nums">
                  {selected.count}
                </span>
              )}
            </span>
            <ChevronDown
              className="ml-auto h-4 w-4 shrink-0 text-text-muted transition-transform group-data-[state=open]:rotate-180"
              aria-hidden="true"
            />
          </DropdownMenuPrimitive.Trigger>
          <DropdownMenuPrimitive.Portal container={portalContainer}>
            <DropdownMenuPrimitive.Content
              ref={menuRef}
              align="start"
              sideOffset={6}
              // NOTE: the popover layer, not the dropdown one: a control in the board's Display
              // popover (on --z-popover) would paint the popover over its own menu.
              className={cn(
                // NOTE: scrolls inside the room Radix measures, so a short window still reaches
                // every option while the menu locks the page's scroll.
                menuContentCls
                  .replace("z-(--z-dropdown)", "z-(--z-popover)")
                  .replace(
                    "overflow-hidden",
                    "overflow-x-hidden overflow-y-auto",
                  ),
                "max-h-(--radix-dropdown-menu-content-available-height) min-w-(--radix-dropdown-menu-trigger-width)",
              )}
            >
              <DropdownMenuPrimitive.RadioGroup
                value={value}
                // NOTE: Radix reports a choice of the item already checked, which a radio never
                // does: the board's Group by wrote `group=status` over an ungrouped list.
                onValueChange={(next) => {
                  if (next !== value) onChange(next as T);
                }}
              >
                {all.map((option) => {
                  const Icon = option.icon;
                  return (
                    <DropdownMenuPrimitive.RadioItem
                      key={option.value}
                      value={option.value}
                      className={menuItemCls}
                    >
                      {Icon && <Icon className="h-4 w-4" aria-hidden="true" />}
                      <span className="flex-1">{option.label}</span>
                      {option.count != null && (
                        <span className="text-xs text-text-muted tabular-nums">
                          {option.count}
                        </span>
                      )}
                      <span className="flex w-3.5 justify-center">
                        <DropdownMenuPrimitive.ItemIndicator>
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        </DropdownMenuPrimitive.ItemIndicator>
                      </span>
                    </DropdownMenuPrimitive.RadioItem>
                  );
                })}
              </DropdownMenuPrimitive.RadioGroup>
            </DropdownMenuPrimitive.Content>
          </DropdownMenuPrimitive.Portal>
        </DropdownMenuPrimitive.Root>
      )}
    </div>
  );
}
