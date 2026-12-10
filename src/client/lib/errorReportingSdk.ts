// NOTE: The browser error-reporting SDK as its own file (docs/error-reporting.md). build.ts bundles
// this entry separately into dist/error-reporting-<hash>.js, keeps it out of the PWA precache, and
// the page imports it only when GET /api/auth/me returns an `errorReporting` config, so a
// deployment without SENTRY_DSN never downloads it. @sentry/browser, not @sentry/react: this file
// is loaded next to the app's own React, and nothing here needs React.
export {
  close,
  dedupeIntegration,
  globalHandlersIntegration,
  httpContextIntegration,
  init,
  linkedErrorsIntegration,
  setUser,
} from "@sentry/browser";
