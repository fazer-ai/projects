import { ArrowLeft, ChevronRight, type LucideIcon } from "lucide-react";
import {
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, Navigate } from "react-router";
import { routeMatchPath } from "@/client/lib/routePath";
import { DrawnBehindPanelContext } from "@/client/lib/unsavedGuard";
import { cn } from "@/client/lib/utils";
import { UpdateDot } from "./UpdateDot";

// NOTE: fazer-ai/projects#1112 (the template's #781), the one navigation of every screen split into
// sections with a route each (Settings, the Admin), with no tabs on top
// (docs/settings-navigation.md). Where the screen is wide, a sticky column of the sections in named
// groups beside the content. Where it is narrow, the parent/detail pattern of GitHub's settings
// (Primer, "sidebar as index of links to detail pages"): the screen's root is the list of sections,
// and a section opens alone with a link back to it.

export type SectionItem = {
  // NOTE: the section's route, which names it: the active one is matched against it.
  to: string;
  // NOTE: where the link leads when that is not the bare route (the Admin's users open on their
  // pending tab while an account waits, fazer-ai/projects#1032).
  href?: string;
  label: string;
  icon: LucideIcon;
  // NOTE: a number beside the label in both layouts (the Admin's new reports, the accounts waiting
  // for verification), and what a screen reader says for it.
  count?: number;
  countLabel?: string;
  // NOTE: a dot beside the label (Settings' "update in your reports"), which says itself.
  dot?: boolean;
};
// NOTE: a group's name shows only where the screen has two groups or more: one name over every
// section says nothing.
export type SectionGroup = { id: string; label?: string; items: SectionItem[] };

// NOTE: the breakpoint, in rem so it follows the root font size: the screen's own width, never the
// window's, since the app's sidebar takes its share.
export const SECTIONS_WIDE_MIN_REM = 48;

export function sectionsWideAt(width: number, rootFontPx: number) {
  return width >= SECTIONS_WIDE_MIN_REM * rootFontPx;
}

function rootFontPx() {
  return (
    Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  );
}

// NOTE: null until the first measure, so neither layout flashes before the other.
export function useSectionsWide(ref: RefObject<HTMLElement | null>) {
  const [wide, setWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWide(sectionsWideAt(el.clientWidth, rootFontPx()));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return wide;
}

// NOTE: the address as the router matched it (routeMatchPath: escapes decoded, no trailing slash,
// any letter case), with the root as "/".
export function sectionPath(pathname: string) {
  return routeMatchPath(pathname) || "/";
}

// NOTE: the item whose route is the longest prefix of the address, so Report destinations
// (`/admin/bug-reports/destinations`) wins over Reported problems (`/admin/bug-reports`).
export function activeSection(groups: SectionGroup[], pathname: string) {
  const path = sectionPath(pathname);
  let best: SectionItem | null = null;
  for (const group of groups)
    for (const item of group.items)
      if (
        (path === item.to || path.startsWith(`${item.to}/`)) &&
        (!best || item.to.length > best.to.length)
      )
        best = item;
  return best;
}

function Marks({ item }: { item: SectionItem }) {
  return (
    <>
      {item.dot && <UpdateDot className="shrink-0" />}
      {!!item.count && (
        <span
          data-section-count=""
          className="shrink-0 rounded-full bg-accent-solid px-1.5 text-xs leading-5 font-semibold text-accent-foreground tabular-nums"
        >
          <span aria-hidden="true">{item.count}</span>
          <span className="sr-only">{item.countLabel ?? item.count}</span>
        </span>
      )}
    </>
  );
}

function SectionRail({
  label,
  groups,
  active,
}: {
  label: string;
  groups: SectionGroup[];
  active: SectionItem | null;
}) {
  const named = groups.length > 1;
  const ref = useRef<HTMLElement>(null);
  // NOTE: the verifier on #1265. No taller than the scroller's room below its padding: a taller
  // column stuck at the top reached past the row's end at the bottom of a long section, and the row
  // pushed it up by the difference. What does not fit scrolls inside the column.
  useLayoutEffect(() => {
    const rail = ref.current;
    const scroller = scrollerOf(rail);
    if (!rail || !(scroller instanceof HTMLElement)) return;
    const fit = () => {
      const style = getComputedStyle(scroller);
      const room =
        scroller.clientHeight -
        Number.parseFloat(style.paddingTop) -
        Number.parseFloat(style.paddingBottom);
      rail.style.maxHeight = room > 0 ? `${room}px` : "";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  // NOTE: Codex r4 on #1265. The column scrolls on its own once capped, so the active link is
  // brought into it (and only it: the page and the focus stay where they are) on arrival, on
  // history navigation and when the room changes.
  // NOTE: fazer-ai/projects#1301. A link or a group that comes or goes (Agents and keys, once the session
  // confirms a promotion) moves the active link without the column's box changing size, so the groups
  // are watched too, and watched again when one comes or goes.
  const activeTo = active?.to;
  const groupIds = groups.map((group) => group.id).join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the groups on screen are what is watched.
  useLayoutEffect(() => {
    const rail = ref.current;
    if (!rail || !activeTo) return;
    const show = () => {
      const link = rail.querySelector<HTMLElement>(
        `[data-section-to="${CSS.escape(activeTo)}"]`,
      );
      if (!link) return;
      const box = rail.getBoundingClientRect();
      const at = link.getBoundingClientRect();
      if (at.top < box.top) rail.scrollTop -= box.top - at.top;
      else if (at.bottom > box.bottom) rail.scrollTop += at.bottom - box.bottom;
    };
    show();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(show);
    observer.observe(rail);
    for (const group of rail.children) observer.observe(group);
    return () => observer.disconnect();
  }, [activeTo, groupIds]);
  return (
    <nav
      ref={ref}
      aria-label={label}
      data-section-rail=""
      // NOTE: the column stays in view while the section scrolls, at the same height from the first
      // pixel: it is the first thing in the scroller's content, so it starts where it sticks.
      className="sticky top-0 flex max-h-dvh w-52 shrink-0 flex-col gap-4 self-start overflow-y-auto"
    >
      {groups.map((group) => (
        <div key={group.id} className="flex flex-col gap-0.5">
          {named && group.label && (
            <p className="px-2.5 pb-1 text-xs font-medium text-text-muted">
              {group.label}
            </p>
          )}
          {group.items.map((item) => {
            const Icon = item.icon;
            const on = item.to === active?.to;
            return (
              <Link
                key={item.to}
                to={item.href ?? item.to}
                data-section-to={item.to}
                aria-current={on ? "page" : undefined}
                className={cn(
                  "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors",
                  {
                    "bg-bg-hover font-medium text-text-primary": on,
                    "text-text-secondary hover:bg-bg-tertiary hover:text-text-primary":
                      !on,
                  },
                )}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span data-label className="min-w-0 flex-1 wrap-break-word">
                  {item.label}
                </span>
                <Marks item={item} />
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

function SectionIndex({
  label,
  groups,
}: {
  label: string;
  groups: SectionGroup[];
}) {
  const named = groups.length > 1;
  return (
    <nav
      aria-label={label}
      data-section-index=""
      className="flex flex-col gap-5"
    >
      {groups.map((group) => (
        <div key={group.id} className="flex flex-col gap-2">
          {named && group.label && (
            <h2 className="px-1 text-xs font-medium text-text-muted">
              {group.label}
            </h2>
          )}
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-bg-secondary">
            {group.items.map((item) => {
              const Icon = item.icon;
              return (
                <li key={item.to}>
                  <Link
                    to={item.href ?? item.to}
                    data-section-to={item.to}
                    className="flex min-h-12 items-center gap-3 px-4 py-3 transition-colors hover:bg-bg-tertiary"
                  >
                    <Icon
                      className="h-5 w-5 shrink-0 text-text-secondary"
                      aria-hidden="true"
                    />
                    <span
                      data-label
                      className="min-w-0 flex-1 text-sm font-medium wrap-break-word text-text-primary"
                    >
                      {item.label}
                    </span>
                    <Marks item={item} />
                    <ChevronRight
                      className="h-4 w-4 shrink-0 text-text-muted"
                      aria-hidden="true"
                    />
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </nav>
  );
}

// NOTE: a section opened alone on a narrow screen: the way back to the list, and the section's name
// as the page's title.
export function SectionDetailHeading({
  backTo,
  backLabel,
  title,
}: {
  backTo: string;
  backLabel: string;
  title: string;
}) {
  return (
    <div className="flex flex-col gap-2" data-section-detail="">
      <Link
        to={backTo}
        data-section-back=""
        className="inline-flex w-fit items-center gap-1 text-sm text-accent"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        {backLabel}
      </Link>
      <h1
        tabIndex={-1}
        data-section-title=""
        className="text-2xl font-semibold wrap-break-word text-text-primary focus:outline-none"
      >
        {title}
      </h1>
    </div>
  );
}

function scrollerOf(el: HTMLElement | null) {
  for (let node = el?.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return document.scrollingElement;
}

export type SectionsView = { wide: boolean | null; detail: boolean };

// NOTE: the screen below its header: the column beside the content (wide), or the list of sections
// at the root and one section alone elsewhere (narrow). `atRoot` is the screen's own address with no
// section named, which opens the first section where the screen is wide. `header` gets the layout,
// so a narrow section can put its way back in place of the screen's title.
export function SectionsLayout({
  header,
  navLabel,
  groups,
  atRoot,
  active,
  contentAttrs,
  fullContent,
  children,
}: {
  header: (view: SectionsView) => ReactNode;
  navLabel: string;
  groups: SectionGroup[];
  atRoot: boolean;
  active: SectionItem | null;
  contentAttrs?: HTMLAttributes<HTMLDivElement> &
    Record<`data-${string}`, string>;
  // NOTE: the content takes the whole width left by the column (the Admin's tables), instead of
  // the reading column of a form.
  fullContent?: boolean;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const wide = useSectionsWide(box);
  const first = groups[0]?.items[0];
  // NOTE: Codex r2 on #1265. The root redirects only when it is reached on a wide screen, as part of
  // the navigation that reached it. A list already shown stays the list when the window widens: a
  // redirect then would be a navigation nobody made, replacing the entry a draft's guard protects (a
  // New task open over the list) or the task panel's own. The root drawn behind a task panel never
  // redirects either, and does once the panel closes, if it was never the list.
  const [listShown, setListShown] = useState(false);
  useEffect(() => {
    if (!atRoot) setListShown(false);
    else if (wide === false) setListShown(true);
  }, [atRoot, wide]);
  const behindPanel = useContext(DrawnBehindPanelContext) !== undefined;
  const redirect =
    wide === true && atRoot && !listShown && !behindPanel && first;
  const showIndex = atRoot && (wide === false || (wide === true && listShown));
  // NOTE: the verifier on #1265. Beside the column, the screen's title heads the content, not the
  // row: above the row it put the column that far down the page, and the column scrolled up with
  // the content by the title's height before it stuck.
  const railShown = wide === true && !showIndex;
  // NOTE: a new section, or the list again, opens at its top. The screen scrolls in an ancestor that
  // stays mounted (the app's <main>), so without this a section reached from the sticky column would
  // open as far down as the last one was scrolled. A resize or an update inside the same section
  // leaves the scroll alone.
  const shown = atRoot ? "" : (active?.to ?? "");
  const lastShown = useRef(shown);
  const lastIndex = useRef(showIndex);
  // NOTE: on a narrow screen the link that was used unmounts with the list (or the way back with the
  // section), so the focus goes where the person arrived: the section's title, or the list's link to
  // the section they left. Where the screen is wide the column stays mounted and keeps its focus.
  // NOTE: fazer-ai/projects#1301. Two ways leave no such place: the list still shown after the window
  // widened, whose section opens beside the column, and a section with no link in the list. The focus
  // then goes to the section's link in the column, or to the screen's title over the list. The root
  // that opens its first section by itself was no list: nobody was there, and the focus stays put.
  useEffect(() => {
    const left = lastShown.current;
    const fromIndex = lastIndex.current;
    lastIndex.current = showIndex;
    if (left === shown) return;
    lastShown.current = shown;
    scrollerOf(box.current)?.scrollTo({ top: 0 });
    const lost =
      !document.activeElement || document.activeElement === document.body;
    const target = shown
      ? (box.current?.querySelector<HTMLElement>("[data-section-title]") ??
        (lost && fromIndex
          ? box.current?.querySelector<HTMLElement>(
              `[data-section-rail] [data-section-to="${CSS.escape(shown)}"]`,
            )
          : null))
      : ([
          ...(box.current?.querySelectorAll<HTMLElement>(
            "nav[data-section-index] a",
          ) ?? []),
        ].find((link) => link.dataset.sectionTo === left) ??
        (lost && showIndex
          ? box.current?.querySelector<HTMLElement>("[data-sections-title]")
          : null));
    // NOTE: a section's title is at the top just scrolled to. The list's link may sit below a short
    // screen's fold, so it scrolls into view with the focus.
    target?.focus({ preventScroll: !!shown });
  }, [shown, showIndex]);
  return (
    <div ref={box} data-sections="" className="flex flex-col gap-6">
      {redirect && <Navigate to={first.href ?? first.to} replace />}
      {!railShown && header({ wide, detail: wide === false && !atRoot })}
      {showIndex && <SectionIndex label={navLabel} groups={groups} />}
      {/* NOTE: the content stays mounted under the list too (hidden), so a section that keeps its state
          while hidden loses nothing going back and forth. */}
      <div
        hidden={wide === null || showIndex || !!redirect}
        className="flex gap-10"
      >
        {wide && (
          <SectionRail label={navLabel} groups={groups} active={active} />
        )}
        <div
          {...contentAttrs}
          data-section-body=""
          className={cn("flex min-w-0 flex-1 flex-col gap-8", {
            "max-w-3xl": !fullContent,
          })}
        >
          {railShown && header({ wide, detail: false })}
          {children}
        </div>
      </div>
    </div>
  );
}
