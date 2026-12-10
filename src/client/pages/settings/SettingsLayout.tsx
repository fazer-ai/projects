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
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Outlet, useLocation } from "react-router";
import { PageContainer } from "@/client/components";
import { SectionNav } from "@/client/components/SectionNav";
import { useBugReportsEnabled } from "@/client/contexts/AuthContext";
import { useMyBugReportUpdates } from "@/client/lib/myBugReportUpdates";

// t('settings.title', 'Settings')
// t('settings.subtitle', 'Manage your account and preferences')
// t('settings.sections', 'Settings sections')
// t('settings.profile', 'Profile')
// t('settings.security', 'Security')
// t('settings.preferences', 'Preferences')
// t('settings.agents', 'Agents')
// t('settings.organization', 'Organization')
// t('settings.usageTab', 'Usage')
// t('settings.exportImport', 'Export and import')
// t('settings.notifications', 'Notifications')
// t('settings.about', 'About')
// t('settings.bugReports', 'Reports')
const TABS: {
  to: string;
  labelKey: string;
  icon: typeof Bell;
  bugReports?: boolean;
}[] = [
  { to: "/settings/profile", labelKey: "settings.profile", icon: UserRound },
  {
    to: "/settings/security",
    labelKey: "settings.security",
    icon: ShieldCheck,
  },
  { to: "/settings/agents", labelKey: "settings.agents", icon: Bot },
  {
    to: "/settings/organization",
    labelKey: "settings.organization",
    icon: Building2,
  },
  // NOTE: fazer-ai/projects#697. The organization's usage against its limits, for every member.
  { to: "/settings/usage", labelKey: "settings.usageTab", icon: Gauge },
  // NOTE: fazer-ai/projects#677. Every member's: the organization's export for an owner or admin, and
  // each person's own Pessoal.
  {
    to: "/settings/export-import",
    labelKey: "settings.exportImport",
    icon: DatabaseBackup,
  },
  {
    to: "/settings/preferences",
    labelKey: "settings.preferences",
    icon: SlidersHorizontal,
  },
  {
    to: "/settings/notifications",
    labelKey: "settings.notifications",
    icon: Bell,
  },
  // NOTE: fazer-ai/projects#654. The person's reports to the instance operator, filed in this
  // organization; with BUG_REPORTS_ENABLED off the tab is not listed.
  {
    to: "/settings/bug-reports",
    labelKey: "settings.bugReports",
    icon: Bug,
    bugReports: true,
  },
  { to: "/settings/about", labelKey: "settings.about", icon: Info },
];

export function SettingsLayout() {
  const { t } = useTranslation();
  const bugReportsEnabled = useBugReportsEnabled();
  const reportUpdates = useMyBugReportUpdates(bugReportsEnabled);
  const tabs = TABS.filter((tab) => !tab.bugReports || bugReportsEnabled);
  // NOTE: a tab is current on its own path and below it, in any letter case, as the NavLink it
  // replaced matched.
  const path = useLocation().pathname.toLowerCase();
  const current = tabs.find(
    (tab) => path === tab.to || path.startsWith(`${tab.to}/`),
  )?.to;

  return (
    <PageContainer size="wide" className="flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-semibold text-text-primary">
          {t("settings.title", "Settings")}
        </h1>
        <p className="mt-1 text-sm text-text-muted">
          {t("settings.subtitle", "Manage your account and preferences")}
        </p>
      </header>

      {/* NOTE: the nav moves beside the content by the width the settings actually get, not by the
          viewport: an expanded sidebar at a 768px window leaves the content panel too narrow for a
          side column, and a section's footer buttons would then overflow it. */}
      <div className="@container/settings">
        <div className="flex flex-col gap-6 @3xl/settings:flex-row @3xl/settings:gap-10">
          {/* NOTE: the same section links as the Admin (SectionNav, fazer-ai/projects#703): on a phone
              every section stays visible, icon over label, in rows with no gap between the links. */}
          <SectionNav
            label={t("settings.sections", "Settings sections")}
            layout="settings"
            current={current}
            items={tabs.map((tab) => ({
              to: tab.to,
              // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above TABS
              label: t(tab.labelKey),
              icon: tab.icon,
              dot: !!tab.bugReports && reportUpdates,
            }))}
          />

          <div className="flex max-w-3xl min-w-0 flex-1 flex-col gap-8">
            <Outlet />
          </div>
        </div>
      </div>
    </PageContainer>
  );
}
