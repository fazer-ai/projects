import { type TSchema, Type } from "@sinclair/typebox";
import {
  BUG_REPORT_DENSITIES,
  BUG_REPORT_DISPLAY_MODES,
  BUG_REPORT_HTTP_METHODS,
  BUG_REPORT_IMAGE_TYPES,
  BUG_REPORT_LIMITS,
  BUG_REPORT_REQUEST_FAILURES,
  BUG_REPORT_RESOLVED_THEMES,
  BUG_REPORT_STATUSES,
  BUG_REPORT_THEME_CHOICES,
} from "@/api/features/bug-reports/bug-reports.limits";
import { retractReportNoticesOf } from "@/api/features/bug-reports/bug-reports.notices";
import { reportingParty } from "@/api/features/bug-reports/bug-reports.reporter";
import {
  type BugReportContext,
  BugReportError,
  type BugReportOrigin,
  createReport,
  deleteMyReport,
  getMyReport,
  getReportForAdmin,
  listMyReports,
  listReportsForAdmin,
  postReporterMessage,
  previewMessage,
  previewReport,
  readMyReportWithMessages,
  readReportForAdminWithMessages,
  reporterMailRefusal,
  storeAdminMessage,
  storeReportUpdateForAdmin,
} from "@/api/features/bug-reports/bug-reports.service";
import {
  createDestination,
  createTrackerIssue,
  type DestinationInput,
  type DestinationView,
  deleteDestination,
  dispatchNewReport,
  listDeliveries,
  listDestinations,
  testDestination,
  trackerInfo,
  updateDestination,
} from "@/api/features/bug-reports/destinations.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import { IdArg, toolId } from "@/api/features/mcp/tools/args";
import {
  defineTool,
  type McpRefusal,
  McpToolError,
  writeClient,
} from "@/api/features/mcp/tools/define";
import type { Principal } from "@/api/lib/auth";
import { inBackground } from "@/api/lib/background";
import { translate } from "@/api/lib/i18n";
import config from "@/config";
import { literalUnion } from "@/shared/literal-union";
import {
  ADMIN_BUG_REPORTS_PAGE_SIZE,
  PAGE_SIZE_MAX,
} from "@/shared/page-limits";

// NOTE: the MCP side of bug reports (fazer-ai/projects#654, docs/bug-reports.md), ported from the
// template's #506 onto this server's tool contract. Same service as the REST routes. There is no
// implicit context for an agent: what is stored is what it passed in the arguments, plus the server
// fields the preview lists. A create or a reply without `confirm: true` is the preview and stores
// nothing, so an agent (and the person watching it) sees the exact record before it exists; this is
// the template's contract, not this server's `requiresConfirm` gate, which would refuse the preview.
// The report is the agent's owner's, filed in the key's organization, and names the agent as its MCP
// client. The operator's tools (the inbox, the triage, the destinations) are listed only for a key
// or an OAuth grant given the instance operator's tools (`operatorOnly`), like the suspension's.

const enabled = () => config.bugReports.enabled;

const strict = <T extends Parameters<typeof Type.Object>[0]>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

const ContextArg = strict({
  route: Type.Optional(Type.String({ maxLength: BUG_REPORT_LIMITS.routeMax })),
  appVersion: Type.Optional(
    Type.String({ maxLength: BUG_REPORT_LIMITS.appVersionMax }),
  ),
  locale: Type.Optional(
    Type.String({ maxLength: BUG_REPORT_LIMITS.localeMax }),
  ),
  theme: Type.Optional(
    strict({
      choice: literalUnion(BUG_REPORT_THEME_CHOICES),
      resolved: literalUnion(BUG_REPORT_RESOLVED_THEMES),
    }),
  ),
  density: Type.Optional(literalUnion(BUG_REPORT_DENSITIES)),
  viewport: Type.Optional(
    strict({
      width: Type.Integer({
        minimum: 0,
        maximum: BUG_REPORT_LIMITS.viewportMax,
      }),
      height: Type.Integer({
        minimum: 0,
        maximum: BUG_REPORT_LIMITS.viewportMax,
      }),
      pixelRatio: Type.Number({
        exclusiveMinimum: 0,
        maximum: BUG_REPORT_LIMITS.pixelRatioMax,
      }),
    }),
  ),
  displayMode: Type.Optional(literalUnion(BUG_REPORT_DISPLAY_MODES)),
  browser: Type.Optional(
    Type.String({ maxLength: BUG_REPORT_LIMITS.browserMax }),
  ),
  timezone: Type.Optional(
    Type.String({ maxLength: BUG_REPORT_LIMITS.timezoneMax }),
  ),
  errors: Type.Optional(
    Type.Array(
      strict({
        message: Type.String({ maxLength: BUG_REPORT_LIMITS.errorMessageMax }),
        stack: Type.Optional(
          Type.Array(
            Type.String({ maxLength: BUG_REPORT_LIMITS.errorStackLineMax }),
            { maxItems: BUG_REPORT_LIMITS.errorStackLinesMax },
          ),
        ),
        at: Type.Optional(
          Type.String({ maxLength: BUG_REPORT_LIMITS.timestampMax }),
        ),
        eventId: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: BUG_REPORT_LIMITS.errorEventIdMax,
          }),
        ),
      }),
      { maxItems: BUG_REPORT_LIMITS.contextErrorsMax },
    ),
  ),
  requests: Type.Optional(
    Type.Array(
      strict({
        method: literalUnion(BUG_REPORT_HTTP_METHODS),
        route: Type.String({
          minLength: 1,
          maxLength: BUG_REPORT_LIMITS.routeMax,
        }),
        status: Type.Optional(Type.Integer({ minimum: 100, maximum: 599 })),
        failure: Type.Optional(literalUnion(BUG_REPORT_REQUEST_FAILURES)),
        id: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: BUG_REPORT_LIMITS.requestIdMax,
          }),
        ),
        at: Type.Optional(
          Type.String({ maxLength: BUG_REPORT_LIMITS.timestampMax }),
        ),
      }),
      { maxItems: BUG_REPORT_LIMITS.contextRequestsMax },
    ),
  ),
  requestIds: Type.Optional(
    Type.Array(
      strict({
        id: Type.String({
          minLength: 1,
          maxLength: BUG_REPORT_LIMITS.requestIdMax,
        }),
        status: Type.Optional(Type.Integer({ minimum: 0, maximum: 999 })),
        path: Type.Optional(
          Type.String({ maxLength: BUG_REPORT_LIMITS.requestPathMax }),
        ),
        at: Type.Optional(
          Type.String({ maxLength: BUG_REPORT_LIMITS.timestampMax }),
        ),
      }),
      { maxItems: BUG_REPORT_LIMITS.contextRequestIdsMax },
    ),
  ),
});

const AttachmentsArg = Type.Array(
  strict({
    filename: Type.String({ maxLength: 1000 }),
    contentType: literalUnion(BUG_REPORT_IMAGE_TYPES),
    data: Type.String({ description: "The image, base64." }),
  }),
  { maxItems: BUG_REPORT_LIMITS.attachmentsMax },
);

const ConfirmArg = (what: string): TSchema =>
  Type.Optional(
    Type.Boolean({
      description: `true stores ${what}. Left out, nothing is stored and the result is the preview.`,
    }),
  );

const imagesNote = `Images go in \`attachments\` (base64, PNG, JPEG, WebP or GIF, at most ${BUG_REPORT_LIMITS.attachmentsMax}, ${BUG_REPORT_LIMITS.attachmentBytesMax / (1024 * 1024)} MB each), as in bug_report_create. A reply may be images only, with an empty body.`;

function reportNotFound(): never {
  throw new McpToolError(
    "not_found",
    translate("errors.bugReport.notFound", "Report not found"),
  );
}

function destinationNotFound(): never {
  throw new McpToolError(
    "not_found",
    translate("errors.bugReportDestination.notFound", "Destination not found"),
  );
}

function idText(raw: string | number): string {
  const id = toolId(raw);
  return id === null ? "0" : id.toString();
}

// NOTE: the agent the call comes through is the report's MCP client: its id and its name, as the
// preview shows them.
function mcpOrigin(principal: Principal): BugReportOrigin {
  return {
    source: "mcp",
    clientId: `agent:${principal.user.id}`,
    clientName: principal.user.name ?? principal.user.handle,
  };
}

// NOTE: a refusal of the service, with the same translated sentence REST answers.
export const bugReportRefusal: McpRefusal = (error) =>
  error instanceof BugReportError
    ? {
        status: error.status,
        // biome-ignore lint/plugin/no-dynamic-translate-key: extracted via magic comments in bug-reports.controller.ts
        error: translate(error.key, error.defaultMessage, error.values),
      }
    : null;

const BUG_REPORT_LIST_MINE = defineTool({
  name: "bug_report_list_mine",
  description:
    "List the problems the person this key acts for has reported in this organization, newest first, 20 at a time, each with everything that was sent and its current status. `hasMore` says there are older ones: pass the id of the last report listed as `before` to get them.",
  mode: "read",
  scope: "read",
  enabled,
  input: Type.Object({
    before: Type.Optional(IdArg("The id of the last report already listed.")),
  }),
  handler: async (args, { principal }) =>
    listMyReports(visibilityUserIdOf(principal), {
      before: args.before === undefined ? undefined : idText(args.before),
    }),
});

const BUG_REPORT_GET = defineTool({
  name: "bug_report_get",
  description:
    "Read one report of the person this key acts for, with everything that was sent and its conversation with the team (`messages`, oldest first). Reading here does not clear the new-reply marker the person sees in the app.",
  mode: "read",
  scope: "read",
  enabled,
  input: Type.Object({ id: IdArg("The report's id.") }),
  handler: async (args, { principal }) =>
    (await readMyReportWithMessages(
      visibilityUserIdOf(principal),
      idText(args.id),
    )) ?? reportNotFound(),
});

const createDescription = () =>
  `Report a problem with ${config.appName} to the operator of this instance. The report lands in the operator's list of reports in the Admin, filed in this key's organization, and the operator may also have set destinations that receive every new report as stored (an email list, a signed webhook). Nothing goes to a public issue tracker unless the operator writes and approves the issue.

Without \`confirm: true\` NOTHING is stored: the result is the exact record that would be stored (\`preview: true\`). Show it to the person you act for, then call again with the same arguments and \`confirm: true\` to store it. The stored record is returned and is equal to the preview except for \`id\` and the time. A preview is never recorded, so an \`idempotencyKey\` on it is ignored: pass one on the stored call.

Every field of a stored report:
- \`description\`: the text you pass (required, trimmed, at most ${BUG_REPORT_LIMITS.descriptionMax} characters).
- \`context\`: only the keys you pass, as you pass them: \`route\` (the route pattern, like "/settings/profile", never a path with ids), \`appVersion\`, \`locale\`, \`theme\` ({choice: "auto" | "light" | "dark", resolved: "light" | "dark"}), \`density\` ("compact" | "comfortable"), \`viewport\` ({width, height, pixelRatio}), \`displayMode\` ("standalone" | "browser"), \`browser\`, \`timezone\`, \`errors\` ([{message, stack (up to ${BUG_REPORT_LIMITS.errorStackLinesMax} lines), at, eventId}]), \`requests\` (failed API requests: [{method, route (the API route pattern, never the path), status, failure ("no_response" | "timeout"), id (the x-request-id), at}]), \`requestIds\` (the older shape: [{id, status, path, at}]). Nothing is captured implicitly.
- \`attachments\`: the images you pass (base64, PNG, JPEG, WebP or GIF, at most ${BUG_REPORT_LIMITS.attachmentsMax}, ${BUG_REPORT_LIMITS.attachmentBytesMax / (1024 * 1024)} MB each), stored with filename, type, size and sha256.
- \`server\`, added by the server: \`reporter\` (id, email and name of the person this key's agent belongs to), \`organization\` (id, slug and name of this key's organization), \`source\` ("mcp"), \`mcpClient\` (id and name of this agent), \`status\` ("new") and \`createdAt\`.
The connection's IP address and user agent are not stored.

Limits: ${BUG_REPORT_LIMITS.perPersonPerHour} reports per hour per person and ${BUG_REPORT_LIMITS.perMcpClientPerHour} per agent, in this organization. Sending the same report again within ${BUG_REPORT_LIMITS.dedupWindowMs / 60000} minutes returns the stored one (\`deduplicated: true\`) instead of a copy.`;

const BUG_REPORT_CREATE = defineTool({
  name: "bug_report_create",
  description: createDescription(),
  mode: "write",
  scope: "write",
  // NOTE: a stored report goes to every email and webhook destination.
  openWorld: true,
  enabled,
  input: Type.Object({
    description: Type.String({
      maxLength: BUG_REPORT_LIMITS.descriptionMax * 2,
    }),
    context: Type.Optional(ContextArg),
    attachments: Type.Optional(AttachmentsArg),
    confirm: ConfirmArg("the report"),
  }),
  previewSwitch: true,
  handler: async (args, context) => {
    const { principal } = context;
    const input = {
      description: args.description,
      context: args.context as BugReportContext | undefined,
      attachments: args.attachments,
    };
    const origin = mcpOrigin(principal);
    // NOTE: a preview runs as a read, outside the ledger (`previewSwitch`), so it has no client.
    if (args.confirm !== true) {
      const { reporter, organization } = await reportingParty(principal);
      return {
        preview: true,
        stored: false,
        report: previewReport(reporter, organization, origin, input),
      };
    }
    const client = writeClient(context);
    const { reporter, organization } = await reportingParty(principal, client);
    const result = await createReport(reporter, organization, origin, input, {
      db: client,
    });
    if (!result.deduplicated) {
      context.afterCommit.push(() => dispatchNewReport(result.report.id));
    }
    return result;
  },
});

const BUG_REPORT_REPLY = defineTool({
  name: "bug_report_reply",
  description: `Answer the team on a report of the person this key acts for. The reply is stored in the report's conversation, which the operator reads in the Admin, marked as new. Without \`confirm: true\` nothing is stored: the result is the reply exactly as it would be stored (\`preview: true\`). Show it to the person you act for, then call again with \`confirm: true\`. At most ${BUG_REPORT_LIMITS.messageMax} characters, ${BUG_REPORT_LIMITS.messagesPerPersonPerHour} replies per hour per person. ${imagesNote}`,
  mode: "write",
  scope: "write",
  enabled,
  input: Type.Object({
    id: IdArg("The report's id."),
    body: Type.String({ maxLength: BUG_REPORT_LIMITS.messageMax * 2 }),
    attachments: Type.Optional(AttachmentsArg),
    confirm: ConfirmArg("the reply"),
  }),
  previewSwitch: true,
  handler: async (args, context) => {
    const { principal } = context;
    const personId = visibilityUserIdOf(principal);
    const id = idText(args.id);
    const input = { body: args.body, attachments: args.attachments };
    if (args.confirm !== true) {
      const report = await getMyReport(personId, id);
      if (!report) reportNotFound();
      return {
        preview: true,
        stored: false,
        message: {
          role: "reporter",
          author: { name: report.server.reporter.name },
          ...previewMessage(input),
        },
      };
    }
    const message = await postReporterMessage(
      personId,
      id,
      input,
      writeClient(context),
    );
    return message ? { message } : reportNotFound();
  },
});

const BUG_REPORT_DELETE = defineTool({
  name: "bug_report_delete",
  description:
    "Delete, for good, one report of the person this key acts for, with its images and its conversation.",
  mode: "write",
  scope: "write",
  // NOTE: fazer-ai/projects#1103. The duplicates of the report may be of other organizations.
  instanceWide: true,
  enabled,
  requiresConfirm: { undo: "Nothing brings a deleted report back." },
  input: Type.Object({ id: IdArg("The report's id.") }),
  handler: async (args, context) => {
    const id = idText(args.id);
    const deleted = await deleteMyReport(
      visibilityUserIdOf(context.principal),
      id,
      writeClient(context),
    );
    if (!deleted) return reportNotFound();
    context.afterCommit.push(deleted);
    // NOTE: fazer-ai/projects#1251. The operators' notices of it go once the delete commits.
    context.afterCommit.push(() =>
      inBackground(() => retractReportNoticesOf(id)),
    );
    return { deleted: true };
  },
});

const BUG_REPORT_ADMIN_LIST = defineTool({
  name: "bug_report_admin_list",
  description: `Instance operator only. The reports of every organization of this instance (the operator's list of reports), newest first, by page number: \`{ reports, total, page, pageSize, totalPages, counts, newReplies }\` (\`counts\` per status and \`newReplies\` within the organization filter). \`pageSize\` is ${ADMIN_BUG_REPORTS_PAGE_SIZE} by default and at most ${PAGE_SIZE_MAX} (a larger one is unprocessable, and the message names the ceiling). A page past the last one answers the last page. Filtered by status when given, by \`organizationId\` to one organization's reports, with open: true to the reports still waiting on an outcome (new, triaged and accepted), with newReply: true to the reports whose reporter wrote since the operator last opened them, with q to the report of that number (with or without a leading \`#\`) or the reports whose description holds the text, and with candidatesFor (a report's number) to the reports it may be marked a duplicate of: every other report, without its own duplicates, those closed as not a bug and those that follow one closed so. Each report names its organization in \`server.organization\`. Same as GET /api/admin/bug-reports.`,
  mode: "read",
  scope: "admin",
  operatorOnly: true,
  enabled,
  input: Type.Object({
    status: Type.Optional(literalUnion(BUG_REPORT_STATUSES)),
    open: Type.Optional(Type.Boolean()),
    newReply: Type.Optional(Type.Boolean()),
    q: Type.Optional(Type.String({ maxLength: 200 })),
    candidatesFor: Type.Optional(Type.String({ maxLength: 30 })),
    organizationId: Type.Optional(IdArg("Only this organization's reports.")),
    page: Type.Optional(
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ),
    pageSize: Type.Optional(
      Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    ),
  }),
  handler: async (args) =>
    listReportsForAdmin({
      status: args.status,
      open: args.open,
      newReply: args.newReply,
      q: args.q,
      candidatesFor: args.candidatesFor,
      organizationId:
        args.organizationId === undefined
          ? undefined
          : (toolId(args.organizationId) ?? -1n),
      page: args.page,
      pageSize: args.pageSize,
    }),
});

const BUG_REPORT_ADMIN_GET = defineTool({
  name: "bug_report_admin_get",
  description:
    "Instance operator only. Read one report, whatever organization it was filed in, with its triage fields (internal note, issue link, fixed-in version), `deliveries`, each attempt to hand it to a destination, and `messages`, the conversation with the reporter, oldest first. Reading here does not clear the operator's new-reply marker.",
  mode: "read",
  scope: "admin",
  operatorOnly: true,
  enabled,
  input: Type.Object({ id: IdArg("The report's id.") }),
  handler: async (args) => {
    const id = idText(args.id);
    const detail = await readReportForAdminWithMessages(id);
    if (!detail) reportNotFound();
    return {
      report: detail.report,
      deliveries: await listDeliveries(id),
      messages: detail.messages,
    };
  },
});

// NOTE: the answer goes out before the email does. fazer-ai/projects#1374: a reporter who turned these
// emails off is said so, unless this instance sends none to anyone.
function mcpNotice(stored: {
  email: unknown;
  optedOut: boolean;
}): "queued" | "skipped" | "opted_out" {
  if (!stored.email) return "skipped";
  return stored.optedOut ? "opted_out" : "queued";
}

const BUG_REPORT_ADMIN_REPLY = defineTool({
  name: "bug_report_admin_reply",
  description: `Instance operator only. Answer the reporter of a report. The reply is stored in the report's conversation, shown to the reporter in the app marked as new, put in their notifications, and emailed to them if they turned these emails on. It is never the internal note (that is bug_report_admin_update). Without \`confirm: true\` nothing is stored or sent: the result is the reply exactly as it would go (\`preview: true\`) and the address it would be emailed to (null when the reporter gets no email). With it, the reply is stored and \`notice\` is queued (the email goes out right after the reply is stored), skipped (mail off) or opted_out (the reporter does not have these emails on). The email says when the reply has images and links to the report. It never carries them. ${imagesNote}`,
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  openWorld: true,
  enabled,
  input: Type.Object({
    id: IdArg("The report's id."),
    body: Type.String({ maxLength: BUG_REPORT_LIMITS.messageMax * 2 }),
    attachments: Type.Optional(AttachmentsArg),
    confirm: ConfirmArg("the reply and emails it"),
  }),
  previewSwitch: true,
  handler: async (args, context) => {
    const { principal } = context;
    const id = idText(args.id);
    const input = { body: args.body, attachments: args.attachments };
    // NOTE: the operator is the agent's owner; the reply is theirs.
    const operatorId = visibilityUserIdOf(principal);
    if (args.confirm !== true) {
      const report = await getReportForAdmin(id);
      if (!report) reportNotFound();
      return {
        preview: true,
        stored: false,
        message: { role: "admin", ...previewMessage(input) },
        // NOTE: #1374. Null when the email would not go: the reporter turned these off, or left.
        emailTo: (await reporterMailRefusal(BigInt(report.id)))
          ? null
          : report.server.reporter.email,
      };
    }
    // NOTE: Codex r1 on #1015. The reply commits with the ledger's record, and the email goes once
    // that commit is done, so a retry with the same key replays the reply instead of storing a second.
    const stored = await storeAdminMessage(
      { id: operatorId },
      id,
      input,
      writeClient(context),
    );
    if (!stored) reportNotFound();
    const { email, optedOut } = stored;
    context.afterCommit.push(stored.announce);
    if (email && !optedOut) {
      context.afterCommit.push(() =>
        inBackground(async () => {
          await email();
        }),
      );
    }
    return { message: stored.message, notice: mcpNotice(stored) };
  },
});

const BUG_REPORT_ADMIN_UPDATE = defineTool({
  name: "bug_report_admin_update",
  description:
    'Instance operator only. Triage a report: status (new, triaged, accepted, duplicate, not_a_bug, awaiting_release, resolved), internal note (never shown to the reporter), issue link, fixed-in version. An empty string clears a text field. Moving a report into resolved emails the reporter, if they turned these emails on, "fixed in version X" when resolvedVersion names one and "resolved" otherwise. `notice` is queued (the email goes out right after the save), skipped (mail off) or opted_out (the reporter does not have these emails on). Moving it into awaiting_release ("fixed, awaiting the next version") records the running version. The first boot of a later version resolves it and sends that email. releaseNote, only with that move, is a reply the reporter sees now and that email quotes. Moving it into not_a_bug emails the reporter the same way, with `message` (only with that move) as a reply they also see. Moving it into duplicate needs `duplicateOf`, the number of the report it repeats: the reporter is emailed the same way, and resolving that original resolves the duplicate and emails its reporter too. Any other status drops the link, and reopening a report sends its duplicates back to triaged. With `expectedStatus`, the status you read, a report whose status is another by now is refused and not changed. Every status change also goes to the notifications of the reporter.',
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  openWorld: true,
  enabled,
  input: Type.Object({
    id: IdArg("The report's id."),
    status: Type.Optional(literalUnion(BUG_REPORT_STATUSES)),
    internalNote: Type.Optional(Type.String({ maxLength: 10000 })),
    issueUrl: Type.Optional(Type.String({ maxLength: 4000 })),
    resolvedVersion: Type.Optional(Type.String({ maxLength: 200 })),
    releaseNote: Type.Optional(
      Type.String({ maxLength: BUG_REPORT_LIMITS.messageMax * 2 }),
    ),
    message: Type.Optional(
      Type.String({ maxLength: BUG_REPORT_LIMITS.messageMax * 2 }),
    ),
    duplicateOf: Type.Optional(Type.String({ maxLength: 30 })),
    expectedStatus: Type.Optional(literalUnion(BUG_REPORT_STATUSES)),
  }),
  handler: async ({ id, ...patch }, context) => {
    const stored = await storeReportUpdateForAdmin(
      idText(id),
      patch,
      { id: visibilityUserIdOf(context.principal) },
      writeClient(context),
    );
    if (!stored) reportNotFound();
    const { finish, emails, optedOut } = stored;
    context.afterCommit.push(stored.announce);
    if (finish) {
      context.afterCommit.push(() =>
        inBackground(async () => {
          await finish();
        }),
      );
    }
    return {
      report: stored.report,
      notice: finish ? mcpNotice({ email: emails, optedOut }) : null,
    };
  },
});

const DestinationFields = {
  name: Type.Optional(Type.String({ maxLength: 100 })),
  enabled: Type.Optional(Type.Boolean()),
  addresses: Type.Optional(
    Type.Array(Type.String({ maxLength: 320 }), { maxItems: 20 }),
  ),
  url: Type.Optional(Type.String({ maxLength: 2000 })),
  rotateSecret: Type.Optional(Type.Boolean()),
  provider: Type.Optional(literalUnion(["forgejo", "github"] as const)),
  apiUrl: Type.Optional(
    Type.String({
      maxLength: 2000,
      description:
        "A tracker's API URL. Changing it is refused here: the stored token is only sent to the API it was saved for, and a new one is typed on the Admin screen.",
    }),
  ),
  repo: Type.Optional(Type.String({ maxLength: 300 })),
};

// NOTE: never a raw secret through MCP (docs/mcp.md): a tool argument or answer goes to the model
// provider and the client's logs. A tracker token is entered, and a webhook secret read, only on the
// Admin screen; here a webhook says `secretSet` and a tracker `tokenSet`.
// NOTE: Codex r5 and r7 on #1015. A webhook's URL, and a tracker's API URL, may carry a credential (a
// token in the path, the query or the userinfo), so over MCP each is named by its origin only, as no
// secret is ever sent: the full address is the Admin screen's.
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function mcpView(destination: DestinationView) {
  return {
    ...destination,
    webhook: destination.webhook
      ? { origin: originOf(destination.webhook.url), secretSet: true }
      : null,
    tracker: destination.tracker
      ? {
          ...destination.tracker,
          apiUrl: originOf(destination.tracker.apiUrl),
        }
      : null,
  };
}

const BUG_REPORT_DESTINATION_LIST = defineTool({
  name: "bug_report_destination_list",
  description:
    "Instance operator only. Where reports go besides the Admin's list: email destinations (a list of addresses) and webhook destinations (a signed POST) get every new report. Tracker destinations (Forgejo or GitHub) act only through bug_report_issue_create. Secrets never come through here: a webhook, and a tracker's API URL, are named by their origin only (a full URL may carry a credential) and its signing secret is shown on the Admin screen, with the full URL.",
  mode: "read",
  scope: "admin",
  operatorOnly: true,
  enabled,
  input: Type.Object({}),
  handler: async () => ({
    destinations: (await listDestinations()).map(mcpView),
  }),
});

const BUG_REPORT_DESTINATION_CREATE = defineTool({
  name: "bug_report_destination_create",
  description:
    "Instance operator only. Add a destination. kind email: addresses (1 to 20). kind webhook: url. The signing secret is generated and shown only on the Admin screen (Admin → Report destinations). A tracker needs an access token, so it is added on that screen, not here.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  enabled,
  input: Type.Object({
    kind: literalUnion(["email", "webhook"] as const),
    ...DestinationFields,
  }),
  handler: async (args, context) => ({
    destination: mcpView(
      await createDestination(args as DestinationInput, writeClient(context)),
    ),
  }),
});

const BUG_REPORT_DESTINATION_UPDATE = defineTool({
  name: "bug_report_destination_update",
  description:
    "Instance operator only. Change a destination. Fields left out keep their value, the tracker token included (it is changed only on the Admin screen). RotateSecret: true generates a new webhook secret, read on the Admin screen. Enabled: false stops it without deleting it.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  enabled,
  input: Type.Object({
    id: IdArg("The destination's id."),
    ...DestinationFields,
  }),
  handler: async ({ id, ...input }, context) => {
    const destination = await updateDestination(
      idText(id),
      input as DestinationInput,
      writeClient(context),
    );
    return destination
      ? { destination: mcpView(destination) }
      : destinationNotFound();
  },
});

const BUG_REPORT_DESTINATION_DELETE = defineTool({
  name: "bug_report_destination_delete",
  description:
    "Instance operator only. Delete a destination, with the record of its deliveries.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  enabled,
  requiresConfirm: {
    undo: "A deleted destination is gone with its deliveries. Adding it again makes a new one, with a new webhook secret.",
  },
  input: Type.Object({ id: IdArg("The destination's id.") }),
  handler: async ({ id }, context) =>
    (await deleteDestination(idText(id), writeClient(context)))
      ? { deleted: true }
      : destinationNotFound(),
});

const BUG_REPORT_DESTINATION_TEST = defineTool({
  name: "bug_report_destination_test",
  description:
    "Instance operator only. Test a destination: a test email, a signed bug_report.test webhook call, or, for a tracker, a read of the repository saying whether it is public. Returns { ok, detail }.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  openWorld: true,
  enabled,
  input: Type.Object({ id: IdArg("The destination's id.") }),
  // NOTE: Codex r1 on #1015. The test is network I/O and writes nothing: it runs before the ledger's
  // transaction opens (`stage`), so no connection is held while the email or the webhook call goes.
  stage: async ({ id }) => testDestination(idText(id)),
  handler: async (_args, { staged }) => staged ?? destinationNotFound(),
});

const BUG_REPORT_TRACKER_INFO = defineTool({
  name: "bug_report_tracker_info",
  description:
    "Instance operator only. Which repository a tracker destination creates issues in, and whether it is public, read from the tracker before anything is created. `revision` is what bug_report_issue_create names.",
  mode: "read",
  scope: "admin",
  operatorOnly: true,
  openWorld: true,
  enabled,
  input: Type.Object({ destinationId: IdArg("The destination's id.") }),
  handler: async ({ destinationId }) => trackerInfo(idText(destinationId)),
});

const BUG_REPORT_ISSUE_CREATE = defineTool({
  name: "bug_report_issue_create",
  description:
    "Instance operator only. Create an issue on a tracker destination from a report: the only way a report reaches a tracker. The issue carries only the title and body you pass, never the stored report (no context, no images, no reporter). Write them for whoever reads the repository, which may be public (see bug_report_tracker_info). Refused without confirmReviewed: true, when the text still carries the reporter's email, and when revision (from bug_report_tracker_info) no longer matches the destination. The issue link is recorded on the report.",
  mode: "write",
  scope: "admin",
  operatorOnly: true,
  instanceWide: true,
  openWorld: true,
  enabled,
  input: Type.Object({
    id: IdArg("The report's id."),
    destinationId: IdArg("The tracker destination's id."),
    title: Type.String({ maxLength: 200 }),
    body: Type.String({ maxLength: 20000 }),
    confirmReviewed: Type.Boolean(),
    revision: Type.String({ maxLength: 40 }),
  }),
  // NOTE: Codex r1 on #1015. The tracker call runs before the ledger's transaction opens (`stage`):
  // the creation keeps its own reservation on the report (a second call settles an earlier attempt
  // on the tracker before sending), and no connection is held while the tracker answers.
  stage: async ({ id, destinationId, ...input }) =>
    createTrackerIssue(idText(id), {
      ...input,
      destinationId: idText(destinationId),
    }),
  handler: async (_args, { staged }) => staged ?? reportNotFound(),
});

export const BUG_REPORT_TOOLS = [
  BUG_REPORT_LIST_MINE,
  BUG_REPORT_GET,
  BUG_REPORT_CREATE,
  BUG_REPORT_REPLY,
  BUG_REPORT_DELETE,
  BUG_REPORT_ADMIN_LIST,
  BUG_REPORT_ADMIN_GET,
  BUG_REPORT_ADMIN_REPLY,
  BUG_REPORT_ADMIN_UPDATE,
  BUG_REPORT_DESTINATION_LIST,
  BUG_REPORT_DESTINATION_CREATE,
  BUG_REPORT_DESTINATION_UPDATE,
  BUG_REPORT_DESTINATION_DELETE,
  BUG_REPORT_DESTINATION_TEST,
  BUG_REPORT_TRACKER_INFO,
  BUG_REPORT_ISSUE_CREATE,
];
