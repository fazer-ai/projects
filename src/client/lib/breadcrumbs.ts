import { routeMatchPath } from "@/client/lib/routePath";

export interface Breadcrumb {
  labelKey: string;
  defaultLabel: string;
  to?: string;
}

interface StaticRoute {
  path: string;
  labelKey: string;
  defaultLabel: string;
}

interface DynamicRoute {
  pattern: RegExp;
  resolve: (match: RegExpMatchArray) => {
    labelKey: string;
    defaultLabel: string;
  };
}

// NOTE: Static routes are matched by exact prefix during the walk, so adding a
// new page here makes it appear automatically in the trail.
// t('nav.admin', 'Admin')
// t('admin.users', 'Users')
// t('admin.tabs.organizations', 'Organizations')
// t('admin.tabs.agents', 'Agents and keys')
// t('admin.tabs.mcpClients', 'MCP clients')
// t('admin.tabs.limits', 'Limits')
// t('admin.tabs.deletions', 'Scheduled deletions')
// t('admin.tabs.community', 'Community Pro')
// t('admin.tabs.bugReports', 'Reported problems')
// t('admin.tabs.destinations', 'Report destinations')
// t('settings.title', 'Settings')
// t('settings.profile', 'Profile')
// t('settings.security', 'Security')
// t('settings.preferences', 'Preferences')
// t('settings.agents', 'Agents')
// t('settings.webhooks', 'Webhooks')
// t('settings.usageTab', 'Usage')
// t('settings.exportImport', 'Export and import')
// t('settings.notifications', 'Notifications')
// t('settings.about', 'About')
// t('settings.bugReports', 'Reports')
const STATIC_ROUTES: StaticRoute[] = [
  { path: "/admin", labelKey: "nav.admin", defaultLabel: "Admin" },
  { path: "/admin/users", labelKey: "admin.users", defaultLabel: "Users" },
  // NOTE: fazer-ai/projects#703. Each section of the Admin is a route of its own.
  {
    path: "/admin/organizations",
    labelKey: "admin.tabs.organizations",
    defaultLabel: "Organizations",
  },
  {
    path: "/admin/agents",
    labelKey: "admin.tabs.agents",
    defaultLabel: "Agents and keys",
  },
  {
    path: "/admin/mcp-clients",
    labelKey: "admin.tabs.mcpClients",
    defaultLabel: "MCP clients",
  },
  {
    path: "/admin/limits",
    labelKey: "admin.tabs.limits",
    defaultLabel: "Limits",
  },
  {
    path: "/admin/deletions",
    labelKey: "admin.tabs.deletions",
    defaultLabel: "Scheduled deletions",
  },
  // NOTE: fazer-ai/projects#654.
  {
    path: "/admin/bug-reports",
    labelKey: "admin.tabs.bugReports",
    defaultLabel: "Reported problems",
  },
  {
    path: "/admin/bug-reports/destinations",
    labelKey: "admin.tabs.destinations",
    defaultLabel: "Report destinations",
  },
  { path: "/settings", labelKey: "settings.title", defaultLabel: "Settings" },
  {
    path: "/settings/profile",
    labelKey: "settings.profile",
    defaultLabel: "Profile",
  },
  {
    path: "/settings/security",
    labelKey: "settings.security",
    defaultLabel: "Security",
  },
  {
    path: "/settings/preferences",
    labelKey: "settings.preferences",
    defaultLabel: "Preferences",
  },
  {
    path: "/settings/agents",
    labelKey: "settings.agents",
    defaultLabel: "Agents",
  },
  {
    path: "/settings/webhooks",
    labelKey: "settings.webhooks",
    defaultLabel: "Webhooks",
  },
  {
    path: "/settings/organization",
    labelKey: "settings.organization",
    defaultLabel: "Organization",
  },
  {
    path: "/settings/usage",
    labelKey: "settings.usageTab",
    defaultLabel: "Usage",
  },
  {
    path: "/settings/export-import",
    labelKey: "settings.exportImport",
    defaultLabel: "Export and import",
  },
  {
    path: "/settings/notifications",
    labelKey: "settings.notifications",
    defaultLabel: "Notifications",
  },
  {
    path: "/settings/bug-reports",
    labelKey: "settings.bugReports",
    defaultLabel: "Reports",
  },
  {
    path: "/settings/about",
    labelKey: "settings.about",
    defaultLabel: "About",
  },
];

// NOTE: Dynamic routes are matched when a prefix has no static entry. The
// resolver receives the RegExp match so it can surface the captured segment
// (e.g. a user email) as the default label.
const DYNAMIC_ROUTES: DynamicRoute[] = [
  {
    pattern: /^\/admin\/users\/([^/]+)$/,
    resolve: (match) => ({
      labelKey: "admin.user",
      defaultLabel: decodeURIComponent(match[1] ?? ""),
    }),
  },
];

function resolvePath(
  path: string,
): { labelKey: string; defaultLabel: string } | null {
  // NOTE: as the router matched it, so `/admin/Limits` names the limits (Codex r1 on #986).
  const key = routeMatchPath(path);
  const staticMatch = STATIC_ROUTES.find((r) => r.path === key);
  if (staticMatch) {
    return {
      labelKey: staticMatch.labelKey,
      defaultLabel: staticMatch.defaultLabel,
    };
  }
  for (const route of DYNAMIC_ROUTES) {
    const match = path.match(route.pattern);
    if (match) return route.resolve(match);
  }
  return null;
}

export function buildBreadcrumbs(pathname: string): Breadcrumb[] {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return [];

  const crumbs: Breadcrumb[] = [];
  for (let i = 0; i < segments.length; i++) {
    const path = `/${segments.slice(0, i + 1).join("/")}`;
    const label = resolvePath(path);
    if (!label) continue;
    const isLast = i === segments.length - 1;
    crumbs.push({
      labelKey: label.labelKey,
      defaultLabel: label.defaultLabel,
      to: isLast ? undefined : path,
    });
  }

  // NOTE: the isLast flag above is based on the raw segment index, so a path
  // like `/settings/unknown` still marks the `settings` crumb as non-last and
  // keeps it clickable. Override the final *matched* crumb to always be
  // non-navigable — the user is already there as far as breadcrumbs care.
  const last = crumbs[crumbs.length - 1];
  if (last) last.to = undefined;

  return crumbs;
}
