import {
  Bot,
  Bug,
  Building2,
  ExternalLink,
  Gauge,
  Plug,
  Send,
  Trash2,
  Users,
} from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Outlet, useLocation } from "react-router";
import { PageContainer } from "@/client/components";
import { SectionNav } from "@/client/components/SectionNav";
import {
  useAuthRefresh,
  useBugReportsEnabled,
  useOrganizationRole,
} from "@/client/contexts/AuthContext";
import { useAdminBugReportSummary } from "@/client/lib/adminBugReportSummary";
import { useAdminPendingUsers } from "@/client/lib/adminPendingUsers";
import { DOCS_PATHS, docsUrl } from "@/client/lib/docs";
import { routeMatchPath } from "@/client/lib/routePath";

// NOTE: fazer-ai/projects#703 (the template's #693). The Admin was one page about 9,000 px tall at
// a 900 px window, every section stacked and "Agents and keys" alone about 4,000 px. Each section
// is a route of its own now, so a section is a link that survives a refresh, can be shared and
// comes back with the browser's Back. The same section links as Settings (SectionNav): a side
// column when the panel is wide enough, and below that the row of columns (icon over label) that
// Settings uses on a phone, never a select.

// t('admin.title', 'Admin Panel')
// t('admin.sections', 'Admin sections')
// t('admin.tabs.users', 'Users')
// t('admin.tabs.organizations', 'Organizations')
// t('admin.tabs.agents', 'Agents and keys')
// t('admin.short.agents', 'Agents')
// t('admin.tabs.mcpClients', 'MCP clients')
// t('admin.tabs.limits', 'Limits')
// t('admin.tabs.deletions', 'Scheduled deletions')
// t('admin.short.deletions', 'Deletions')
// t('admin.tabs.community', 'Community Pro')
// t('admin.short.community', 'Community')
// t('admin.tabs.bugReports', 'Reported problems')
// t('admin.short.bugReports', 'Problems')
// t('admin.tabs.destinations', 'Report destinations')
// t('admin.short.destinations', 'Destinations')
interface Section {
  to: string;
  labelKey: string;
  defaultLabel: string;
  // NOTE: only where the whole label does not fit the phone's row at 390 px, in en or pt-BR; the
  // short label is a word of the whole one, which names the link.
  short?: { key: string; label: string };
  icon: typeof Users;
  // NOTE: fazer-ai/projects#985. A section of the organization the page is in, not of the instance:
  // only its owners and admins read it, so an operator who is a member there does not get the link.
  organizationAdmin?: boolean;
  // NOTE: fazer-ai/projects#654. A section of the bug reports, listed only with BUG_REPORTS_ENABLED;
  // `count` carries the reports still in New, part of the sidebar's Admin number.
  bugReports?: boolean;
  count?: boolean;
  // NOTE: fazer-ai/projects#1032. The Users section counts the accounts waiting for verification.
  pendingCount?: boolean;
}

const SECTIONS: Section[] = [
  {
    to: "/admin",
    labelKey: "admin.tabs.users",
    defaultLabel: "Users",
    icon: Users,
    pendingCount: true,
  },
  {
    to: "/admin/organizations",
    labelKey: "admin.tabs.organizations",
    defaultLabel: "Organizations",
    icon: Building2,
  },
  {
    to: "/admin/agents",
    labelKey: "admin.tabs.agents",
    defaultLabel: "Agents and keys",
    short: { key: "admin.short.agents", label: "Agents" },
    icon: Bot,
    organizationAdmin: true,
  },
  {
    to: "/admin/bug-reports",
    labelKey: "admin.tabs.bugReports",
    defaultLabel: "Reported problems",
    short: { key: "admin.short.bugReports", label: "Problems" },
    icon: Bug,
    bugReports: true,
    count: true,
  },
  {
    to: "/admin/bug-reports/destinations",
    labelKey: "admin.tabs.destinations",
    defaultLabel: "Report destinations",
    short: { key: "admin.short.destinations", label: "Destinations" },
    icon: Send,
    bugReports: true,
  },
  {
    to: "/admin/mcp-clients",
    labelKey: "admin.tabs.mcpClients",
    defaultLabel: "MCP clients",
    icon: Plug,
  },
  {
    to: "/admin/limits",
    labelKey: "admin.tabs.limits",
    defaultLabel: "Limits",
    icon: Gauge,
  },
  {
    to: "/admin/deletions",
    labelKey: "admin.tabs.deletions",
    defaultLabel: "Scheduled deletions",
    short: { key: "admin.short.deletions", label: "Deletions" },
    icon: Trash2,
  },
];

export function AdminLayout() {
  const { t, i18n } = useTranslation();
  const path = routeMatchPath(useLocation().pathname);
  const role = useOrganizationRole();
  const bugReportsEnabled = useBugReportsEnabled();
  const summary = useAdminBugReportSummary(bugReportsEnabled);
  const pendingUsers = useAdminPendingUsers(true) ?? 0;
  // NOTE: the role in the organization is read again on entering the Admin and each of its sections,
  // so one changed while the tab was open (an operator made admin there, then Back to Agents and
  // keys) shows the link and the section (Codex r7 and r16 on #996).
  const refreshSession = useAuthRefresh();
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again on each section entered
  useEffect(() => {
    void refreshSession();
  }, [refreshSession, path]);
  // NOTE: hidden only for a role read as member; with no role known (outside the provider, or a
  // sign-in whose read is on its way or failed) the link stays, and the section says why it has
  // nothing to show if the server refuses (Codex r2 on #996).
  const sections = SECTIONS.filter(
    (section) =>
      (!section.organizationAdmin || role !== "member") &&
      (!section.bugReports || bugReportsEnabled),
  );
  const newReports = summary?.new ?? 0;
  // NOTE: fazer-ai/projects#1032. With accounts waiting for verification, the users section links to
  // its pending tab, the one its count is about.
  const linkOf = (section: Section) =>
    section.pendingCount && pendingUsers > 0
      ? "/admin?status=pending"
      : section.to;
  const currentSection = sections.find((section) => section.to === path);
  const current = currentSection ? linkOf(currentSection) : undefined;

  return (
    <PageContainer className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-bold text-text-primary">
          {t("admin.title", "Admin Panel")}
        </h1>
        {/* NOTE: fazer-ai/docs#49. Installing, updating and backing up the instance are in the
            self-hosted guide, in the interface's language. */}
        <p className="text-sm text-text-secondary">
          {t(
            "admin.selfHostedGuideIntro",
            "Free or Pro on your own server: install, update and back up with the",
          )}{" "}
          <a
            href={docsUrl(DOCS_PATHS.selfHosted, i18n.language)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
          >
            {t("admin.selfHostedGuide", "self-hosted guide")}
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </p>
      </div>
      {/* NOTE: the side column needs the panel's own width, not the viewport's: beside the app's
          sidebar, the column (52 steps of `--spacing`), its gap (8) and the users table's card (180
          and 10 of padding) take about 250 steps. A container query cannot read `--spacing`, so the
          container's font-size is four steps of it and the breakpoint is 64em: 1024 px in the
          compact density, 1229 px in the comfortable one, where the same table is 20% wider and at
          1440 px used to scroll 98 px inside its card. The content goes back to 1rem. Below the
          breakpoint, the row of links above the content. */}
      <div className="text-[length:--spacing(4)] @container/admin">
        <div className="flex flex-col gap-6 text-[length:1rem] @min-[64em]/admin:flex-row @min-[64em]/admin:gap-8">
          <SectionNav
            label={t("admin.sections", "Admin sections")}
            layout="admin"
            current={current}
            items={sections.map((section) => ({
              to: linkOf(section),
              // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above SECTIONS
              label: t(section.labelKey, section.defaultLabel),
              shortLabel: section.short
                ? // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above SECTIONS
                  t(section.short.key, section.short.label)
                : undefined,
              icon: section.icon,
              count: section.count
                ? newReports
                : section.pendingCount
                  ? pendingUsers
                  : undefined,
              countLabel: section.count
                ? t("admin.bugReportsCount", "{{count}} new reports", {
                    count: newReports,
                  })
                : section.pendingCount
                  ? t(
                      "admin.pendingUsersCount",
                      "{{count}} accounts waiting for verification",
                      { count: pendingUsers },
                    )
                  : undefined,
            }))}
          />
          {/* NOTE: no `overflow-wrap: anywhere` here for every section: inherited, it broke an email
              mid-word where a space was near (verifier on #986). Each text that may hold a word
              longer than its box (a 200-letter client name, a ticket URL in a reason, a hub's host)
              breaks on its own element; the attribute marks the box the layout test reads. */}
          <div
            data-section-content
            className="flex min-w-0 flex-1 flex-col gap-6"
          >
            <Outlet />
          </div>
        </div>
      </div>
    </PageContainer>
  );
}
