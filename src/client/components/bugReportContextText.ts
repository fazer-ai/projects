import type { TFunction } from "i18next";
import {
  type BugReportContextPayload,
  type FixedContextKey,
  formatViewport,
} from "@/client/lib/bugReportContext";
import { UNKNOWN_ROUTE } from "@/client/lib/routePattern";

// NOTE: the label and the text of each fixed context item (#541), shared by the panel (what will be
// sent) and the stored report (what was sent), so the two read the same. A value the report does not
// carry (one sent before the item existed, or by an MCP client that left it out) is null.

export function fixedContextLabel(t: TFunction, key: FixedContextKey): string {
  return {
    appVersion: t("bugReports.context.appVersion", "App version"),
    route: t("bugReports.context.route", "Page"),
    locale: t("bugReports.context.locale", "Language"),
    theme: t("bugReports.context.theme", "Theme"),
    density: t("bugReports.context.density", "Density"),
    viewport: t("bugReports.context.viewport", "Window"),
    displayMode: t("bugReports.context.displayMode", "Opened as"),
  }[key];
}

export function fixedContextValue(
  t: TFunction,
  key: FixedContextKey,
  context: Pick<BugReportContextPayload, FixedContextKey>,
): string | null {
  switch (key) {
    case "appVersion":
      return context.appVersion ?? null;
    case "route":
      if (context.route === undefined) return null;
      return context.route === UNKNOWN_ROUTE
        ? t("bugReports.context.unknownRoute", "(unknown)")
        : context.route;
    case "locale":
      return context.locale ?? null;
    case "theme": {
      if (!context.theme) return null;
      const choice = {
        auto: t("bugReports.context.themeAuto", "Automatic"),
        light: t("bugReports.context.themeLight", "Light"),
        dark: t("bugReports.context.themeDark", "Dark"),
      }[context.theme.choice];
      const resolved = {
        light: t("bugReports.context.themeResolvedLight", "light"),
        dark: t("bugReports.context.themeResolvedDark", "dark"),
      }[context.theme.resolved];
      return context.theme.choice === "auto"
        ? `${choice} → ${resolved}`
        : choice;
    }
    case "density":
      if (!context.density) return null;
      return context.density === "comfortable"
        ? t("bugReports.context.densityComfortable", "Comfortable")
        : t("bugReports.context.densityCompact", "Compact");
    case "viewport":
      return context.viewport ? formatViewport(context.viewport) : null;
    case "displayMode":
      if (!context.displayMode) return null;
      return context.displayMode === "standalone"
        ? t("bugReports.context.displayStandalone", "Installed app")
        : t("bugReports.context.displayBrowser", "Browser tab");
  }
}

// NOTE: one failed request as the panel and the stored report show it (#550): "GET /api/x/:id · 500 ·
// <request id>", or how it failed when there was no status.
export function requestText(
  t: TFunction,
  request: {
    method: string;
    route: string;
    status?: number | null;
    failure?: "no_response" | "timeout";
    id?: string;
  },
): string {
  const route =
    request.route === UNKNOWN_ROUTE
      ? t("bugReports.context.unknownRoute", "(unknown)")
      : request.route;
  const outcome =
    request.status !== undefined && request.status !== null
      ? String(request.status)
      : request.failure === "timeout"
        ? t("bugReports.context.requestTimeout", "timed out")
        : t("bugReports.context.requestNoResponse", "no response");
  return [`${request.method} ${route}`, outcome, request.id]
    .filter(Boolean)
    .join(" · ");
}
