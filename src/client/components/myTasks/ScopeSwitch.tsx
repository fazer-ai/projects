import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { usePortalContainer } from "@/client/components/PortalContainer";
import {
  menuContentCls,
  menuItemCls,
} from "@/client/components/projects/ProjectMenu";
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

// NOTE: one scope of a page that has several, each a page of its own: the address it opens, its
// short name (the tab), its full name (the accessible name and the menu) and, where the page shows
// them, how many tasks it holds (a person's page, fazer-ai/projects#248).
export interface ScopeTab {
  key: string;
  to: string;
  short: string;
  full: string;
  count?: number;
}

const named = (tab: ScopeTab) =>
  tab.count === undefined ? tab.full : `${tab.full} (${tab.count})`;

function TabCount({ count }: { count: number | undefined }) {
  if (count === undefined) return null;
  return (
    <span className="ml-1.5 text-xs text-text-muted tabular-nums">{count}</span>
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
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      short: t(LABEL_KEYS[key].short),
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      full: t(LABEL_KEYS[key].full),
    }),
  );
  return <ScopeTabs tabs={tabs} current={scope} />;
}

export function ScopeTabs({
  tabs,
  current,
}: {
  tabs: readonly ScopeTab[];
  current: string;
}) {
  const { t } = useTranslation();
  const { search } = useLocation();
  return (
    <nav aria-label={t("myTasks.scope.label", "Scope")} className="shrink-0">
      <div className="inline-flex gap-0.5 rounded-md border border-border bg-bg-tertiary p-0.5 max-sm:hidden">
        {tabs.map((tab) => {
          const isCurrent = tab.key === current;
          return (
            <Link
              key={tab.key}
              to={{ pathname: tab.to, search }}
              aria-current={isCurrent ? "page" : undefined}
              aria-label={named(tab)}
              className={cn(
                "inline-flex h-6.5 items-center rounded-sm px-2.5 text-sm whitespace-nowrap transition-colors",
                {
                  "bg-bg-hover font-medium text-text-primary": isCurrent,
                  "text-text-muted hover:text-text-primary": !isCurrent,
                },
              )}
            >
              {tab.short}
              <TabCount count={tab.count} />
            </Link>
          );
        })}
      </div>
      <ScopeMenu tabs={tabs} current={current} search={search} />
    </nav>
  );
}

// NOTE: the menu's links open another scope, which is another page: the switch there is a new
// element, so the history state asks it to take the focus back, as a menu hands it to its trigger.
const FOCUS_STATE = { focusScopeMenu: true };

function ScopeMenu({
  tabs,
  current,
  search,
}: {
  tabs: readonly ScopeTab[];
  current: string;
  search: string;
}) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  const { state } = useLocation();
  const trigger = useRef<HTMLButtonElement>(null);
  const refocus =
    typeof state === "object" && state !== null && "focusScopeMenu" in state;
  useEffect(() => {
    if (refocus) trigger.current?.focus();
  }, [refocus]);
  const active = tabs.find((tab) => tab.key === current);
  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <button
          ref={trigger}
          type="button"
          aria-label={t("myTasks.scope.menu", "Scope: {{scope}}", {
            scope: active ? named(active) : "",
          })}
          className="group inline-flex h-8 items-center gap-1 rounded-md border border-border bg-bg-tertiary pr-1.5 pl-2.5 text-sm font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-hover data-[state=open]:bg-bg-hover sm:hidden"
        >
          {active?.short}
          <TabCount count={active?.count} />
          <ChevronDown
            aria-hidden="true"
            className="h-3.5 w-3.5 text-text-muted transition-transform group-data-[state=open]:rotate-180"
          />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="start"
          sideOffset={6}
          className={menuContentCls}
        >
          {tabs.map((tab) => {
            const isCurrent = tab.key === current;
            return (
              <DropdownMenuPrimitive.Item key={tab.key} asChild>
                <Link
                  to={{ pathname: tab.to, search }}
                  state={isCurrent ? undefined : FOCUS_STATE}
                  aria-current={isCurrent ? "page" : undefined}
                  className={cn(menuItemCls, "justify-between")}
                >
                  <span>
                    {tab.full}
                    <TabCount count={tab.count} />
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
