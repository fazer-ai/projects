import type { RouteObject } from "react-router";

// NOTE: fazer-ai/projects#198. Every route the app registers is either swept by the layout check
// (`layout-tests/layout.test.ts`) or exempted here with the reason. That file reads the
// app's real route tree (`appRoutes`, through react-router's `createRoutesFromChildren`) and fails
// naming any route this table leaves out, so a new page cannot ship unswept by omission.

export interface LayoutSeed {
  projectId: string;
  viewSlug: string;
  taskId: string;
  // NOTE: the authorize URL of a registered client; the server answers it with the consent screen.
  consentUrl: string;
}

export interface LayoutVisit {
  path: string;
  // NOTE: text that only shows once the page's data rendered, read in `main` or an open dialog,
  // only in the dialog (`scope: "dialog"`) where the page behind shows the same text, or anywhere
  // on a screen with no app shell (`scope: "body"`).
  ready: string;
  signedOut?: boolean;
  // NOTE: signed out on a server that booted with nobody in the database (first-run setup).
  firstRun?: boolean;
  scope?: "body" | "dialog";
}

export type LayoutRoute =
  | { visit: (seed: LayoutSeed) => LayoutVisit[] }
  | { exempt: string };

const at =
  (path: string, ready: string, signedOut = false) =>
  (): LayoutVisit[] => [{ path, ready, signedOut }];

export const LAYOUT_ROUTES: Record<string, LayoutRoute> = {
  "/": { exempt: "redirects to /minhas" },
  "/today": { exempt: "redirects to /minhas/hoje" },
  "/upcoming": { exempt: "redirects to /minhas/proximos" },
  "/proximas": { exempt: "redirects to /minhas/proximos" },
  "/minhas": { visit: at("/minhas", "Overdue A") },
  "/minhas/hoje": { visit: at("/minhas/hoje", "Today A") },
  "/minhas/proximos": { visit: at("/minhas/proximos", "Upcoming A") },
  "/inbox": { visit: at("/inbox", "Inbox") },
  "/lixeira": {
    visit: at(
      "/lixeira",
      "Deleted tasks stay here for 30 days, then they are removed for good.",
    ),
  },
  // NOTE: the seed has no review request, so the sweep sees each tab saying so; the lists with
  // rows in them (a long name, every width) are the layout file's own review test.
  "/revisoes": {
    visit: at("/revisoes", "Nothing is waiting on your review"),
  },
  "/revisoes/outros": {
    visit: at(
      "/revisoes/outros",
      "Nothing of yours is waiting on someone else",
    ),
  },
  "/p/:id": {
    visit: ({ projectId }) =>
      ["", "?layout=list&group=status", "?layout=kanban", "?layout=gantt"].map(
        (query) => ({ path: `/p/${projectId}${query}`, ready: "Today A" }),
      ),
  },
  // NOTE: the seed's person looks at their own page; the lists are the same boards either way.
  "/pessoas/:handle": { visit: at("/pessoas/ana", "Today A") },
  "/pessoas/:handle/proximos": {
    visit: at("/pessoas/ana/proximos", "Upcoming A"),
  },
  "/pessoas/:handle/todas": { visit: at("/pessoas/ana/todas", "Overdue A") },
  "/pessoas/:handle/concluidas": {
    visit: at("/pessoas/ana/concluidas", "Done A"),
  },
  "/views/:slug": {
    visit: ({ viewSlug }) => [{ path: `/views/${viewSlug}`, ready: "Today A" }],
  },
  "/t/:id": {
    // NOTE: read in the panel, by an action only a loaded task has: the deep link renders My tasks
    // behind it, which shows the task's title too, and the panel's header names the id even on
    // "Task not found", so either would pass a panel that failed (Codex r2 on #199).
    visit: ({ taskId }) => [
      { path: `/t/${taskId}`, ready: "Move to", scope: "dialog" },
    ],
  },
  "/setup": {
    visit: () => [
      { path: "/setup", ready: "Google sign-in (stub)", firstRun: true },
    ],
  },
  // NOTE: the sign-in button the sweep's Google stub renders, so a screen whose SDK failed to load
  // cannot pass with the button missing.
  "/login": { visit: at("/login", "Google sign-in (stub)", true) },
  "/oauth/consent": {
    visit: ({ consentUrl }) => [
      { path: consentUrl, ready: "Layout client", scope: "body" },
    ],
  },
  // NOTE: the sweep's server keeps SIGNUP_ENABLED off (tests/setup.ts), and the page sends a closed
  // signup to /login.
  "/signup": { exempt: "redirects to /login while signup is closed" },
  "/forgot-password": {
    visit: at("/forgot-password", "Forgot your password?", true),
  },
  // NOTE: fazer-ai/projects#703. One route per section of the Admin, each read once its data landed.
  // NOTE: fazer-ai/projects#1112. The root is the panel itself: the list of sections where the
  // screen is narrow, and the users opened beside the column where it is wide. "Users" reads in both.
  "/admin": { visit: at("/admin", "Users") },
  "/admin/users": { visit: at("/admin/users", "ana@example.com") },
  // NOTE: organization 1 is "Organização" (the organizations migration).
  "/admin/organizations": { visit: at("/admin/organizations", "Organização") },
  "/admin/agents": { visit: at("/admin/agents", "ana-agente") },
  // NOTE: the seed registers "Layout client".
  "/admin/mcp-clients": { visit: at("/admin/mcp-clients", "Layout client") },
  "/admin/limits": { visit: at("/admin/limits", "Agents per person") },
  "/admin/deletions": {
    visit: at("/admin/deletions", "No deletion scheduled"),
  },
  // NOTE: fazer-ai/projects#654. The sweep's server runs with BUG_REPORTS_ENABLED on, and the seed
  // files no report and adds no destination.
  "/admin/bug-reports": {
    visit: at("/admin/bug-reports", "No reports here"),
  },
  "/admin/bug-reports/destinations": {
    visit: at("/admin/bug-reports/destinations", "No destinations"),
  },
  // NOTE: fazer-ai/projects#1112, as the Admin's root: the list of sections or Profile beside the
  // column.
  "/settings": { visit: at("/settings", "Profile") },
  "/settings/profile": { visit: at("/settings/profile", "ana@example.com") },
  "/settings/security": { visit: at("/settings/security", "Security") },
  "/settings/preferences": {
    visit: at("/settings/preferences", "Preferences"),
  },
  "/settings/agents": { visit: at("/settings/agents", "ana-agente") },
  "/settings/organization": {
    visit: at("/settings/organization", "Members"),
  },
  "/settings/usage": {
    visit: at("/settings/usage", "Your API requests by day"),
  },
  "/settings/export-import": {
    visit: at("/settings/export-import", "Request export"),
  },
  "/settings/api-keys": { exempt: "redirects to /settings/agents" },
  "/settings/notifications": {
    visit: at("/settings/notifications", "Notifications"),
  },
  "/settings/appearance": { exempt: "redirects to /settings/preferences" },
  "/settings/bug-reports": {
    visit: at("/settings/bug-reports", "You have not reported anything"),
  },
  "/settings/about": { visit: at("/settings/about", "About") },
  "/*": { exempt: "an unknown address redirects to /, then to /minhas" },
};

// NOTE: the full path of every leaf of a route tree, the way react-router matches it: a child's
// relative path joins its parent's, an index route takes its parent's.
export function routeLeaves(routes: RouteObject[], base = "/"): string[] {
  return routes.flatMap((route) => {
    const path = route.index
      ? base
      : route.path?.startsWith("/")
        ? route.path
        : `${base.replace(/\/$/, "")}/${route.path ?? ""}`;
    return route.children?.length ? routeLeaves(route.children, path) : [path];
  });
}
