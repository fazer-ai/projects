import { Type } from "@sinclair/typebox";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import {
  EXPORT_SCOPES,
  getExport,
  listExports,
  startExport,
} from "@/api/features/portability/exports.service";
import {
  getPersonalExportRequests,
  requestPersonalExports,
} from "@/api/features/portability/personal-export-requests";
import config from "@/config";
import { literalUnion } from "@/shared/literal-union";
import { EXPORTS_PAGE_SIZE, PAGE_SIZE_MAX } from "@/shared/page-limits";

// NOTE: fazer-ai/projects#677 (docs/portability.md 10.3). The exports over the same service as
// `/api/v1/exports`. The organization's export needs the admin view (a key with `admin` whose owner is
// an owner or admin), the personal one `write`. The download address is the REST route, which the
// agent's client opens with its own credential and which redirects to a link of five minutes.

const EXPORT_NOTE =
  "status goes PENDING, RUNNING, then READY (or FAILED with error, or CANCELED). A READY export has downloadUrl until expiresAt, seven days after it finished: the app's download route, which an API key opens with Authorization: Bearer (it redirects to the file) and an OAuth client cannot (the person downloads it on the export page). The zip holds manifest.json, schema.json, data/<entity>.jsonl (one JSON object per line, validated by schema.json), csv/<entity>.csv, the attachments and the project icons.";

// NOTE: The app's route made absolute.
const absolute = <T extends { downloadUrl: string | null }>(view: T): T => ({
  ...view,
  downloadUrl: view.downloadUrl?.startsWith("/")
    ? `${config.publicUrl.replace(/\/+$/, "")}${view.downloadUrl}`
    : view.downloadUrl,
});

const ExportIdArg = Type.String({
  minLength: 1,
  maxLength: 30,
  description: "The export's id, as export_start or exports_list returned it.",
});

const EXPORT_START = defineTool({
  name: "export_start",
  description: `Asks for an export, built in the background: { export, created }. scope organization exports every shared project of the organization (private ones included, never anyone's Pessoal), its workflows, labels and shared saved views, and needs the admin scope with an owner or admin behind the key; scope personal exports your owner's own Pessoal and saved views. includeAttachments (default true) copies the original files. Asking again while one of the same scope is still running answers that one (created false). The person behind the credential gets an e-mail when it is ready. Poll export_get. ${EXPORT_NOTE}`,
  mode: "write",
  scope: (args) => (args.scope === "organization" ? "admin" : "write"),
  input: Type.Object(
    {
      scope: Object.assign(literalUnion(EXPORT_SCOPES), {
        description: "organization or personal.",
      }),
      includeAttachments: Type.Optional(
        Type.Boolean({
          description: "Copy the original files (default true).",
        }),
      ),
    },
    { additionalProperties: false },
  ),
  handler: async (args, context) => {
    const result = await startExport(
      context.principal,
      { scope: args.scope, includeAttachments: args.includeAttachments },
      {
        client: writeClient(context),
        afterCommit: (work) => context.afterCommit.push(work),
      },
    );
    return { export: absolute(result.export), created: result.created };
  },
});

const EXPORTS_LIST = defineTool({
  name: "exports_list",
  description: `The exports you may open, newest first, by page number: { data, total, page, pageSize, totalPages }. pageSize is ${EXPORTS_PAGE_SIZE} by default and at most ${PAGE_SIZE_MAX} (a larger one is unprocessable, and the message names the ceiling), and a page past the last one answers the last page. scope (organization or personal) keeps one scope, and expired false leaves out the expired ones. Your owner's personal ones with the write scope, and the organization's with the admin scope (the scope that starts each, so a key that may start one may poll it; a read-only key sees none). ${EXPORT_NOTE}`,
  mode: "read",
  scope: () => null,
  input: Type.Object(
    {
      page: Type.Optional(
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      ),
      pageSize: Type.Optional(
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      ),
      scope: Type.Optional(
        Object.assign(literalUnion(EXPORT_SCOPES), {
          description: "organization or personal.",
        }),
      ),
      expired: Type.Optional(
        Type.Boolean({
          description: "false leaves out the expired exports (default true).",
        }),
      ),
    },
    { additionalProperties: false },
  ),
  handler: async (args, { principal }) => {
    const page = await listExports(principal, {
      forAgent: true,
      page: args.page,
      pageSize: args.pageSize,
      scope: args.scope,
      expired: args.expired,
    });
    return { ...page, data: page.data.map(absolute) };
  },
});

const EXPORT_GET = defineTool({
  name: "export_get",
  description: `One export's state, for a key that may start the same export (write for a personal one, admin for the organization's). Someone else's personal export, or one this key may not start, is not_found. ${EXPORT_NOTE}`,
  mode: "read",
  scope: () => null,
  input: Type.Object(
    { exportId: ExportIdArg },
    { additionalProperties: false },
  ),
  handler: async (args, { principal }) =>
    absolute(await getExport(principal, args.exportId, { forAgent: true })),
});

// NOTE: fazer-ai/projects#979 (docs/portability.md 3.7). The organization's export holds no one's
// Pessoal, so an owner or admin asks the members to export their own, as the export page's button.
const PERSONAL_REQUEST_NOTE =
  "canRequest and nextRequestAt (when the 24 hours since the last request end, null when one can go now), recipients (how many people a request sent now reaches: the organization's active humans, you included, never an agent), and last, the newest request or null: createdAt, reason (manual, or deletion when the organization's deletion was scheduled, with deletionDueAt), requestedBy, asked (the active humans now, whoever asked included) and exported (how many of them finished an export of their own Pessoal after it). Counts only: nothing says who did or did not export.";

const PERSONAL_EXPORT_REQUEST_GET = defineTool({
  name: "personal_export_request_get",
  description: `Where the request for the members to export their own Pessoal stands, for an owner or admin with the admin scope: { canRequest, nextRequestAt, recipients, last }. ${PERSONAL_REQUEST_NOTE}`,
  mode: "read",
  scope: "admin",
  input: Type.Object({}, { additionalProperties: false }),
  handler: async (_args, { principal }) => getPersonalExportRequests(principal),
});

const PERSONAL_EXPORT_REQUEST_SEND = defineTool({
  name: "personal_export_request_send",
  description: `Asks every active person of the organization, you included (never an agent) to export their own Pessoal, which the organization's export never holds: each gets an Inbox notification and an e-mail with a link to the export page, Meu Pessoal chosen. Needs the admin scope with an owner or admin behind the key. One request per 24 hours: another one sooner is a conflict with nextRequestAt. Answers the new state: ${PERSONAL_REQUEST_NOTE}`,
  mode: "write",
  scope: "admin",
  // NOTE: Codex r4 on #982. It e-mails every member and the next one waits 24 hours, as the page's
  // confirmation says.
  requiresConfirm: {
    undo: "this cannot be undone: the notifications and e-mails go out, and another request waits 24 hours.",
  },
  input: Type.Object({}, { additionalProperties: false }),
  handler: async (_args, context) =>
    requestPersonalExports(context.principal, {
      client: writeClient(context),
    }),
});

export const EXPORT_TOOLS = [
  EXPORT_START,
  EXPORTS_LIST,
  EXPORT_GET,
  PERSONAL_EXPORT_REQUEST_GET,
  PERSONAL_EXPORT_REQUEST_SEND,
];
