import { t } from "elysia";
import {
  BUG_REPORT_DENSITIES,
  BUG_REPORT_DISPLAY_MODES,
  BUG_REPORT_HTTP_METHODS,
  BUG_REPORT_LIMITS,
  BUG_REPORT_REQUEST_FAILURES,
  BUG_REPORT_RESOLVED_THEMES,
  BUG_REPORT_STATUSES,
  BUG_REPORT_THEME_CHOICES,
} from "@/api/features/bug-reports/bug-reports.limits";
import { OrganizationRefSchema } from "@/api/features/core/principals/principals.schemas";
import { docText } from "@/api/lib/openapi";
import { pageSchema } from "@/api/lib/page-schema";
import {
  component,
  count,
  dateTime,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#654 (docs/bug-reports.md). The bodies the REST routes take and the page the
// operator's inbox answers, shared by the controller and integration-tests/offset-pagination.test.ts.

// NOTE: a union of literals through `literalUnion`, never `t.UnionEnum`. `t.UnionEnum` gives the schema
// a default (its first member), and from Elysia 1.4.31 the normalization fills it into an absent field,
// optional or required, so a context without `density` was stored as "compact" and a PATCH that only
// changed the note moved the report back to "new" (template #595 and #507).
const oneOf = literalUnion;

const ErrorItem = t.Object(
  {
    message: t.String({ maxLength: BUG_REPORT_LIMITS.errorMessageMax }),
    stack: t.Optional(
      t.Array(t.String({ maxLength: BUG_REPORT_LIMITS.errorStackLineMax }), {
        maxItems: BUG_REPORT_LIMITS.errorStackLinesMax,
      }),
    ),
    at: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.timestampMax })),
    eventId: t.Optional(
      t.String({ minLength: 1, maxLength: BUG_REPORT_LIMITS.errorEventIdMax }),
    ),
  },
  { additionalProperties: false },
);

// NOTE: a failed request as the panel names it: the API route's pattern, never its path.
const RequestItem = t.Object(
  {
    method: oneOf(BUG_REPORT_HTTP_METHODS),
    route: t.String({ minLength: 1, maxLength: BUG_REPORT_LIMITS.routeMax }),
    status: t.Optional(t.Integer({ minimum: 100, maximum: 599 })),
    failure: t.Optional(oneOf(BUG_REPORT_REQUEST_FAILURES)),
    id: t.Optional(
      t.String({ minLength: 1, maxLength: BUG_REPORT_LIMITS.requestIdMax }),
    ),
    at: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.timestampMax })),
  },
  { additionalProperties: false },
);

const RequestIdItem = t.Object(
  {
    id: t.String({ minLength: 1, maxLength: BUG_REPORT_LIMITS.requestIdMax }),
    status: t.Optional(t.Integer({ minimum: 0, maximum: 999 })),
    path: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.requestPathMax })),
    at: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.timestampMax })),
  },
  { additionalProperties: false },
);

const ThemeItem = t.Object(
  {
    choice: oneOf(BUG_REPORT_THEME_CHOICES),
    resolved: oneOf(BUG_REPORT_RESOLVED_THEMES),
  },
  { additionalProperties: false },
);

const ViewportItem = t.Object(
  {
    width: t.Integer({ minimum: 0, maximum: BUG_REPORT_LIMITS.viewportMax }),
    height: t.Integer({ minimum: 0, maximum: BUG_REPORT_LIMITS.viewportMax }),
    pixelRatio: t.Number({
      exclusiveMinimum: 0,
      maximum: BUG_REPORT_LIMITS.pixelRatioMax,
    }),
  },
  { additionalProperties: false },
);

export const BugReportContextSchema = t.Object(
  {
    route: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.routeMax })),
    appVersion: t.Optional(
      t.String({ maxLength: BUG_REPORT_LIMITS.appVersionMax }),
    ),
    locale: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.localeMax })),
    theme: t.Optional(ThemeItem),
    density: t.Optional(oneOf(BUG_REPORT_DENSITIES)),
    viewport: t.Optional(ViewportItem),
    displayMode: t.Optional(oneOf(BUG_REPORT_DISPLAY_MODES)),
    browser: t.Optional(t.String({ maxLength: BUG_REPORT_LIMITS.browserMax })),
    timezone: t.Optional(
      t.String({ maxLength: BUG_REPORT_LIMITS.timezoneMax }),
    ),
    errors: t.Optional(
      t.Array(ErrorItem, { maxItems: BUG_REPORT_LIMITS.contextErrorsMax }),
    ),
    requests: t.Optional(
      t.Array(RequestItem, { maxItems: BUG_REPORT_LIMITS.contextRequestsMax }),
    ),
    // NOTE: the template's shape before its #550, still accepted from REST and MCP clients.
    requestIds: t.Optional(
      t.Array(RequestIdItem, {
        maxItems: BUG_REPORT_LIMITS.contextRequestIdsMax,
      }),
    ),
  },
  {
    additionalProperties: false,
    description: docText(
      "openapi.bugReports.contextTheReporterChoseTo",
      "Context the reporter chose to send. Only these keys are accepted, and an item the reporter unchecked is left out.",
    ),
  },
);

// NOTE: the images of a report and of a reply are one schema: same types, sizes and count.
export const AttachmentsSchema = t.Array(
  t.Object(
    {
      filename: t.String({ maxLength: 1000 }),
      contentType: t.String({ maxLength: 100 }),
      data: t.String({
        description: docText(
          "openapi.bugReports.theImageBase64AData",
          "The image, base64 (a data: URL prefix is accepted).",
        ),
      }),
    },
    { additionalProperties: false },
  ),
  { maxItems: BUG_REPORT_LIMITS.attachmentsMax },
);

export const MessageBody = t.Object(
  {
    body: t.String({
      // NOTE: the service enforces the real limit on the trimmed text; this only bounds the body.
      maxLength: BUG_REPORT_LIMITS.messageMax * 2,
      description: docText(
        "openapi.bugReports.theReplyMayBeEmpty",
        "The reply. May be empty when it carries images.",
      ),
    }),
    attachments: t.Optional(AttachmentsSchema),
  },
  { additionalProperties: false },
);

export const ReadBody = t.Object(
  { upTo: t.Optional(t.String({ maxLength: 40 })) },
  { additionalProperties: false },
);

export const ReportBody = t.Object(
  {
    description: t.String({
      // NOTE: the service enforces the real limit on the trimmed text; this only bounds the body.
      maxLength: BUG_REPORT_LIMITS.descriptionMax * 2,
    }),
    context: t.Optional(BugReportContextSchema),
    attachments: t.Optional(AttachmentsSchema),
  },
  { additionalProperties: false },
);

export const StatusSchema = oneOf(BUG_REPORT_STATUSES);

// NOTE: what a report answers, published with the operator's inbox as its 200 (doc-only, see
// `successResponses` in src/api/lib/openapi.ts) and checked against real answers by
// integration-tests/offset-pagination.test.ts. TypeBox's own integers, which Elysia's `t.Integer`
// would publish as strings too.
const AttachmentMetaFields = {
  filename: t.String(),
  contentType: t.String(),
  size: count,
  sha256: t.String(),
};
const AttachmentMetaSchema = t.Object({
  id: t.String(),
  ...AttachmentMetaFields,
});

const ReportedContextSchema = component(
  "BugReportContext",
  t.Object({
    route: t.Optional(t.String()),
    appVersion: t.Optional(t.String()),
    locale: t.Optional(t.String()),
    theme: t.Optional(
      t.Object({
        choice: oneOf(BUG_REPORT_THEME_CHOICES),
        resolved: oneOf(BUG_REPORT_RESOLVED_THEMES),
      }),
    ),
    density: t.Optional(oneOf(BUG_REPORT_DENSITIES)),
    viewport: t.Optional(
      t.Object({ width: count, height: count, pixelRatio: t.Number() }),
    ),
    displayMode: t.Optional(oneOf(BUG_REPORT_DISPLAY_MODES)),
    browser: t.Optional(t.String()),
    timezone: t.Optional(t.String()),
    errors: t.Optional(
      t.Array(
        t.Object({
          message: t.String(),
          stack: t.Optional(t.Array(t.String())),
          at: t.Optional(t.String()),
          eventId: t.Optional(t.String()),
        }),
      ),
    ),
    requests: t.Optional(
      t.Array(
        t.Object({
          method: oneOf(BUG_REPORT_HTTP_METHODS),
          route: t.String(),
          status: t.Optional(count),
          failure: t.Optional(oneOf(BUG_REPORT_REQUEST_FAILURES)),
          id: t.Optional(t.String()),
          at: t.Optional(t.String()),
        }),
      ),
    ),
    requestIds: t.Optional(
      t.Array(
        t.Object({
          id: t.String(),
          status: t.Optional(count),
          path: t.Optional(t.String()),
          at: t.Optional(t.String()),
        }),
      ),
    ),
  }),
);

const ReportServerSchema = t.Object({
  reporter: t.Object({
    id: t.String(),
    email: t.String(),
    name: nullableString,
  }),
  organization: OrganizationRefSchema,
  source: oneOf(["web", "mcp"]),
  mcpClient: t.Nullable(t.Object({ id: t.String(), name: t.String() })),
  status: StatusSchema,
  createdAt: dateTime,
});

const duplicateOfSchema = t.Nullable(
  t.Object({ id: t.String(), status: StatusSchema }),
);

const ReportFields = {
  id: t.String(),
  description: t.String(),
  context: ReportedContextSchema,
  attachments: t.Array(AttachmentMetaSchema),
  server: ReportServerSchema,
  activity: t.Object({
    messages: count,
    lastActivityAt: dateTime,
    newReply: t.Boolean(),
    updated: t.Boolean(),
    lastUpdateAt: nullableDateTime,
    resolvedVersion: nullableString,
    duplicateOf: duplicateOfSchema,
  }),
};

export const BugReportSchema = component("BugReport", t.Object(ReportFields));

export const AdminBugReportSchema = component(
  "AdminBugReport",
  t.Object({
    ...ReportFields,
    admin: t.Object({
      internalNote: nullableString,
      issueUrl: nullableString,
      resolvedVersion: nullableString,
      resolvedAt: nullableDateTime,
      notifiedAt: nullableDateTime,
      markedVersion: nullableString,
      releaseNote: nullableString,
      issueAttemptAt: nullableDateTime,
      updatedAt: dateTime,
      duplicateOf: duplicateOfSchema,
    }),
  }),
);

export const AdminBugReportsPageSchema = pageSchema(
  "reports",
  AdminBugReportSchema,
  {
    counts: t.Object(
      Object.fromEntries(BUG_REPORT_STATUSES.map((status) => [status, count])),
    ),
    newReplies: count,
  },
);

export const BugReportMessageSchema = component(
  "BugReportMessage",
  t.Object({
    id: t.String(),
    role: oneOf(["reporter", "admin"]),
    author: t.Nullable(t.Object({ name: nullableString })),
    body: t.String(),
    attachments: t.Array(AttachmentMetaSchema),
    createdAt: dateTime,
  }),
);

export const BugReportDestinationSchema = component(
  "BugReportDestination",
  t.Object({
    id: t.String(),
    kind: oneOf(["email", "webhook", "tracker"]),
    name: t.String(),
    enabled: t.Boolean(),
    createdAt: dateTime,
    updatedAt: dateTime,
    email: t.Nullable(t.Object({ addresses: t.Array(t.String()) })),
    webhook: t.Nullable(t.Object({ url: t.String(), secret: nullableString })),
    tracker: t.Nullable(
      t.Object({
        provider: literalUnion(["github", "forgejo"]),
        apiUrl: t.String(),
        repo: t.String(),
        tokenSet: t.Boolean(),
      }),
    ),
  }),
);

export const AdminBugReportDetailSchema = t.Object({
  report: AdminBugReportSchema,
  deliveries: t.Array(
    t.Object({
      id: t.String(),
      destination: t.Object({
        id: t.String(),
        name: t.String(),
        kind: oneOf(["email", "webhook", "tracker"]),
      }),
      ok: t.Boolean(),
      detail: t.String(),
      sentCount: t.Nullable(count),
      totalCount: t.Nullable(count),
      createdAt: dateTime,
    }),
  ),
  messages: t.Array(BugReportMessageSchema),
  runningVersion: t.String(),
});

// NOTE: `deduplicated` is true in the 200, for the report already stored, and false in the 201.
export const BugReportStoredSchema = t.Object({
  report: BugReportSchema,
  deduplicated: t.Boolean(),
});

export const BugReportAnswerSchema = t.Union([
  BugReportStoredSchema,
  t.Object({
    preview: t.Literal(true),
    report: t.Object({
      description: t.String(),
      context: ReportedContextSchema,
      attachments: t.Array(t.Object(AttachmentMetaFields)),
      server: ReportServerSchema,
    }),
  }),
]);
