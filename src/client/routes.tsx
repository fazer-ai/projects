import type { ReactNode } from "react";
import { createRoutesFromChildren, Navigate, Route } from "react-router";
import { ProtectedRoute } from "@/client/components";
import { AdminAgentsOversight } from "@/client/components/admin/AdminAgentsOversight";
import { AdminDeletions } from "@/client/components/admin/AdminDeletions";
import { AdminLimits } from "@/client/components/admin/AdminLimits";
import { AdminMcpClients } from "@/client/components/admin/AdminMcpClients";
import { AdminOrganizations } from "@/client/components/admin/AdminOrganizations";
import { RedirectTo } from "@/client/components/myTasks/RedirectTo";
import { LegacyRedirect } from "@/client/components/OrganizationGate";
import { MY_TASKS_PATHS, MY_TASKS_REDIRECTS } from "@/client/lib/myTasks";
import { PERSON_ROUTE_PATHS, PERSON_SCOPES } from "@/client/lib/personPage";
import { REVIEW_SIDES, REVIEWS_PATHS } from "@/client/lib/reviews";
import { routePatternIn } from "@/client/lib/routePattern";
import { TASK_ROUTE } from "@/client/lib/taskLinks";
import { AdminBugReportDestinationsPage } from "@/client/pages/admin/AdminBugReportDestinationsPage";
import { AdminBugReportsPage } from "@/client/pages/admin/AdminBugReportsPage";
import { AdminLayout } from "@/client/pages/admin/AdminLayout";
import { AdminUsersPage } from "@/client/pages/admin/AdminUsersPage";
import { OperatorAdmin } from "@/client/pages/admin/OperatorAdmin";
import { ForgotPasswordPage } from "@/client/pages/ForgotPasswordPage";
import { InboxPage } from "@/client/pages/InboxPage";
import { InvitePage } from "@/client/pages/InvitePage";
import { LoginPage } from "@/client/pages/LoginPage";
import { MyTasksPage } from "@/client/pages/MyTasksPage";
import { OAuthConsentPage } from "@/client/pages/OAuthConsentPage";
import { PersonPage } from "@/client/pages/PersonPage";
import { ProjectPage } from "@/client/pages/ProjectPage";
import { ReviewsPage } from "@/client/pages/ReviewsPage";
import { SavedViewPage } from "@/client/pages/SavedViewPage";
import { SetupPage } from "@/client/pages/SetupPage";
import { SignupPage } from "@/client/pages/SignupPage";
import { SettingsAboutPage } from "@/client/pages/settings/SettingsAboutPage";
import { SettingsAgentsPage } from "@/client/pages/settings/SettingsAgentsPage";
import { SettingsBugReportsPage } from "@/client/pages/settings/SettingsBugReportsPage";
import { SettingsExportPage } from "@/client/pages/settings/SettingsExportPage";
import { SettingsLayout } from "@/client/pages/settings/SettingsLayout";
import { SettingsNotificationsPage } from "@/client/pages/settings/SettingsNotificationsPage";
import { SettingsOrganizationPage } from "@/client/pages/settings/SettingsOrganizationPage";
import { SettingsPreferencesPage } from "@/client/pages/settings/SettingsPreferencesPage";
import { SettingsProfilePage } from "@/client/pages/settings/SettingsProfilePage";
import { SettingsSecurityPage } from "@/client/pages/settings/SettingsSecurityPage";
import { SettingsUsagePage } from "@/client/pages/settings/SettingsUsagePage";
import { SettingsWebhookPage } from "@/client/pages/settings/SettingsWebhookPage";
import { SettingsWebhooksPage } from "@/client/pages/settings/SettingsWebhooksPage";
import { TRASH_PATH, TrashPage } from "@/client/pages/TrashPage";

// NOTE: fazer-ai/projects#777. The Admin's sections, registered under `/admin` both inside an
// organization (`appRoutes`) and outside any (`rootRoutes`). Agents and keys is the organization's, not
// the instance's, so each names what its address draws.
const adminSections = (agents: ReactNode) => (
  <>
    {/* NOTE: fazer-ai/projects#1112. The root is the panel itself: SectionsLayout opens the first
        section (the users) where the panel is wide and lists the sections where it is narrow
        (docs/settings-navigation.md). */}
    <Route index element={null} />
    <Route path="users" element={<AdminUsersPage />} />
    <Route path="organizations" element={<AdminOrganizations />} />
    <Route path="agents" element={agents} />
    {/* NOTE: fazer-ai/projects#654. The reports to the operator and where they go; with
        BUG_REPORTS_ENABLED off the sections are not listed and each sends to the Admin's first. */}
    <Route path="bug-reports" element={<AdminBugReportsPage />} />
    <Route
      path="bug-reports/destinations"
      element={<AdminBugReportDestinationsPage />}
    />
    <Route path="mcp-clients" element={<AdminMcpClients />} />
    <Route path="limits" element={<AdminLimits />} />
    <Route path="deletions" element={<AdminDeletions />} />
  </>
);

// NOTE: the app's routes as one element, so a test can read the tree the app really registers
// (`createRoutesFromChildren`): the layout check fails on a route it neither sweeps nor exempts
// (fazer-ai/projects#198). `ViewRoutes` renders exactly this, and the fence keeps routes out of every other file.
export const appRoutes = (
  <>
    {/* NOTE: the home page and every older address of these lists open the
        scope they became, query string included. */}
    {MY_TASKS_REDIRECTS.map(({ from, to }) => (
      <Route key={from} path={from} element={<RedirectTo pathname={to} />} />
    ))}
    <Route
      path={MY_TASKS_PATHS.all}
      element={
        <ProtectedRoute>
          <MyTasksPage scope="all" />
        </ProtectedRoute>
      }
    />
    <Route
      path={MY_TASKS_PATHS.today}
      element={
        <ProtectedRoute>
          <MyTasksPage scope="today" />
        </ProtectedRoute>
      }
    />
    <Route
      path={MY_TASKS_PATHS.upcoming}
      element={
        <ProtectedRoute>
          <MyTasksPage scope="upcoming" />
        </ProtectedRoute>
      }
    />
    {/* NOTE: the two lists of review requests (fazer-ai/projects#259), a page each. */}
    {REVIEW_SIDES.map((side) => (
      <Route
        key={side}
        path={REVIEWS_PATHS[side]}
        element={
          <ProtectedRoute>
            <ReviewsPage side={side} />
          </ProtectedRoute>
        }
      />
    ))}
    {/* NOTE: the notifications (fazer-ai/projects#88); this address used to open
        My tasks, which is now at its own. */}
    <Route
      path="/inbox"
      element={
        <ProtectedRoute>
          <InboxPage />
        </ProtectedRoute>
      }
    />
    {/* NOTE: the deleted tasks (fazer-ai/projects#387). */}
    <Route
      path={TRASH_PATH}
      element={
        <ProtectedRoute>
          <TrashPage />
        </ProtectedRoute>
      }
    />
    <Route
      path="/p/:id"
      element={
        <ProtectedRoute>
          <ProjectPage />
        </ProtectedRoute>
      }
    />
    {/* NOTE: a person's page (fazer-ai/projects#248), one address per scope
        like My tasks; anyone signed in opens anyone's. */}
    {PERSON_SCOPES.map((scope) => (
      <Route
        key={scope}
        path={PERSON_ROUTE_PATHS[scope]}
        element={
          <ProtectedRoute>
            <PersonPage scope={scope} />
          </ProtectedRoute>
        }
      />
    ))}
    <Route
      path="/views/:slug"
      element={
        <ProtectedRoute>
          <SavedViewPage />
        </ProtectedRoute>
      }
    />
    {/* NOTE: a task deep link with no view behind it; ViewRoutes
    lays the panel over this default view. */}
    <Route
      path={TASK_ROUTE}
      element={
        <ProtectedRoute>
          <MyTasksPage scope="today" />
        </ProtectedRoute>
      }
    />
    <Route path="/setup" element={<SetupPage />} />
    <Route path="/login" element={<LoginPage />} />
    {/* NOTE: outside ProtectedRoute on purpose: the screen sends an anonymous visitor to sign in and back itself, and renders without the app shell (fazer-ai/projects#190). */}
    <Route path="/oauth/consent" element={<OAuthConsentPage />} />
    {/* NOTE: fazer-ai/projects#632. Password signup by emailed code, and the reset by code. */}
    <Route path="/signup" element={<SignupPage />} />
    <Route path="/forgot-password" element={<ForgotPasswordPage />} />
    {/* NOTE: fazer-ai/projects#703. One route per section of the Admin. /admin/agents, an old bookmark
    of the oversight screen (#80), is its section again. */}
    <Route
      path="/admin"
      element={
        <ProtectedRoute requireAdmin>
          <AdminLayout />
        </ProtectedRoute>
      }
    >
      {adminSections(<AdminAgentsOversight />)}
    </Route>
    <Route
      path="/settings"
      element={
        <ProtectedRoute>
          <SettingsLayout />
        </ProtectedRoute>
      }
    >
      {/* NOTE: fazer-ai/projects#1112, as the Admin's root above. */}
      <Route index element={null} />
      <Route path="profile" element={<SettingsProfilePage />} />
      <Route path="security" element={<SettingsSecurityPage />} />
      <Route path="preferences" element={<SettingsPreferencesPage />} />
      <Route path="agents" element={<SettingsAgentsPage />} />
      {/* NOTE: fazer-ai/projects#684. */}
      <Route path="webhooks" element={<SettingsWebhooksPage />} />
      <Route path="webhooks/:webhookId" element={<SettingsWebhookPage />} />
      {/* NOTE: fazer-ai/projects#649. The organization the page is in and its members. */}
      <Route path="organization" element={<SettingsOrganizationPage />} />
      <Route path="usage" element={<SettingsUsagePage />} />
      {/* NOTE: fazer-ai/projects#677. The organization's export and each person's own. */}
      <Route path="export-import" element={<SettingsExportPage />} />
      {/* NOTE: a person's keys now belong to their agents
      (fazer-ai/projects#80); the old tab lands on Agents. */}
      <Route path="api-keys" element={<Navigate to="../agents" replace />} />
      <Route path="notifications" element={<SettingsNotificationsPage />} />
      {/* NOTE: the tab was renamed; keep old bookmarks working. */}
      <Route
        path="appearance"
        element={<Navigate to="../preferences" replace />}
      />
      {/* NOTE: fazer-ai/projects#654. The person's own reports to the operator. */}
      <Route path="bug-reports" element={<SettingsBugReportsPage />} />
      <Route path="about" element={<SettingsAboutPage />} />
    </Route>
    <Route path="*" element={<Navigate to="/" replace />} />
  </>
);

const appRouteObjects = createRoutesFromChildren(appRoutes);

// NOTE: fazer-ai/projects#654. The page a bug report names: the pattern of the route in this table
// that renders the path, never the path itself. The router runs under the organization's slug, so
// the path it hands over and the pattern carry none.
export function routePattern(pathname: string): string {
  return routePatternIn(appRouteObjects, pathname);
}

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 10). The routes of an address with no
// organization in it: the screens that come before one (sign-in, setup, sign-up, the reset, the OAuth
// consent the server sends a client to, an invite's page), and every other address, from before the slugs or the bare
// origin, moved into the organization it opens in. Inside an organization the same screens are
// registered again (`appRoutes`), so a redirect to `/login` from a page keeps its slug.
export const rootRoutes = (
  <>
    <Route path="/setup" element={<SetupPage />} />
    <Route path="/login" element={<LoginPage />} />
    <Route path="/oauth/consent" element={<OAuthConsentPage />} />
    <Route path="/signup" element={<SignupPage />} />
    <Route path="/forgot-password" element={<ForgotPasswordPage />} />
    {/* NOTE: fazer-ai/projects#650. An invite's link names an invite, not an organization: its page
        is a root one, open signed in or not. */}
    <Route path="/convite/:token" element={<InvitePage />} />
    {/* NOTE: fazer-ai/projects#777. The Admin of an operator who is in no organization; for anyone else
        `OperatorAdmin` is the redirect below, and no section under it renders. */}
    <Route path="/admin" element={<OperatorAdmin />}>
      {adminSections(<Navigate to="/admin" replace />)}
    </Route>
    <Route path="*" element={<LegacyRedirect />} />
  </>
);
