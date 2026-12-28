import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  CalendarCheck2,
  CalendarRange,
  Check,
  ChevronDown,
  ListChecks,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { usePortalContainer } from "@/client/components/PortalContainer";
import {
  menuContentCls,
  menuItemCls,
} from "@/client/components/projects/ProjectMenu";
import { isShown } from "@/client/hooks/useTriggerShown";
import {
  MY_TASKS_PATHS,
  MY_TASKS_SCOPES,
  type MyTasksScope,
} from "@/client/lib/myTasks";
import { cn } from "@/client/lib/utils";

// t('myTasks.scope.all', 'All')
// t('myTasks.scope.today', 'Today')
// t('myTasks.scope.upcoming', '7 days')
// t('myTasks.scope.allLabel', 'All my tasks')
// t('myTasks.scope.todayLabel', 'Today')
// t('myTasks.scope.upcomingLabel', 'Next 7 days')
const LABEL_KEYS: Record<MyTasksScope, { short: string; full: string }> = {
  all: { short: "myTasks.scope.all", full: "myTasks.scope.allLabel" },
  today: { short: "myTasks.scope.today", full: "myTasks.scope.todayLabel" },
  upcoming: {
    short: "myTasks.scope.upcoming",
    full: "myTasks.scope.upcomingLabel",
  },
};

// NOTE: the same marks as the sidebar's My tasks, Today and Next 7 days, and a person's page's tabs
// of the same names.
export const MY_TASKS_SCOPE_ICONS: Record<MyTasksScope, LucideIcon> = {
  all: ListChecks,
  today: CalendarCheck2,
  upcoming: CalendarRange,
};

// NOTE: one scope of a page that has several, each a page of its own: the address it opens, its
// icon (required, as on every tab, fazer-ai/projects#1253: on the tab, on the phone's button for the
// current scope and on each option of its menu), its short name (the tab), its full name (the
// accessible name and the menu) and, where the page shows them, how many tasks it holds (a person's
// page, fazer-ai/projects#248).
export interface ScopeTab {
  key: string;
  to: string;
  icon: LucideIcon;
  short: string;
  full: string;
  count?: number;
}

function ScopeIcon({ tab }: { tab: ScopeTab | undefined }) {
  if (!tab) return null;
  const Icon = tab.icon;
  return <Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />;
}

const named = (tab: ScopeTab) =>
  tab.count === undefined ? tab.full : `${tab.full} (${tab.count})`;

function TabCount({ count }: { count: number | undefined }) {
  if (count === undefined) return null;
  return (
    <span className="ml-1.5 shrink-0 text-xs text-text-muted tabular-nums">
      {count}
    </span>
  );
}

// The scopes of My tasks drawn like the segmented control beside it, but as links: a scope is a
// page of its own (its URL is what a bookmark or the sidebar opens), so it is navigation, with
// `aria-current`, not a radio. The query string goes along, so a Display choice made on "All" is
// still there when the reader comes back to it. Below `sm` the three tabs do not fit beside the
// rest of the toolbar with the search open, so there it is one button named after the current
// scope, which opens the same three links as a menu.
export function ScopeSwitch({ scope }: { scope: MyTasksScope }) {
  const { t } = useTranslation();
  const tabs = MY_TASKS_SCOPES.map(
    (key): ScopeTab => ({
      key,
      to: MY_TASKS_PATHS[key],
      icon: MY_TASKS_SCOPE_ICONS[key],
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      short: t(LABEL_KEYS[key].short),
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      full: t(LABEL_KEYS[key].full),
    }),
  );
  return <ScopeTabs tabs={tabs} current={scope} />;
}

// NOTE: the room the tabs have in their row. In a row that wraps, the row's own width: the tabs can
// take a line of their own. In a row that does not (a board's toolbar), what the other controls
// leave: the tabs would push the last of them past the panel's edge (Codex r4 on #1280).
function roomFor(nav: HTMLElement) {
  const row = nav.parentElement;
  if (!row) return nav.clientWidth;
  const style = getComputedStyle(row);
  const width =
    row.clientWidth -
    Number.parseFloat(style.paddingLeft || "0") -
    Number.parseFloat(style.paddingRight || "0");
  if (style.display.includes("flex") && style.flexWrap === "nowrap") {
    const gap = Number.parseFloat(style.columnGap) || 0;
    const others = [...row.children].filter(
      (child) => child !== nav && (child as HTMLElement).offsetParent !== null,
    );
    const taken = others.reduce(
      (sum, child) => sum + child.getBoundingClientRect().width + gap,
      0,
    );
    return width - taken;
  }
  return width;
}

const tabCls =
  "inline-flex h-6.5 items-center gap-1.5 rounded-sm px-2.5 text-sm whitespace-nowrap transition-colors";

export function ScopeTabs({
  tabs,
  current,
}: {
  tabs: readonly ScopeTab[];
  current: string;
}) {
  const { t } = useTranslation();
  const { search } = useLocation();
  const navRef = useRef<HTMLElement>(null);
  const copyRef = useRef<HTMLDivElement>(null);
  // NOTE: where the tabs do not fit their room they are the menu, as below `sm`, rather than push
  // the controls beside them out of the panel.
  const [fits, setFits] = useState(true);
  // NOTE: fazer-ai/projects#1568. Opening the menu closes an empty search, and the tabs may fit again:
  // the button stays until the menu is gone, since the menu is placed against it.
  const [menuOpen, setMenuOpen] = useState(false);
  const collapsed = !fits || menuOpen;
  useLayoutEffect(() => {
    const nav = navRef.current;
    const copy = copyRef.current;
    if (!nav || !copy) return;
    const measure = () => setFits(copy.scrollWidth <= roomFor(nav) + 0.5);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    const row = nav.parentElement;
    // NOTE: the controls beside the tabs are observed as they are now: a control that replaces its
    // element (the board's search, a button that becomes a field and back) is observed again, or a
    // change of its width would go unmeasured (Codex r5 on #1280).
    const watch = () => {
      observer.disconnect();
      observer.observe(copy);
      if (!row) return;
      observer.observe(row);
      for (const child of row.children) observer.observe(child);
    };
    watch();
    // NOTE: observing a new element reports its size once, which measures again.
    const children = new MutationObserver(watch);
    if (row) children.observe(row, { childList: true });
    return () => {
      observer.disconnect();
      children.disconnect();
    };
  }, []);
  return (
    <nav
      ref={navRef}
      aria-label={t("myTasks.scope.label", "Scope")}
      // NOTE: the menu's button may shrink, its name cut short, where even it has little room (a
      // phone with the search open), never below its icon and arrow (`min-w-14`); the tabs never do, they
      // become the menu instead.
      className="relative min-w-14 shrink"
    >
      {/* NOTE: the tabs at their natural width, measured against the room. */}
      <div
        aria-hidden="true"
        className="pointer-events-none invisible absolute top-0 left-0 h-0 overflow-hidden"
      >
        <div
          ref={copyRef}
          className="inline-flex w-max gap-0.5 rounded-md border border-border p-0.5"
        >
          {tabs.map((tab) => (
            <span key={tab.key} className={cn(tabCls, "font-medium")}>
              <ScopeIcon tab={tab} />
              {tab.short}
              <TabCount count={tab.count} />
            </span>
          ))}
        </div>
      </div>
      <div
        className={cn(
          "gap-0.5 rounded-md border border-border bg-bg-tertiary p-0.5",
          collapsed ? "hidden" : "inline-flex max-sm:hidden",
        )}
      >
        {tabs.map((tab) => {
          const isCurrent = tab.key === current;
          return (
            <Link
              key={tab.key}
              to={{ pathname: tab.to, search }}
              aria-current={isCurrent ? "page" : undefined}
              aria-label={named(tab)}
              className={cn(tabCls, {
                "bg-bg-hover font-medium text-text-primary": isCurrent,
                "text-text-muted hover:text-text-primary": !isCurrent,
              })}
            >
              <ScopeIcon tab={tab} />
              {tab.short}
              <TabCount count={tab.count} />
            </Link>
          );
        })}
      </div>
      <ScopeMenu
        tabs={tabs}
        current={current}
        search={search}
        always={collapsed}
        onOpen={() => setMenuOpen(true)}
        onGone={() => setMenuOpen(false)}
      />
    </nav>
  );
}

// NOTE: the menu's links open another scope, which is another page: the switch there is a new
// element, so the history state asks it to take the focus back, as a menu hands it to its trigger.
// The current scope asks too: the choice closes an open search, and the tabs that fit again hide the button.
const FOCUS_STATE = { focusScopeMenu: true };

function ScopeMenu({
  tabs,
  current,
  search,
  always,
  onOpen,
  onGone,
}: {
  tabs: readonly ScopeTab[];
  current: string;
  search: string;
  onOpen: () => void;
  // The menu left the screen, past its closing animation.
  onGone: () => void;
  // NOTE: shown at any width, where the tabs do not fit their room.
  always: boolean;
}) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  const { state } = useLocation();
  const trigger = useRef<HTMLButtonElement>(null);
  const refocus =
    typeof state === "object" && state !== null && "focusScopeMenu" in state;
  const handled = useRef(false);
  // NOTE: the new page may first draw its tabs, then find they do not fit and show the button (or
  // the reverse), after this effect ran: it runs again when that changes, until the focus is in
  // the switch, on the button where it shows and on the current tab where the tabs do (Codex r5 on
  // #1280). A focus the reader moved elsewhere meanwhile is left alone.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `always` is the trigger: the switch changed which of its two shows
  useEffect(() => {
    if (!refocus) return;
    const button = trigger.current;
    const nav = button?.closest("nav");
    // NOTE: fazer-ai/projects#1300. A tab hidden with the focus on it keeps it until the browser notices, and
    // then the document has it: only one still drawn counts.
    const focused = document.activeElement;
    const drawn = !!focused && isShown(focused);
    if (!button || (drawn && nav?.contains(focused))) return;
    if (handled.current && drawn && focused !== document.body) return;
    handled.current = true;
    // NOTE: the button too may hold the focus once hidden, where the tabs came back to fit.
    if (isShown(button)) button.focus();
    if (!isShown(button) || document.activeElement !== button)
      nav?.querySelector<HTMLElement>("a[aria-current=page]")?.focus();
  }, [refocus, always]);
  const active = tabs.find((tab) => tab.key === current);
  return (
    <DropdownMenuPrimitive.Root
      onOpenChange={(open) => {
        if (open) onOpen();
      }}
    >
      <DropdownMenuPrimitive.Trigger asChild>
        <button
          ref={trigger}
          type="button"
          aria-label={t("myTasks.scope.menu", "Scope: {{scope}}", {
            scope: active ? named(active) : "",
          })}
          className={cn(
            "group inline-flex h-8 max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-bg-tertiary pr-1.5 pl-2.5 text-sm font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-hover data-[state=open]:bg-bg-hover",
            { "sm:hidden": !always },
          )}
        >
          <ScopeIcon tab={active} />
          {/* NOTE: fazer-ai/projects#1300. The name shrinks first. What does not fit beside it, the count and
              then the name itself, wraps to a second line this box does not show, rather than push the
              arrow out. The empty first item is what lets the name wrap. */}
          <span className="flex h-lh min-w-0 flex-wrap content-start items-center overflow-hidden before:h-lh before:w-0 before:content-['']">
            <span className="min-w-6 flex-[1_1_0] truncate text-left">
              {active?.short}
            </span>
            <TabCount count={active?.count} />
          </span>
          <ChevronDown
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 text-text-muted transition-transform group-data-[state=open]:rotate-180"
          />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="start"
          sideOffset={6}
          className={menuContentCls}
          // NOTE: fazer-ai/projects#1300. With the pointer, an open search closes as the menu opens, so the
          // tabs may be back, and the button hidden, once the menu is gone and hands it the focus.
          onCloseAutoFocus={(event) => {
            flushSync(onGone);
            const button = trigger.current;
            if (!button?.isConnected || isShown(button)) return;
            event.preventDefault();
            button
              .closest("nav")
              ?.querySelector<HTMLElement>("a[aria-current=page]")
              ?.focus();
          }}
        >
          {tabs.map((tab) => {
            const isCurrent = tab.key === current;
            return (
              <DropdownMenuPrimitive.Item key={tab.key} asChild>
                <Link
                  to={{ pathname: tab.to, search }}
                  state={FOCUS_STATE}
                  aria-current={isCurrent ? "page" : undefined}
                  className={cn(menuItemCls, "justify-between")}
                >
                  <span className="flex items-center gap-2">
                    <ScopeIcon tab={tab} />
                    <span>
                      {tab.full}
                      <TabCount count={tab.count} />
                    </span>
                  </span>
                  {isCurrent && (
                    <Check aria-hidden="true" className="h-3.5 w-3.5" />
                  )}
                </Link>
              </DropdownMenuPrimitive.Item>
            );
          })}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}
