import { APP_VERSION } from "@/client/lib/env";
import { detectStandalone } from "@/client/lib/pwa";
import {
  type RecentError,
  type RecentRequest,
  recentErrors,
  recentRequests,
} from "@/client/lib/recentActivity";
import { UNKNOWN_ROUTE } from "@/client/lib/routePattern";
import { getStoredTheme } from "@/client/lib/themePreference";

// NOTE: the context the bug report panel shows under "Sent with the report" (#506, #541,
// docs/bug-reports.md). Two kinds of item. The FIXED ones always go and have no checkbox: they say
// how the app was set up (version, page, language, theme, density, window, display mode), none of
// them identifies the person, and a report without them is much harder to reproduce. The OPTIONAL
// ones are checked by default and can be unchecked: the browser, the time zone, and the recent
// errors and failed requests. What is sent is exactly what the panel lists, built by
// `contextPayload`. Never the page's content, a cookie or a token.

export type ThemeChoice = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type DisplayMode = "standalone" | "browser";
export type Density = "compact" | "comfortable";

export interface BugReportViewport {
  width: number;
  height: number;
  pixelRatio: number;
}

export interface BugReportContextPayload {
  route?: string;
  appVersion?: string;
  locale?: string;
  theme?: { choice: ThemeChoice; resolved: ResolvedTheme };
  density?: Density;
  viewport?: BugReportViewport;
  displayMode?: DisplayMode;
  browser?: string;
  timezone?: string;
  errors?: { message: string; stack: string[]; at: string; eventId?: string }[];
  requests?: {
    method: RecentRequest["method"];
    route: string;
    status?: number;
    failure?: RecentRequest["failure"];
    id?: string;
    at: string;
  }[];
}

// NOTE: `v` changes whenever the shape does, so a draft stored by an older bundle (bugReportDraftStore)
// is dropped and the snapshot is taken again, instead of a panel reading fields that are not there.
export const CONTEXT_SNAPSHOT_VERSION = 3;

export interface ContextSnapshot {
  v: typeof CONTEXT_SNAPSHOT_VERSION;
  route: string;
  appVersion: string;
  locale: string;
  theme: { choice: ThemeChoice; resolved: ResolvedTheme };
  density: Density;
  viewport: BugReportViewport;
  displayMode: DisplayMode;
  browser: string;
  timezone: string;
  errors: RecentError[];
  requests: RecentRequest[];
  // NOTE: the key of the item (`error:0`, `request:3`) whose suggestion opened the panel (#551),
  // marked in the list so the person sees which failure the report is about.
  motive?: string;
}

export const FIXED_CONTEXT_KEYS = [
  "appVersion",
  "route",
  "locale",
  "theme",
  "density",
  "viewport",
  "displayMode",
] as const;

export type FixedContextKey = (typeof FIXED_CONTEXT_KEYS)[number];

export type ContextItem =
  | { key: FixedContextKey; fixed: true }
  | { key: "browser" | "timezone"; value: string }
  | { key: `error:${number}`; error: RecentError }
  | { key: `request:${number}`; request: RecentRequest };

// NOTE: a short "Chrome 131 · macOS" (a separator, not a word, since it is stored and read in any language), never the raw user agent string: it says what the operator
// needs to reproduce, and it is not the request's User-Agent header, which the server never stores.
export function describeBrowser(ua: string): string {
  const browser =
    match(ua, /Edg(?:e|A|iOS)?\/(\d+)/, "Edge") ??
    match(ua, /OPR\/(\d+)/, "Opera") ??
    match(ua, /Firefox\/(\d+)/, "Firefox") ??
    match(ua, /FxiOS\/(\d+)/, "Firefox") ??
    match(ua, /CriOS\/(\d+)/, "Chrome") ??
    match(ua, /Chrome\/(\d+)/, "Chrome") ??
    (/Safari\//.test(ua) ? match(ua, /Version\/(\d+)/, "Safari") : null) ??
    "Unknown browser";
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /CrOS/.test(ua)
            ? "ChromeOS"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  return os ? `${browser} · ${os}` : browser;
}

function match(ua: string, re: RegExp, name: string): string | null {
  const version = ua.match(re)?.[1];
  return version ? `${name} ${version}` : null;
}

function resolvedTheme(): ResolvedTheme {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function currentDensity(): Density {
  return document.documentElement.dataset.density === "comfortable"
    ? "comfortable"
    : "compact";
}

// NOTE: rounded so a zoom level (1.100000023841858) reads as the 1.1 the person would recognize.
export function currentViewport(): BugReportViewport {
  return {
    width: Math.round(window.innerWidth),
    height: Math.round(window.innerHeight),
    pixelRatio: Math.round((window.devicePixelRatio || 1) * 100) / 100,
  };
}

// NOTE: what the app's own state says about how it looks, read from ThemeProvider and
// DensityProvider by the bug report provider; storage can hold another tab's choice (#541).
export interface Appearance {
  theme: { choice: ThemeChoice; resolved: ResolvedTheme };
  density: Density;
}

// NOTE: without the providers (a test of the panel alone), what the document carries.
function documentAppearance(): Appearance {
  return {
    theme: { choice: getStoredTheme(), resolved: resolvedTheme() },
    density: currentDensity(),
  };
}

// NOTE: `routePattern` turns the path into the pattern of the route that renders it (routes.tsx), so
// an id or a token in the URL never reaches the report; the provider passes the app's own table.
export function takeContextSnapshot(
  pathname: string,
  routePattern: (pathname: string) => string = () => UNKNOWN_ROUTE,
  appearance: Appearance = documentAppearance(),
): ContextSnapshot {
  let timezone = "";
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    timezone = "";
  }
  return {
    v: CONTEXT_SNAPSHOT_VERSION,
    route: routePattern(pathname),
    // NOTE: empty under `bun dev`, which does not stamp a version; the About page says "dev" too.
    appVersion: APP_VERSION || "dev",
    locale: document.documentElement.lang || navigator.language,
    theme: { ...appearance.theme },
    density: appearance.density,
    viewport: currentViewport(),
    displayMode: detectStandalone() ? "standalone" : "browser",
    browser: describeBrowser(navigator.userAgent),
    timezone,
    errors: recentErrors(),
    requests: recentRequests(),
  };
}

export function contextItems(snapshot: ContextSnapshot): ContextItem[] {
  const items: ContextItem[] = FIXED_CONTEXT_KEYS.map((key) => ({
    key,
    fixed: true as const,
  }));
  if (snapshot.browser) items.push({ key: "browser", value: snapshot.browser });
  if (snapshot.timezone) {
    items.push({ key: "timezone", value: snapshot.timezone });
  }
  snapshot.errors.forEach((error, i) => {
    items.push({ key: `error:${i}`, error });
  });
  snapshot.requests.forEach((request, i) => {
    items.push({ key: `request:${i}`, request });
  });
  return items;
}

// NOTE: the fixed items always, then only the optional items left checked, and nothing else: an
// unchecked item is absent from the payload, not sent empty. An empty list of errors or requests is
// left out too. A fixed key in `excluded` (a draft from before it was fixed) changes nothing.
export function contextPayload(
  snapshot: ContextSnapshot,
  excluded: ReadonlySet<string>,
): BugReportContextPayload {
  const out: BugReportContextPayload = {
    appVersion: snapshot.appVersion,
    route: snapshot.route,
    locale: snapshot.locale,
    theme: { ...snapshot.theme },
    density: snapshot.density,
    viewport: { ...snapshot.viewport },
    displayMode: snapshot.displayMode,
  };
  for (const item of contextItems(snapshot)) {
    if ("fixed" in item || excluded.has(item.key)) continue;
    if ("value" in item) {
      out[item.key] = item.value;
    } else if ("error" in item) {
      const { message, stack, at, eventId } = item.error;
      out.errors = [
        ...(out.errors ?? []),
        { message, stack: [...stack], at, ...(eventId ? { eventId } : {}) },
      ];
    } else {
      const { method, route, status, failure, id, at } = item.request;
      out.requests = [
        ...(out.requests ?? []),
        {
          method,
          route,
          ...(status !== null ? { status } : {}),
          ...(failure ? { failure } : {}),
          ...(id ? { id } : {}),
          at,
        },
      ];
    }
  }
  return out;
}

// NOTE: the key a recent error or request has in this snapshot, null when it already left the
// buffers (more failures came after it).
export function keyOfRecent(
  snapshot: ContextSnapshot,
  recent: { error: RecentError } | { request: RecentRequest },
): string | null {
  if ("error" in recent) {
    const i = snapshot.errors.indexOf(recent.error);
    return i >= 0 ? `error:${i}` : null;
  }
  const i = snapshot.requests.indexOf(recent.request);
  return i >= 0 ? `request:${i}` : null;
}

export function sameViewport(a: BugReportViewport, b: BugReportViewport) {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.pixelRatio === b.pixelRatio
  );
}

// NOTE: the text the panel shows for a fixed item, the same value the payload carries.
export function formatViewport(viewport: BugReportViewport): string {
  return `${viewport.width} × ${viewport.height} @${viewport.pixelRatio}x`;
}
