// NOTE: the limits of a bug report (#506, docs/bug-reports.md), shared by the REST schema, the MCP
// tool schema, the service and the panel, so the four cannot disagree about what fits.
export const BUG_REPORT_LIMITS = {
  descriptionMax: 5000,
  attachmentsMax: 5,
  // NOTE: decoded bytes, per image. Attachments live in the database (bytea) in the template; a
  // derived project that expects bigger prints moves them to object storage first.
  attachmentBytesMax: 2 * 1024 * 1024,
  filenameMax: 200,
  routeMax: 500,
  appVersionMax: 100,
  browserMax: 200,
  timezoneMax: 100,
  localeMax: 35,
  viewportMax: 100000,
  pixelRatioMax: 16,
  contextErrorsMax: 10,
  errorMessageMax: 1000,
  errorStackLinesMax: 10,
  errorStackLineMax: 500,
  // NOTE: the error service's id of the event an error became (#551); Sentry's are 32 hex digits.
  errorEventIdMax: 100,
  contextRequestsMax: 10,
  contextRequestIdsMax: 20,
  requestIdMax: 100,
  requestPathMax: 500,
  timestampMax: 40,
  // NOTE: per person across every source, and per MCP client across every person that uses it (the
  // "key"). A resend of the same report inside the dedup window does not count: it returns the
  // stored one.
  perPersonPerHour: 10,
  perMcpClientPerHour: 30,
  dedupWindowMs: 10 * 60 * 1000,
  // NOTE: the conversation of #524. A reply of the reporter counts against a budget of its own, per
  // person across their reports; an admin's reply has no budget (only admins write it).
  messageMax: 5000,
  messagesPerPersonPerHour: 30,
} as const;

// NOTE: the closed values of the fixed context items (#541): the theme the person chose and the one
// it resolved to, the density, and whether the app ran installed or in a browser tab.
export const BUG_REPORT_THEME_CHOICES = ["auto", "light", "dark"] as const;
export const BUG_REPORT_RESOLVED_THEMES = ["light", "dark"] as const;
export const BUG_REPORT_DENSITIES = ["compact", "comfortable"] as const;
export const BUG_REPORT_DISPLAY_MODES = ["standalone", "browser"] as const;
// NOTE: how a failed request ended without a status (#550).
export const BUG_REPORT_REQUEST_FAILURES = ["no_response", "timeout"] as const;
export const BUG_REPORT_HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
] as const;

export const BUG_REPORT_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type BugReportImageType = (typeof BUG_REPORT_IMAGE_TYPES)[number];

export const BUG_REPORT_STATUSES = [
  "new",
  "triaged",
  "accepted",
  "duplicate",
  "not_a_bug",
  "awaiting_release",
  "resolved",
] as const;

export type BugReportStatusName = (typeof BUG_REPORT_STATUSES)[number];
