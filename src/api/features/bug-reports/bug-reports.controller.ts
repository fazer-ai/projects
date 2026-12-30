import { Elysia, NotFoundError, t } from "elysia";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";
import { retractReportNoticesOf } from "@/api/features/bug-reports/bug-reports.notices";
import { reportingParty } from "@/api/features/bug-reports/bug-reports.reporter";
import {
  AdminBugReportDetailSchema,
  AdminBugReportSchema,
  AdminBugReportsPageSchema,
  BugReportAnswerSchema,
  BugReportDestinationSchema,
  BugReportMessageSchema,
  BugReportSchema,
  BugReportStoredSchema,
  MessageBody,
  ReadBody,
  ReportBody,
  StatusSchema,
} from "@/api/features/bug-reports/bug-reports.schemas";
import {
  adminSummary,
  BugReportError,
  createReport,
  deleteMyReport,
  getAttachment,
  listMyReports,
  listReportsForAdmin,
  markReadByAdmin,
  markReadByReporter,
  postAdminMessage,
  postReporterMessage,
  previewReport,
  readMyReportWithMessages,
  readReportForAdminWithMessages,
  reporterSummary,
  updateReportForAdmin,
} from "@/api/features/bug-reports/bug-reports.service";
import {
  createDestination,
  createTrackerIssue,
  deleteDestination,
  dispatchNewReport,
  listDeliveries,
  listDestinations,
  revealWebhookSecret,
  testDestination,
  trackerInfo,
  updateDestination,
} from "@/api/features/bug-reports/destinations.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  binaryResponse,
  docText,
  errors,
  fieldDescriptions,
  jsonResponse,
  pagedErrors,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { PAGE_QUERY, pageQueryDocs } from "@/api/lib/page-query";
import { count } from "@/api/lib/response-schemas";
import { refuseUnknownFields } from "@/api/lib/unknown-fields";
import config from "@/config";
import { ID_PATTERN, parseId } from "@/shared/ids";
import { literalUnion } from "@/shared/literal-union";
import { ADMIN_BUG_REPORTS_PAGE_SIZE } from "@/shared/page-limits";

// NOTE: the REST side of bug reports (fazer-ai/projects#654, docs/bug-reports.md), ported from the
// template's #506. The reporter's routes are under /api/v1 and take the browser session only
// (`requireSessionScope`): an agent reports through the `bug_report_*` MCP tools, which name the agent
// as the report's client. The operator's inbox and destinations are under /api/admin, the instance
// operator's session (`requireOperator`), like the rest of the Admin. With BUG_REPORTS_ENABLED=false
// every route here answers the same 404 as a path that does not exist, before auth runs.

// translate('errors.bugReport.tooManyImages', 'At most {{max}} images per report')
// translate('errors.bugReport.imageType', 'Unsupported image type. Use PNG, JPEG, WebP or GIF')
// translate('errors.bugReport.imageEncoding', 'An image is not valid base64')
// translate('errors.bugReport.imageEmpty', 'An image is empty')
// translate('errors.bugReport.imageMismatch', "An image's content does not match its type")
// translate('errors.bugReport.imageTooLarge', 'Each image must be at most {{max}} MB')
// translate('errors.bugReport.descriptionRequired', 'Describe the problem')
// translate('errors.bugReport.descriptionTooLong', 'The description must be at most {{max}} characters')
// translate('errors.bugReport.perPersonLimit', 'At most {{max}} reports per hour. Try again later')
// translate('errors.bugReport.perClientLimit', 'At most {{max}} reports per hour through this MCP client. Try again later')
// translate('errors.bugReport.fieldTooLong', '{{field}} must be at most {{max}} characters')
// translate('errors.bugReport.issueUrl', 'The issue link must be an http(s) URL')
// translate('errors.bugReport.releaseNoteStatus', 'A reply for the next version goes only with the status awaiting_release')
// translate('errors.bugReport.alreadyAwaiting', 'This report is already waiting for the next version. Answer the reporter instead')
// translate('errors.bugReport.messageRequired', 'Write the reply')
// translate('errors.bugReport.messageTooLong', 'The reply must be at most {{max}} characters')
// translate('errors.bugReport.messageLimit', 'At most {{max}} replies per hour. Try again later')
// translate('errors.bugReport.messageStatus', 'A message to the reporter goes only with the status not_a_bug')
// translate('errors.bugReport.alreadyDuplicate', 'This report is already a duplicate. Reopen it to name another original')
// translate('errors.bugReport.alreadyNotABug', 'This report is already closed as not a bug. Answer the reporter instead')
// translate('errors.bugReport.duplicateStatus', 'The original goes only with the status duplicate')
// translate('errors.bugReport.duplicateOriginal', 'Name the report this one repeats')
// translate('errors.bugReport.originalNotFound', 'There is no report #{{id}}')
// translate('errors.bugReport.duplicateSelf', 'A report cannot repeat itself')
// translate('errors.bugReport.originalNotABug', 'Report #{{id}} is closed as not a bug. Reopen it, or close this one as not a bug too')
// translate('errors.bugReport.duplicateMoved', 'Report #{{id}} changed meanwhile. Open it and try again')
// translate('errors.bugReport.statusChanged', 'This report changed meanwhile. Open it again and choose its outcome.')
function failure(
  set: { status?: number | string },
  error: unknown,
): { error: string } {
  if (error instanceof BugReportError) {
    set.status = error.status;
    // biome-ignore lint/plugin/no-dynamic-translate-key: extracted via magic comments above
    return { error: translate(error.key, error.defaultMessage, error.values) };
  }
  throw error;
}

function notFound(set: { status?: number | string }) {
  set.status = 404;
  return {
    error: translate("errors.bugReport.notFound", "Report not found"),
  };
}

function destinationNotFound(set: { status?: number | string }) {
  set.status = 404;
  return {
    error: translate(
      "errors.bugReportDestination.notFound",
      "Destination not found",
    ),
  };
}

// NOTE: thrown, not returned, so it goes through the same NOT_FOUND branch of the error handler as a
// path that does not exist: a disabled feature is indistinguishable from an absent one. (A returned
// body would also widen every route's response type in the Eden treaty.) It runs on request, before
// the body is parsed and the query, params and body are validated, since a parse error or a 422 from
// a disabled route would show its schema; onRequest is global in Elysia, so it matches its own paths.
// NOTE: thrown, not returned, so it goes through the same NOT_FOUND branch of the error handler as a
// path that does not exist: a disabled feature is indistinguishable from an absent one. It runs on
// request, before the body is parsed and the query, params and body are validated, since a parse error
// or a 422 from a disabled route would show its schema; onRequest is global in Elysia, so it matches
// its own paths.
export const BUG_REPORT_PATH_PREFIXES = [
  "/api/v1/bug-reports",
  "/api/admin/bug-reports",
  "/api/admin/bug-report-destinations",
] as const;

function isBugReportPath(pathname: string): boolean {
  return BUG_REPORT_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

const disabledGuard = new Elysia({ name: "bug-reports-enabled" }).onRequest(
  ({ request }) => {
    if (config.bugReports.enabled) return;
    if (isBugReportPath(new URL(request.url).pathname)) {
      throw new NotFoundError();
    }
  },
);

const IdParams = t.Object({ id: t.String() });

// NOTE: the bytes of one image, inline, never sniffed: the type was checked against the bytes on the
// way in, and `nosniff` keeps a browser from reading it as anything else. `no-store` comes from the
// API's own policy (src/api/middlewares/no-store.ts).
function imageResponse(file: {
  contentType: string;
  filename: string;
  data: Uint8Array;
}): Response {
  return new Response(new Blob([new Uint8Array(file.data)]), {
    headers: {
      "content-type": file.contentType,
      "content-disposition": `inline; filename="${encodeURIComponent(file.filename)}"`,
      "x-content-type-options": "nosniff",
    },
  });
}

export const bugReportsController = new Elysia({
  prefix: "/v1/bug-reports",
  tags: ["Bug reports"],
})
  .use(disabledGuard)
  .use(authPlugin)
  .post(
    "/",
    async ({ body, query, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      // NOTE: the panel names the account its draft belongs to. Another tab can sign out and in as
      // someone else while this one still shows the first person; the shared cookie would then store
      // one person's draft under the other's name, so a mismatch is refused.
      if (
        query.account !== undefined &&
        query.account !== String(principal.user.id)
      ) {
        set.status = 409;
        return {
          error: translate(
            "errors.bugReport.accountChanged",
            "This browser is now signed in as another account. Reload the page to report as that account.",
          ),
        };
      }
      try {
        const { reporter, organization } = await reportingParty(principal);
        if (query.preview === "true" || query.preview === "1") {
          return {
            preview: true as const,
            report: previewReport(
              reporter,
              organization,
              { source: "web" },
              body,
              { draft: true },
            ),
          };
        }
        const result = await createReport(
          reporter,
          organization,
          { source: "web" },
          body,
        );
        if (!result.deduplicated) dispatchNewReport(result.report.id);
        set.status = result.deduplicated ? 200 : 201;
        return result;
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      requireSessionScope: "write",
      body: ReportBody,
      query: t.Object({
        preview: t.Optional(
          t.String({
            description: docText(
              "openapi.bugReports.reportAProblem.preview",
              "Set `?preview=true` to return the draft record without storing it. A preview accepts an empty `description`, which is required when submitting a report.",
            ),
          }),
        ),
        account: t.Optional(t.String()),
      }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.reportAProblem.summary",
            "Report a problem",
          ),
          docText(
            "openapi.bugReports.reportAProblem.description",
            "Submits a problem report using a browser session. Preview mode shows exactly what would be stored without submitting it. Agents submit reports through the `bug_report_create` MCP tool.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.reportAProblem.response200",
              "In preview mode, returns `{ preview: true, report }` with the draft record. Resending the same report within 10 minutes returns the stored `report` and `deduplicated: true`.",
            ),
            BugReportAnswerSchema,
          ),
          201: jsonResponse(
            docText(
              "openapi.bugReports.reportAProblem.response201",
              "Returns the stored `report` and `deduplicated: false`. The record includes the description, supplied context and images, and server metadata in `server`.",
            ),
            BugReportStoredSchema,
          ),
        }),
      },
      response: {
        ...errors(400, 401, 403, 404, 413, 422, 429, 503),
        409: {
          ...errors(409)[409],
          description: docText(
            "openapi.bugReports.reportAProblem.accountConflict",
            "Conflict. The browser session belongs to a different account from the one specified by `?account=<id>`.",
          ),
        },
      },
    },
  )
  .get(
    "/",
    async ({ query, requirePrincipal }) => {
      const principal = await requirePrincipal();
      return listMyReports(visibilityUserIdOf(principal), {
        before: query.before,
      });
    },
    {
      requireSessionScope: "read",
      query: t.Object({ before: t.Optional(t.String()) }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.listMyReports.summary",
            "List my reports",
          ),
          docText(
            "openapi.bugReports.listMyReports.description",
            "The caller's own reports filed in the organization the page is in, newest first, 20 at a time, each with everything that was sent. Triage notes are not included. `hasMore` says there are older ones: pass the id of the last report shown as `before` to get them.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.reports",
              "Up to 20 reports, newest first.",
            ),
            t.Object({
              reports: t.Array(BugReportSchema),
              hasMore: t.Boolean(),
            }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/summary",
    async ({ requirePrincipal }) =>
      reporterSummary(visibilityUserIdOf(await requirePrincipal())),
    {
      requireSessionScope: "read",
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.whetherAnyOfMyReportsHas.summary",
            "Whether any of my reports has an update I have not seen",
          ),
          docText(
            "openapi.bugReports.whetherAnyOfMyReportsHas.description",
            "`updates` is true while one of the caller's reports in this organization has a reply of the team or a status move they have not opened on screen since (`POST .../:id/read`). It drives the dot on the user menu and on Settings → Reports.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.summary",
              "Whether there is an update to see.",
            ),
            t.Object({ updates: t.Boolean() }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const detail = await readMyReportWithMessages(
        visibilityUserIdOf(principal),
        params.id,
      );
      return detail ?? notFound(set);
    },
    {
      requireSessionScope: "read",
      params: IdParams,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.readOneOfMyReports.summary",
            "Read one of my reports",
          ),
          docText(
            "openapi.bugReports.readOneOfMyReports.description",
            "The report and its conversation with the team (`messages`, oldest first). The internal note is never included. 404 for a report that is not the caller's, or not of this organization.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.report",
              "The report and its conversation.",
            ),
            t.Object({
              report: BugReportSchema,
              messages: t.Array(BugReportMessageSchema),
            }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/:id/messages",
    async ({ params, body, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      try {
        const message = await postReporterMessage(
          visibilityUserIdOf(principal),
          params.id,
          body,
        );
        if (!message) return notFound(set);
        set.status = 201;
        return { message };
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      requireSessionScope: "write",
      params: IdParams,
      body: MessageBody,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.answerTheAdminsOnOneOf.summary",
            "Answer the team on one of my reports",
          ),
          docText(
            "openapi.bugReports.answerTheAdminsOnOneOf.description",
            "Adds the reply to the report's conversation, and the operator sees the report marked with a new reply. The reply is text, images (`attachments`, the same types and limits as a report's) or both. It answers 429 past 30 replies per hour per person, and 404 for a report that is not the caller's.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.bugReports.success.replied",
              "The reply, as the conversation shows it.",
            ),
            t.Object({ message: BugReportMessageSchema }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 413, 422, 429, 503),
    },
  )
  .post(
    "/:id/read",
    async ({ params, body, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const read = await markReadByReporter(
        visibilityUserIdOf(principal),
        params.id,
        body?.upTo,
      );
      return read ? { read: true as const } : notFound(set);
    },
    {
      requireSessionScope: "read",
      params: IdParams,
      body: t.Optional(ReadBody),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.markOneOfMyReportsAs.summary",
            "Mark one of my reports as read",
          ),
          docText(
            "openapi.bugReports.markOneOfMyReportsAs.description",
            "Clears its new-reply marker (`activity.newReply`) up to `upTo`, the time of the newest message the page loaded (now when left out), so a reply that lands meanwhile stays new. The settings page calls it when the report is opened.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.read",
              "The report was marked as read.",
            ),
            t.Object({ read: t.Literal(true) }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .delete(
    "/:id",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const deleted = await deleteMyReport(
        visibilityUserIdOf(principal),
        params.id,
      );
      if (!deleted) return notFound(set);
      deleted();
      // NOTE: fazer-ai/projects#1251. The operators' notices of it go too, after the delete.
      await retractReportNoticesOf(params.id);
      return { deleted: true as const };
    },
    {
      requireSessionScope: "write",
      params: IdParams,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.deleteOneOfMyReports.summary",
            "Delete one of my reports",
          ),
          docText(
            "openapi.bugReports.deleteOneOfMyReports.description",
            "Erases the report, its images and its conversation for good. 404 for a report that is not the caller's.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.deleted",
              "The report was erased.",
            ),
            t.Object({ deleted: t.Literal(true) }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id/attachments/:attachmentId",
    async ({ params, set, requirePrincipal }) => {
      const principal = await requirePrincipal();
      const file = await getAttachment(
        { id: visibilityUserIdOf(principal), operator: false },
        params.id,
        params.attachmentId,
      );
      return file ? imageResponse(file) : notFound(set);
    },
    {
      requireSessionScope: "read",
      params: t.Object({ id: t.String(), attachmentId: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.readAnImageOfAReport.summary",
            "Read an image of a report",
          ),
          docText(
            "openapi.bugReports.readAnImageOfAReport.description",
            "The image bytes, for the reporter. 404 for anyone else.",
          ),
        ),
        ...successResponses({
          200: binaryResponse(
            docText(
              "openapi.bugReports.success.image",
              "The image, in its own type.",
            ),
            "image/*",
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  );

const TriageAnswer = t.Object({
  report: AdminBugReportSchema,
  notice: t.Nullable(literalUnion(["sent", "failed", "skipped", "opted_out"])),
});

const TriageConflict = t.Object(
  { error: t.String() },
  {
    description: docText(
      "openapi.bugReports.triageAReportAdmin.conflict",
      "Conflict, and nothing changes: `expectedStatus` is no longer the report's status, a `releaseNote`, `message` or `duplicateOf` came for a report already in that status, or the original became a duplicate meanwhile.",
    ),
  },
);

// NOTE: beside the schemas: a status is a literal union, whose own description the document drops.
const expectedStatusDoc = () =>
  fieldDescriptions({
    body: {
      expectedStatus: docText(
        "openapi.bugReports.triageAReportAdmin.expectedStatus",
        "The status the caller saw. A report whose status is another by now answers 409 and is not changed.",
      ),
    },
  });

// NOTE: the operator's inbox. Every organization's reports, each with its organization, through the
// system client (`listReportsForAdmin` and the others in bug-reports.service.ts).
export const adminBugReportsController = new Elysia({
  prefix: "/admin/bug-reports",
  tags: ["Bug reports"],
})
  .use(disabledGuard)
  .use(authPlugin)
  .guard({ requireOperator: true })
  .get(
    "/",
    async ({ query }) =>
      listReportsForAdmin({
        status: query.status,
        open: query.open === "true",
        newReply: query.newReply === "true",
        organizationId:
          query.organizationId !== undefined
            ? (parseId(query.organizationId) ?? -1n)
            : undefined,
        q: query.q,
        candidatesFor: query.candidatesFor,
        page: query.page,
        pageSize: query.pageSize,
      }),
    {
      query: t.Object({
        status: t.Optional(StatusSchema),
        newReply: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
        organizationId: t.Optional(t.String({ pattern: ID_PATTERN })),
        // NOTE: "false" first: Elysia fills an absent optional UnionEnum with its first value.
        open: t.Optional(
          t.UnionEnum(["false", "true"], {
            description: docText(
              "openapi.bugReports.listTheReportsAdminInbox.open",
              "`true` lists only the reports still waiting on an outcome: `new`, `triaged` and `accepted`. `status` wins over it.",
            ),
          }),
        ),
        q: t.Optional(
          t.String({
            maxLength: 200,
            description: docText(
              "openapi.bugReports.listTheReportsAdminInbox.q",
              "The number of a report (with or without a leading `#`) or text its description holds.",
            ),
          }),
        ),
        candidatesFor: t.Optional(
          t.String({
            maxLength: 30,
            description: docText(
              "openapi.bugReports.listTheReportsAdminInbox.candidatesFor",
              "The number of a report. Lists only the reports it can be marked a duplicate of, which leaves out itself, the reports that follow it and those closed as not a bug, or that follow one closed so.",
            ),
          }),
        ),
        ...PAGE_QUERY,
      }),
      detail: {
        ...pageQueryDocs(ADMIN_BUG_REPORTS_PAGE_SIZE, {
          newReply: docText(
            "openapi.bugReports.listTheReportsAdminInbox.newReply",
            "Use `newReply=true` to include only reports whose reporter wrote since the operator last opened them.",
          ),
        }),
        ...sessionDoc(
          docText(
            "openapi.bugReports.listTheReportsAdminInbox.summary",
            "List the reports (operator)",
          ),
          docText(
            "openapi.bugReports.listTheReportsAdminInbox.description",
            "Lists reports across organizations by page number, newest first. The list can focus on reports with new replies from the reporter. Requires the instance operator's session.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.aPageOfReports",
              "A page of reports. When the requested page exceeds the last page, the response returns the last page. Within the organization filter, `counts` gives totals by status and `newReplies` counts reports with a new reply. Each report includes its organization in `server.organization` and its message count, last activity and new-reply flag in `activity`.",
            ),
            AdminBugReportsPageSchema,
          ),
        }),
      },
      response: pagedErrors([401, 403, 404, 422, 503]),
    },
  )
  .get("/summary", async () => adminSummary(), {
    detail: {
      ...sessionDoc(
        docText(
          "openapi.bugReports.countWhatNeedsAnAdminAdmin.summary",
          "Count what needs the operator",
        ),
        docText(
          "openapi.bugReports.countWhatNeedsAnAdminAdmin.description",
          "`new`: reports still in New, across every organization, the number the Admin's Reports link and the sidebar show. `newReplies`: reports whose reporter wrote since the operator last opened them.",
        ),
      ),
      ...successResponses({
        200: jsonResponse(
          docText("openapi.bugReports.success.adminSummary", "The two counts."),
          t.Object({ new: count, newReplies: count }),
        ),
      }),
    },
    response: errors(401, 403, 404, 503),
  })
  .get(
    "/:id",
    async ({ params, set }) => {
      const detail = await readReportForAdminWithMessages(params.id);
      return detail
        ? {
            report: detail.report,
            deliveries: await listDeliveries(params.id),
            messages: detail.messages,
            // NOTE: the version running now, the one a move into awaiting_release marks.
            runningVersion: config.packageInfo.version,
          }
        : notFound(set);
    },
    {
      params: IdParams,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.readAReportAdmin.summary",
            "Read a report (operator)",
          ),
          docText(
            "openapi.bugReports.readAReportAdmin.description",
            "The report with its triage fields, `deliveries`, the conversation with the reporter (`messages`, oldest first) and `runningVersion`, the version running now, which a move into `awaiting_release` marks.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.adminReport",
              "The report, its deliveries and its conversation.",
            ),
            AdminBugReportDetailSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id/attachments/:attachmentId",
    async ({ params, set, getAuthUser }) => {
      const user = await getAuthUser();
      const file = user
        ? await getAttachment(
            { id: user.id, operator: true },
            params.id,
            params.attachmentId,
          )
        : null;
      return file ? imageResponse(file) : notFound(set);
    },
    {
      params: t.Object({ id: t.String(), attachmentId: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.readAnImageOfAReportAdmin.summary",
            "Read an image of a report (operator)",
          ),
          docText(
            "openapi.bugReports.readAnImageOfAReportAdmin.description",
            "The image bytes of a report or of one of its messages, whatever organization it was filed in.",
          ),
        ),
        ...successResponses({
          200: binaryResponse(
            docText(
              "openapi.bugReports.success.adminImage",
              "The image, in its own type.",
            ),
            "image/*",
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/:id/messages",
    async ({ params, body, set, getAuthUser }) => {
      const user = await getAuthUser();
      try {
        const result = user
          ? await postAdminMessage({ id: user.id }, params.id, body)
          : null;
        if (!result) return notFound(set);
        set.status = 201;
        return result;
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      params: IdParams,
      body: MessageBody,
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.answerTheReporterAdmin.summary",
            "Answer the reporter (operator)",
          ),
          docText(
            "openapi.bugReports.answerTheReporterAdmin.description",
            "Posts a reply to the report's conversation, marks it as new for the reporter and notifies them in the app. The reply is saved even if email delivery fails or is disabled. For replies with images, the email directs the reporter to the report to view them.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.bugReports.answerTheReporterAdmin.response",
              "Returns the saved `message` and the email delivery result in `notice`: `sent`, `skipped` (mail is off here, or they left the organization), `opted_out` (the reporter does not have these emails on) or `failed`.",
            ),
            t.Object({
              message: BugReportMessageSchema,
              notice: literalUnion(["sent", "failed", "skipped", "opted_out"]),
            }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 413, 422, 503),
    },
  )
  .post(
    "/:id/read",
    async ({ params, body, set }) => {
      const read = await markReadByAdmin(params.id, body?.upTo);
      return read
        ? { read: true as const, triaged: read.triaged }
        : notFound(set);
    },
    {
      params: IdParams,
      body: t.Optional(ReadBody),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.markAReportAsReadAdmin.summary",
            "Mark a report as read (operator)",
          ),
          docText(
            "openapi.bugReports.markAReportAsReadAdmin.description",
            "Clears its new-reply marker up to `upTo`, the time of the newest message the Admin's report loaded (now when left out). The Admin calls it when the report is opened: a report still `new` becomes `triaged` then (`triaged: true`), which is no news for the reporter.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.adminRead",
              "The report was marked as read.",
            ),
            t.Object({ read: t.Literal(true), triaged: t.Boolean() }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .patch(
    "/:id",
    async ({ params, body, set, getAuthUser }) => {
      const user = await getAuthUser();
      try {
        const result = await updateReportForAdmin(
          params.id,
          body,
          user ? { id: user.id } : null,
        );
        return result ?? notFound(set);
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      params: IdParams,
      // NOTE: fazer-ai/projects#1103 (template #774). Elysia strips a field the schema does not name, so a server that does not know a
      // field yet (a rolling deploy) would save the status and drop the field. Refused instead, so a
      // newer screen keeps what it sent.
      transform: refuseUnknownFields(
        "status",
        "internalNote",
        "issueUrl",
        "resolvedVersion",
        "releaseNote",
        "message",
        "duplicateOf",
        "expectedStatus",
      ),
      body: t.Object(
        {
          status: t.Optional(StatusSchema),
          internalNote: t.Optional(t.String({ maxLength: 10000 })),
          issueUrl: t.Optional(t.String({ maxLength: 4000 })),
          resolvedVersion: t.Optional(
            t.String({
              maxLength: 200,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.resolvedVersion",
                "The version the `resolved` email names. Without it the email says the problem was resolved and names no version.",
              ),
            }),
          ),
          releaseNote: t.Optional(
            t.String({
              maxLength: BUG_REPORT_LIMITS.messageMax * 2,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.releaseNote",
                "Use only when moving the report to `awaiting_release`. The reporter sees this reply immediately, and the resolution email quotes it.",
              ),
            }),
          ),
          message: t.Optional(
            t.String({
              maxLength: BUG_REPORT_LIMITS.messageMax * 2,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.message",
                "Only with a move into `not_a_bug`: a reply the reporter sees in the conversation and the email carries.",
              ),
            }),
          ),
          duplicateOf: t.Optional(
            t.String({
              maxLength: 30,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.duplicateOf",
                "Required by a move into `duplicate`, and only with it: the number of the report this one repeats (with or without a leading `#`). A 400 when there is no such report, or when it is this one or one of its duplicates. The link is kept to the root of that report.",
              ),
            }),
          ),
          expectedStatus: t.Optional(StatusSchema),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.triageAReportAdmin.summary",
            "Triage a report (operator)",
          ),
          docText(
            "openapi.bugReports.triageAReportAdmin.description",
            "Changes the status, internal note, issue link or fixed-in version, and an empty string clears a text field. A status change notifies the reporter in the app, and `resolved`, `duplicate` and `not_a_bug` also email them, if they turned these emails on. Resolving a report resolves its duplicates, and reopening it sends them back to `triaged`.",
          ),
        ),
        ...expectedStatusDoc(),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.triageAReportAdmin.response",
              "Returns the updated report. When the report moves to `resolved`, `duplicate` or `not_a_bug`, `notice` indicates whether the email was `sent`, `skipped` (mail is off here, or they left the organization), `opted_out` (the reporter does not have these emails on) or `failed`. The update is saved in every case.",
            ),
            TriageAnswer,
          ),
        }),
      },
      response: {
        ...errors(400, 401, 403, 404, 422, 503),
        409: TriageConflict,
      },
    },
  )
  // NOTE: fazer-ai/projects#1103 (template #774), the outcome bar's own route. A server from before it
  // answers 404 and writes nothing, where its PATCH would drop `expectedStatus` and save over another
  // operator's outcome during a rolling deploy.
  .post(
    "/:id/outcome",
    async ({ params, body, set, getAuthUser }) => {
      const user = await getAuthUser();
      try {
        const result = await updateReportForAdmin(
          params.id,
          body,
          user ? { id: user.id } : null,
        );
        return result ?? notFound(set);
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      params: IdParams,
      transform: refuseUnknownFields(
        "status",
        "expectedStatus",
        "releaseNote",
        "message",
        "duplicateOf",
      ),
      body: t.Object(
        {
          status: StatusSchema,
          expectedStatus: StatusSchema,
          releaseNote: t.Optional(
            t.String({
              maxLength: BUG_REPORT_LIMITS.messageMax * 2,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.releaseNote",
                "Use only when moving the report to `awaiting_release`. The reporter sees this reply immediately, and the resolution email quotes it.",
              ),
            }),
          ),
          message: t.Optional(
            t.String({
              maxLength: BUG_REPORT_LIMITS.messageMax * 2,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.message",
                "Only with a move into `not_a_bug`: a reply the reporter sees in the conversation and the email carries.",
              ),
            }),
          ),
          duplicateOf: t.Optional(
            t.String({
              maxLength: 30,
              description: docText(
                "openapi.bugReports.triageAReportAdmin.duplicateOf",
                "Required by a move into `duplicate`, and only with it: the number of the report this one repeats (with or without a leading `#`). A 400 when there is no such report, or when it is this one or one of its duplicates. The link is kept to the root of that report.",
              ),
            }),
          ),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.recordAnOutcomeAdmin.summary",
            "Record an outcome (operator)",
          ),
          docText(
            "openapi.bugReports.recordAnOutcomeAdmin.description",
            "The same move into `status` as the PATCH, with `expectedStatus` required, so an outcome chosen on a stale screen never undoes another operator's. `duplicateOf`, `message` and `releaseNote` follow the PATCH's rules.",
          ),
        ),
        ...expectedStatusDoc(),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.triageAReportAdmin.response",
              "Returns the updated report. When the report moves to `resolved`, `duplicate` or `not_a_bug`, `notice` indicates whether the email was `sent`, `skipped` (mail is off here, or they left the organization), `opted_out` (the reporter does not have these emails on) or `failed`. The update is saved in every case.",
            ),
            TriageAnswer,
          ),
        }),
      },
      response: {
        ...errors(400, 401, 403, 404, 422, 503),
        409: TriageConflict,
      },
    },
  )
  .post(
    "/:id/issue",
    async ({ params, body, set }) => {
      try {
        const result = await createTrackerIssue(params.id, body);
        return result ?? notFound(set);
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      params: IdParams,
      body: t.Object(
        {
          destinationId: t.String(),
          title: t.String({ maxLength: 1000 }),
          body: t.String({ maxLength: 40000 }),
          confirmReviewed: t.Boolean({
            description: docText(
              "openapi.bugReports.createATrackerIssueFromA.confirmReviewed",
              "Send `confirmReviewed: true` after reviewing the title and body. Remove the reporter's email address from the text before submitting.",
            ),
          }),
          revision: t.String({
            maxLength: 40,
            description: docText(
              "openapi.bugReports.createATrackerIssueFromA.revision",
              "Use the revision returned when reading the tracker destination. It must still match the destination when the issue is created.",
            ),
          }),
        },
        { additionalProperties: false },
      ),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.createATrackerIssueFromA.summary",
            "Create a tracker issue from a report (operator)",
          ),
          docText(
            "openapi.bugReports.createATrackerIssueFromA.description",
            "Creates a tracker issue using only the title and body supplied by the operator and records its link on the report. After an uncertain tracker response, a retry checks for the issue before posting again.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.issue",
              "The link of the tracker issue.",
            ),
            t.Object({ issueUrl: t.String() }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 409, 422, 423, 502, 503),
    },
  );

const DestinationKindSchema = t.Union([
  t.Literal("email"),
  t.Literal("webhook"),
  t.Literal("tracker"),
]);

const DestinationFields = {
  name: t.Optional(t.String({ maxLength: 500 })),
  enabled: t.Optional(t.Boolean()),
  addresses: t.Optional(
    t.Array(t.String({ maxLength: 320 }), { maxItems: 50 }),
  ),
  url: t.Optional(t.String({ maxLength: 4000 })),
  rotateSecret: t.Optional(t.Boolean()),
  provider: t.Optional(t.Union([t.Literal("forgejo"), t.Literal("github")])),
  apiUrl: t.Optional(t.String({ maxLength: 4000 })),
  repo: t.Optional(t.String({ maxLength: 300 })),
  token: t.Optional(t.String({ maxLength: 1000 })),
};

// translate('errors.bugReportDestination.addresses', 'List between 1 and 20 valid email addresses')
// translate('errors.bugReportDestination.url', 'The webhook URL must be an http(s) URL')
// translate('errors.bugReportDestination.provider', 'Choose Forgejo or GitHub')
// translate('errors.bugReportDestination.apiUrl', 'The Forgejo API URL is required (for example https://git.example.com/api/v1)')
// translate('errors.bugReportDestination.repo', 'The repository must be owner/name')
// translate('errors.bugReportDestination.token', 'The tracker token is required')
// translate('errors.bugReportDestination.tokenForNewUrl', 'Type the token again to point the destination at another API URL')
// translate('errors.bugReportDestination.name', 'Give the destination a name of up to 100 characters')
// translate('errors.bugReportDestination.kind', 'Choose email, webhook or tracker')
// translate('errors.bugReportDestination.trackerNotFound', 'Tracker destination not found')
// translate('errors.bugReportDestination.issueInFlight', 'An issue is being created for this report right now. Wait a few seconds and look again')
// translate('errors.bugReportDestination.trackerUnknown', 'The tracker did not say whether it created the issue ({{detail}}). Create it again to look it up there before anything is sent twice')
// translate('errors.bugReportDestination.trackerLookup', 'Could not check the tracker for the earlier attempt ({{detail}}). Nothing was sent, try again')
// translate('errors.bugReportDestination.attemptElsewhere', 'An earlier attempt whose outcome is unknown went to another repository than this destination points at now. Point it back to look that attempt up, or paste the link of the issue if it was created')
// translate('errors.bugReportDestination.confirm', 'Confirm that you reviewed the issue text before creating it')
// translate('errors.bugReportDestination.title', 'The issue needs a title of up to 200 characters')
// translate('errors.bugReportDestination.body', 'The issue body is too long')
// translate('errors.bugReportDestination.reporterEmail', "The issue still carries the reporter's email. Remove it first")
// translate('errors.bugReportDestination.trackerFailed', 'The tracker refused the issue: {{detail}}')
// translate('errors.bugReportDestination.trackerUnreachable', 'Could not read the tracker repository: {{detail}}')
// translate('errors.bugReportDestination.issueExists', 'This report already has an issue: {{url}}')
// translate('errors.bugReportDestination.changed', 'The tracker destination changed since you checked it. Check where the issue goes and review the text again')

// NOTE: the destinations (template #508), configured on /admin/bug-reports/destinations. The instance
// operator only, and gone with BUG_REPORTS_ENABLED=false like the rest.
export const bugReportDestinationsController = new Elysia({
  prefix: "/admin/bug-report-destinations",
  tags: ["Bug reports"],
})
  .use(disabledGuard)
  .use(authPlugin)
  .guard({ requireOperator: true })
  .get("/", async () => ({ destinations: await listDestinations() }), {
    detail: {
      ...sessionDoc(
        docText(
          "openapi.bugReports.listTheReportDestinationsAdmin.summary",
          "List the report destinations (operator)",
        ),
        docText(
          "openapi.bugReports.listTheReportDestinationsAdmin.description",
          "Email and webhook destinations get every new report. A tracker destination acts only through POST /admin/bug-reports/:id/issue. Neither the webhook secret (null here, answered by the create, a rotation and GET /:id/secret) nor a tracker token (`tokenSet`) is included.",
        ),
      ),
      ...successResponses({
        200: jsonResponse(
          docText(
            "openapi.bugReports.success.destinations",
            "The destinations, without their secrets.",
          ),
          t.Object({ destinations: t.Array(BugReportDestinationSchema) }),
        ),
      }),
    },
    response: errors(401, 403, 404, 503),
  })
  .post(
    "/",
    async ({ body, set }) => {
      try {
        set.status = 201;
        return { destination: await createDestination(body) };
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      body: t.Object(
        { kind: DestinationKindSchema, ...DestinationFields },
        { additionalProperties: false },
      ),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.addAReportDestinationAdmin.summary",
            "Add a report destination (operator)",
          ),
          docText(
            "openapi.bugReports.addAReportDestinationAdmin.description",
            "`email`: `addresses` (1 to 20). `webhook`: `url`, and the signing secret is generated. `tracker`: `provider` (forgejo or github), `apiUrl` (required for Forgejo, defaults to GitHub's), `repo` (owner/name) and `token`.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.bugReports.success.destinationCreated",
              "The new destination, with the webhook's generated `secret`.",
            ),
            t.Object({ destination: BugReportDestinationSchema }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 422, 503),
    },
  )
  .patch(
    "/:id",
    async ({ params, body, set }) => {
      try {
        const destination = await updateDestination(params.id, body);
        return destination ? { destination } : destinationNotFound(set);
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object(DestinationFields, { additionalProperties: false }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.changeAReportDestinationAdmin.summary",
            "Change a report destination (operator)",
          ),
          docText(
            "openapi.bugReports.changeAReportDestinationAdmin.description",
            "Fields left out keep their value, and a tracker token left out or empty keeps the stored one. `rotateSecret: true` generates a new webhook secret.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.destinationUpdated",
              "The destination after the change. The webhook `secret` comes only when it was rotated.",
            ),
            t.Object({ destination: BugReportDestinationSchema }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 422, 503),
    },
  )
  .delete(
    "/:id",
    async ({ params, set }) =>
      (await deleteDestination(params.id))
        ? { deleted: true as const }
        : destinationNotFound(set),
    {
      params: t.Object({ id: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.deleteAReportDestinationAdmin.summary",
            "Delete a report destination (operator)",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.destinationDeleted",
              "The destination was deleted.",
            ),
            t.Object({ deleted: t.Literal(true) }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/:id/test",
    async ({ params, set }) => {
      const result = await testDestination(params.id);
      return result ?? destinationNotFound(set);
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.testAReportDestinationAdmin.summary",
            "Test a report destination (operator)",
          ),
          docText(
            "openapi.bugReports.testAReportDestinationAdmin.description",
            "Sends a test email or a signed `bug_report.test` webhook call. For a tracker, reads the repository and says whether it is public. Answers `{ ok, detail }`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.tested",
              "The result of the test. `sent` comes for an email destination and `public` for a tracker.",
            ),
            t.Object({
              ok: t.Boolean(),
              detail: t.String(),
              sent: t.Optional(count),
              public: t.Optional(t.Boolean()),
            }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id/secret",
    async ({ params, set }) => {
      const secret = await revealWebhookSecret(params.id);
      return secret === null ? destinationNotFound(set) : { secret };
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.readAWebhookDestinationSSigning.summary",
            "Read a webhook destination's signing secret (operator)",
          ),
          docText(
            "openapi.bugReports.readAWebhookDestinationSSigning.description",
            "The list and every save other than the create and a rotation answer the secret as null, and the Admin screen reads it here when the operator asks for it. Not exposed over MCP.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.bugReports.success.secret", "The signing secret."),
            t.Object({ secret: t.String() }),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/:id/tracker",
    async ({ params, set }) => {
      try {
        return await trackerInfo(params.id);
      } catch (error) {
        return failure(set, error);
      }
    },
    {
      params: t.Object({ id: t.String() }),
      detail: {
        ...sessionDoc(
          docText(
            "openapi.bugReports.readATrackerDestinationSRepository.summary",
            "Read a tracker destination's repository (operator)",
          ),
          docText(
            "openapi.bugReports.readATrackerDestinationSRepository.description",
            "Which repository an issue would go to and whether it is public, read from the tracker, before anything is created.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.bugReports.success.tracker",
              "The repository, with the `revision` of the destination it was read for.",
            ),
            t.Object({
              destinationId: t.String(),
              provider: literalUnion(["github", "forgejo"]),
              repo: t.String(),
              public: t.Boolean(),
              revision: t.String(),
            }),
          ),
        }),
      },
      response: errors(400, 401, 403, 404, 502, 503),
    },
  );
