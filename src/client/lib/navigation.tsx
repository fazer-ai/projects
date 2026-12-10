import {
  CalendarCheck2,
  CalendarRange,
  ListChecks,
  Settings,
  Shield,
  Trash2,
  UserCheck,
} from "lucide-react";
import type { ElementType } from "react";
import type { NavCountKey } from "@/client/contexts/TasksLiveContext";
import { MY_TASKS_PATHS } from "@/client/lib/myTasks";
import { REVIEWS_PATHS } from "@/client/lib/reviews";

// NOTE: ElementType (not ComponentType) so it fits lucide's ForwardRefExotic
// components, inline React icons, and `<img>`-based brand marks without
// per-item casts.
export type NavItemIcon = ElementType<{
  className?: string;
  "aria-hidden"?: boolean | "true" | "false";
}>;

export interface NavItem {
  to: string;
  labelKey: string;
  defaultLabel: string;
  icon: NavItemIcon;
  // NOTE: the view counter shown next to the item, from `GET /views/counts`.
  countKey?: NavCountKey;
  // NOTE: fazer-ai/projects#654. A count the sidebar shows beside the label, not a view's: the bug
  // reports still in New, the same number as the Admin's section (with BUG_REPORTS_ENABLED on).
  // NOTE: the Admin's mark: new bug reports plus accounts waiting for verification (fazer-ai/projects#1032).
  badge?: "adminBugReports";
  // NOTE: bump to requiredRole if more roles are added
  requireAdmin?: boolean;
  // NOTE: match the path exactly. Needed by an item whose path is a prefix of another item's, or
  // both would be marked current on the deeper page (`/settings` on `/settings/profile`).
  end?: boolean;
  // NOTE: items shown indented under this one, always open: the scopes of one page (My tasks and
  // its Today and Next 7 days). A parent with children should set `end`, or it reads as current on
  // every child's page too.
  children?: NavItem[];
  // NOTE: optional heading the sidebar groups this item under. Consecutive
  // items with the same `labelKey` form one group; items without a section
  // render first, with no heading. Add the key's magic comment next to the
  // item like the labels above. The template ships without sections: with
  // three items a heading is noise, but a derived app with a dozen needs them.
  section?: { labelKey: string; defaultLabel: string };
}

export interface NavGroup {
  section: NavItem["section"] | null;
  items: NavItem[];
}

export function groupNavItems(items: NavItem[]): NavGroup[] {
  const groups: NavGroup[] = [];
  for (const item of items) {
    const key = item.section?.labelKey ?? null;
    const last = groups.at(-1);
    if (last && (last.section?.labelKey ?? null) === key) {
      last.items.push(item);
    } else {
      groups.push({ section: item.section ?? null, items: [item] });
    }
  }
  return groups;
}

// t('nav.myTasks', 'My tasks')
// t('nav.today', 'Today')
// t('nav.upcoming', 'Next 7 days')
// t('nav.reviews', 'Reviews')
// t('nav.trash', 'Trash')
// t('nav.admin', 'Admin')
// t('nav.settings', 'Settings')
export const NAV_ITEMS: NavItem[] = [
  {
    to: MY_TASKS_PATHS.all,
    labelKey: "nav.myTasks",
    defaultLabel: "My tasks",
    icon: ListChecks,
    countKey: "mine",
    end: true,
    children: [
      {
        to: MY_TASKS_PATHS.today,
        labelKey: "nav.today",
        defaultLabel: "Today",
        icon: CalendarCheck2,
        countKey: "today",
      },
      {
        to: MY_TASKS_PATHS.upcoming,
        labelKey: "nav.upcoming",
        defaultLabel: "Next 7 days",
        icon: CalendarRange,
        countKey: "upcoming",
      },
    ],
  },
  {
    to: REVIEWS_PATHS.me,
    labelKey: "nav.reviews",
    defaultLabel: "Reviews",
    icon: UserCheck,
    countKey: "reviews",
  },
  {
    to: "/lixeira",
    labelKey: "nav.trash",
    defaultLabel: "Trash",
    icon: Trash2,
  },
  {
    to: "/admin",
    labelKey: "nav.admin",
    defaultLabel: "Admin",
    icon: Shield,
    requireAdmin: true,
    badge: "adminBugReports",
    // NOTE: no `end`: every section of the Admin is a route under /admin (fazer-ai/projects#703),
    // and the item stays current on each of them.
  },
  {
    to: "/settings",
    labelKey: "nav.settings",
    defaultLabel: "Settings",
    icon: Settings,
  },
];

export function filterNavItems(
  items: NavItem[],
  role: string | undefined,
): NavItem[] {
  return items
    .filter((item) => !item.requireAdmin || role === "ADMIN")
    .map((item) =>
      item.children
        ? { ...item, children: filterNavItems(item.children, role) }
        : item,
    );
}
