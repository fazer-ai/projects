import {
  Bell,
  Bot,
  Bug,
  Building2,
  DatabaseBackup,
  Gauge,
  Info,
  ShieldCheck,
  SlidersHorizontal,
  UserRound,
  Webhook,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Outlet, useLocation } from "react-router";
import { PageContainer } from "@/client/components";
import {
  activeSection,
  SectionDetailHeading,
  type SectionGroup,
  SectionsLayout,
  sectionPath,
} from "@/client/components/SectionNav";
import { useBugReportsEnabled } from "@/client/contexts/AuthContext";
import { useMyBugReportUpdates } from "@/client/lib/myBugReportUpdates";

// t('settings.title', 'Settings')
// t('settings.subtitle', 'Manage your account and preferences')
// t('settings.sections', 'Settings sections')
// t('settings.profile', 'Profile')
// t('settings.security', 'Security')
// t('settings.preferences', 'Preferences')
// t('settings.agents', 'Agents')
// t('settings.webhooks', 'Webhooks')
// t('settings.organization', 'Organization')
// t('settings.usageTab', 'Usage')
// t('settings.exportImport', 'Export and import')
// t('settings.notifications', 'Notifications')
// t('settings.about', 'About')
// t('settings.bugReports', 'Reports')
// t('settings.groups.account', 'Account')
// t('settings.groups.preferences', 'Preferences')
// t('settings.groups.organization', 'Organization')
// t('settings.groups.tools', 'Tools')
// NOTE: fazer-ai/projects#1112, in the order of the column and the list
// (docs/settings-navigation.md).
export const SETTINGS_GROUPS = [
  {
    id: "account",
    labelKey: "settings.groups.account",
    defaultLabel: "Account",
  },
  {
    id: "preferences",
    labelKey: "settings.groups.preferences",
    defaultLabel: "Preferences",
  },
  {
    id: "organization",
    labelKey: "settings.groups.organization",
    defaultLabel: "Organization",
  },
  { id: "tools", labelKey: "settings.groups.tools", defaultLabel: "Tools" },
] as const;

type SettingsSection = {
  to: string;
  labelKey: string;
  defaultLabel: string;
  icon: typeof Bell;
  group: (typeof SETTINGS_GROUPS)[number]["id"];
  bugReports?: boolean;
};

export const SETTINGS_SECTIONS: SettingsSection[] = [
  {
    to: "/settings/profile",
    labelKey: "settings.profile",
    defaultLabel: "Profile",
    icon: UserRound,
    group: "account",
  },
  {
    to: "/settings/security",
    labelKey: "settings.security",
    defaultLabel: "Security",
    icon: ShieldCheck,
    group: "account",
  },
  {
    to: "/settings/preferences",
    labelKey: "settings.preferences",
    defaultLabel: "Preferences",
    icon: SlidersHorizontal,
    group: "preferences",
  },
  {
    to: "/settings/notifications",
    labelKey: "settings.notifications",
    defaultLabel: "Notifications",
    icon: Bell,
    group: "preferences",
  },
  {
    to: "/settings/organization",
    labelKey: "settings.organization",
    defaultLabel: "Organization",
    icon: Building2,
    group: "organization",
  },
  // NOTE: fazer-ai/projects#697. The organization's usage against its limits, for every member.
  {
    to: "/settings/usage",
    labelKey: "settings.usageTab",
    defaultLabel: "Usage",
    icon: Gauge,
    group: "organization",
  },
  // NOTE: fazer-ai/projects#677. Every member's: the organization's export for an owner or admin, and
  // each person's own Pessoal.
  {
    to: "/settings/export-import",
    labelKey: "settings.exportImport",
    defaultLabel: "Export and import",
    icon: DatabaseBackup,
    group: "organization",
  },
  {
    to: "/settings/agents",
    labelKey: "settings.agents",
    defaultLabel: "Agents",
    icon: Bot,
    group: "tools",
  },
  // NOTE: fazer-ai/projects#684. The person's own, in this organization.
  {
    to: "/settings/webhooks",
    labelKey: "settings.webhooks",
    defaultLabel: "Webhooks",
    icon: Webhook,
    group: "tools",
  },
  // NOTE: fazer-ai/projects#654. The person's reports to the instance operator, filed in this
  // organization; with BUG_REPORTS_ENABLED off the section is not listed.
  {
    to: "/settings/bug-reports",
    labelKey: "settings.bugReports",
    defaultLabel: "Reports",
    icon: Bug,
    group: "tools",
    bugReports: true,
  },
  {
    to: "/settings/about",
    labelKey: "settings.about",
    defaultLabel: "About",
    icon: Info,
    group: "tools",
  },
];

export function SettingsLayout() {
  const { t } = useTranslation();
  const { pathname } = useLocation();
  const bugReportsEnabled = useBugReportsEnabled();
  const reportUpdates = useMyBugReportUpdates(bugReportsEnabled);
  const sections = SETTINGS_SECTIONS.filter(
    (section) => !section.bugReports || bugReportsEnabled,
  );
  const groups: SectionGroup[] = SETTINGS_GROUPS.map((group) => ({
    id: group.id,
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above SETTINGS_GROUPS
    label: t(group.labelKey, group.defaultLabel),
    items: sections
      .filter((section) => section.group === group.id)
      .map((section) => ({
        to: section.to,
        // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above SETTINGS_GROUPS
        label: t(section.labelKey, section.defaultLabel),
        icon: section.icon,
        dot: !!section.bugReports && reportUpdates,
      })),
  })).filter((group) => group.items.length > 0);
  const atRoot = sectionPath(pathname) === "/settings";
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
          items: SETTINGS_SECTIONS.map((section) => ({
            to: section.to,
            // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above SETTINGS_GROUPS
            label: t(section.labelKey, section.defaultLabel),
            icon: section.icon,
          })),
        },
      ],
      pathname,
    );
  const title = t("settings.title", "Settings");

  return (
    <PageContainer size="wide">
      <SectionsLayout
        navLabel={t("settings.sections", "Settings sections")}
        groups={groups}
        atRoot={atRoot}
        active={active}
        header={({ detail }) =>
          detail ? (
            <header>
              <SectionDetailHeading
                backTo="/settings"
                backLabel={title}
                title={active?.label ?? title}
              />
            </header>
          ) : (
            <header>
              <h1
                tabIndex={-1}
                data-sections-title=""
                className="text-2xl font-semibold text-text-primary focus:outline-none"
              >
                {title}
              </h1>
              <p className="mt-1 text-sm text-text-muted">
                {t("settings.subtitle", "Manage your account and preferences")}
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
