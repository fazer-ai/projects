import { Type } from "@sinclair/typebox";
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
import { docText } from "@/api/lib/openapi";
import { pageSchema } from "@/api/lib/page-schema";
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
const date = t.String({ format: "date-time" });
const nullableDate = t.Nullable(date);
const nullableString = t.Nullable(t.String());

const AttachmentMetaSchema = t.Object({
  id: t.String(),
  filename: t.String(),
  contentType: t.String(),
  size: Type.Integer({ minimum: 0 }),
  sha256: t.String(),
});

const duplicateOfSchema = t.Nullable(
  t.Object({ id: t.String(), status: StatusSchema }),
);

export const AdminBugReportSchema = t.Object({
  id: t.String(),
  description: t.String(),
  context: t.Record(t.String(), t.Unknown()),
  attachments: t.Array(AttachmentMetaSchema),
  server: t.Object({
    reporter: t.Object({
      id: t.String(),
      email: t.String(),
      name: nullableString,
    }),
    organization: t.Object({
      id: t.String(),
      slug: t.String(),
      name: t.String(),
    }),
    source: t.Union([t.Literal("web"), t.Literal("mcp")]),
    mcpClient: t.Nullable(t.Object({ id: t.String(), name: t.String() })),
    status: StatusSchema,
    createdAt: date,
  }),
  activity: t.Object({
    messages: Type.Integer({ minimum: 0 }),
    lastActivityAt: date,
    newReply: t.Boolean(),
    updated: t.Boolean(),
    lastUpdateAt: nullableDate,
    resolvedVersion: nullableString,
    duplicateOf: duplicateOfSchema,
  }),
  admin: t.Object({
    internalNote: nullableString,
    issueUrl: nullableString,
    resolvedVersion: nullableString,
    resolvedAt: nullableDate,
    notifiedAt: nullableDate,
    markedVersion: nullableString,
    releaseNote: nullableString,
    issueAttemptAt: nullableDate,
    updatedAt: date,
    duplicateOf: duplicateOfSchema,
  }),
});

export const AdminBugReportsPageSchema = pageSchema(
  "reports",
  AdminBugReportSchema,
  {
    counts: t.Object(
      Object.fromEntries(
        BUG_REPORT_STATUSES.map((status) => [
          status,
          Type.Integer({ minimum: 0 }),
        ]),
      ),
    ),
    newReplies: Type.Integer({ minimum: 0 }),
  },
);
