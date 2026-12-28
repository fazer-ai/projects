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
import { useContext, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, Outlet, useLocation } from "react-router";
import { PageContainer } from "@/client/components";
import {
  activeSection,
  SectionDetailHeading,
  type SectionGroup,
  SectionsLayout,
  sectionPath,
} from "@/client/components/SectionNav";
import {
  useAuthRefresh,
  useBugReportsEnabled,
  useOrganizationRole,
} from "@/client/contexts/AuthContext";
import { useAdminBugReportSummary } from "@/client/lib/adminBugReportSummary";
import { useAdminPendingUsers } from "@/client/lib/adminPendingUsers";
import { DOCS_PATHS, docsUrl } from "@/client/lib/docs";
import { DrawnBehindPanelContext } from "@/client/lib/unsavedGuard";

// NOTE: fazer-ai/projects#703 (the template's #693). The Admin was one page about 9,000 px tall at
// a 900 px window, every section stacked and "Agents and keys" alone about 4,000 px. Each section
// is a route of its own now, so a section is a link that survives a refresh, can be shared and
// comes back with the browser's Back. The same navigation as Settings (SectionsLayout,
// fazer-ai/projects#1112, docs/settings-navigation.md).

// t('admin.title', 'Admin Panel')
// t('admin.sections', 'Admin sections')
// t('admin.tabs.users', 'Users')
// t('admin.tabs.organizations', 'Organizations')
// t('admin.tabs.agents', 'Agents and keys')
// t('admin.tabs.mcpClients', 'MCP clients')
// t('admin.tabs.limits', 'Limits')
// t('admin.tabs.deletions', 'Scheduled deletions')
// t('admin.tabs.community', 'Community Pro')
// t('admin.tabs.bugReports', 'Reported problems')
// t('admin.tabs.destinations', 'Report destinations')
// t('admin.groups.accounts', 'Accounts')
// t('admin.groups.bugReports', 'Reported problems')
// t('admin.groups.instance', 'Instance')
// NOTE: fazer-ai/projects#1112, in the order of the column and the list
// (docs/settings-navigation.md).
export const ADMIN_GROUPS = [
  {
    id: "accounts",
    labelKey: "admin.groups.accounts",
    defaultLabel: "Accounts",
  },
  {
    id: "bugReports",
    labelKey: "admin.groups.bugReports",
    defaultLabel: "Reported problems",
  },
  {
    id: "instance",
    labelKey: "admin.groups.instance",
    defaultLabel: "Instance",
  },
] as const;

interface Section {
  to: string;
  labelKey: string;
  defaultLabel: string;
  icon: typeof Users;
  group: (typeof ADMIN_GROUPS)[number]["id"];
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

export const ADMIN_SECTIONS: Section[] = [
  {
    to: "/admin/users",
    labelKey: "admin.tabs.users",
    defaultLabel: "Users",
    icon: Users,
    group: "accounts",
    pendingCount: true,
  },
  {
    to: "/admin/organizations",
    labelKey: "admin.tabs.organizations",
    defaultLabel: "Organizations",
    icon: Building2,
    group: "accounts",
  },
  {
    to: "/admin/agents",
    labelKey: "admin.tabs.agents",
    defaultLabel: "Agents and keys",
    icon: Bot,
    group: "accounts",
    organizationAdmin: true,
  },
  {
    to: "/admin/bug-reports",
    labelKey: "admin.tabs.bugReports",
    defaultLabel: "Reported problems",
    icon: Bug,
    group: "bugReports",
    bugReports: true,
    count: true,
  },
  {
    to: "/admin/bug-reports/destinations",
    labelKey: "admin.tabs.destinations",
    defaultLabel: "Report destinations",
    icon: Send,
    group: "bugReports",
    bugReports: true,
  },
  {
    to: "/admin/mcp-clients",
    labelKey: "admin.tabs.mcpClients",
    defaultLabel: "MCP clients",
    icon: Plug,
    group: "instance",
  },
  {
    to: "/admin/limits",
    labelKey: "admin.tabs.limits",
    defaultLabel: "Limits",
    icon: Gauge,
    group: "instance",
  },
  {
    to: "/admin/deletions",
    labelKey: "admin.tabs.deletions",
    defaultLabel: "Scheduled deletions",
    icon: Trash2,
    group: "instance",
  },
];

// NOTE: fazer-ai/projects#777. `inOrganization` is false on the Admin opened with no organization
// (`OperatorAdmin`), which lists no section of an organization.
export function AdminLayout({
  inOrganization = true,
}: {
  inOrganization?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { pathname, search } = useLocation();
  const path = sectionPath(pathname);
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
  const sections = ADMIN_SECTIONS.filter(
    (section) =>
      (!section.organizationAdmin || (inOrganization && role !== "member")) &&
      (!section.bugReports || bugReportsEnabled),
  );
  const newReports = summary?.new ?? 0;
  const groups: SectionGroup[] = ADMIN_GROUPS.map((group) => ({
    id: group.id,
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above ADMIN_GROUPS
    label: t(group.labelKey, group.defaultLabel),
    items: sections
      .filter((section) => section.group === group.id)
      .map((section) => ({
        to: section.to,
        // NOTE: fazer-ai/projects#1032. With accounts waiting for verification, the users section
        // links to its pending tab, the one its count is about.
        href:
          section.pendingCount && pendingUsers > 0
            ? `${section.to}?status=pending`
            : undefined,
        // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above ADMIN_GROUPS
        label: t(section.labelKey, section.defaultLabel),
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
      })),
  })).filter((group) => group.items.length > 0);
  const atRoot = sectionPath(pathname) === "/admin";
  const behindPanel = useContext(DrawnBehindPanelContext) !== undefined;
  // NOTE: a section this account's links leave out (a role, a switch) still opens from a bookmark or
  // the history, and it is still that section: its name is the title and the focus moves to it, so
  // the current one is found among every section, not only the ones listed.
  const active =
    activeSection(groups, pathname) ??
    activeSection(
      [
        {
          id: "all",
          label: "",
          items: ADMIN_SECTIONS.map((section) => ({
            to: section.to,
            // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above ADMIN_GROUPS
            label: t(section.labelKey, section.defaultLabel),
            icon: section.icon,
          })),
        },
      ],
      pathname,
    );
  const title = t("admin.title", "Admin Panel");

  // NOTE: fazer-ai/projects#1112. /admin was the users before the root became the list of sections:
  // an address of theirs with a query (the pending tab, `/admin?status=pending`) still opens them,
  // on any width.
  // A root drawn behind a task panel (a task opened from that old address) is left as it is: the
  // redirect would replace the task's entry and close the panel.
  if (atRoot && search && !behindPanel) {
    return <Navigate to={`/admin/users${search}`} replace />;
  }

  return (
    <PageContainer size="wide">
      <SectionsLayout
        navLabel={t("admin.sections", "Admin sections")}
        groups={groups}
        atRoot={atRoot}
        active={active}
        fullContent
        // NOTE: no `overflow-wrap: anywhere` here for every section: inherited, it broke an email
        // mid-word where a space was near (verifier on #986). Each text that may hold a word longer
        // than its box (a 200-letter client name, a ticket URL in a reason, a hub's host) breaks on
        // its own element; the attribute marks the box the layout test reads.
        contentAttrs={{ "data-section-content": "" }}
        header={({ detail }) =>
          detail ? (
            <header>
              <SectionDetailHeading
                backTo="/admin"
                backLabel={title}
                title={active?.label ?? title}
              />
            </header>
          ) : (
            <header className="flex flex-col gap-1">
              <h1
                tabIndex={-1}
                data-sections-title=""
                className="text-2xl font-bold text-text-primary focus:outline-none"
              >
                {title}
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
            </header>
          )
        }
      >
        <Outlet />
      </SectionsLayout>
    </PageContainer>
  );
}
