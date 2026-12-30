import { Elysia, t } from "elysia";
import {
  ExportSchema,
  PersonalExportRequestsSchema,
} from "@/api/features/portability/exports.schemas";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import { isMailEnabled } from "@/api/lib/mail";
import {
  binaryResponse,
  doc,
  docText,
  errors,
  fieldDescriptions,
  idempotencyKeyHeader,
  jsonResponse,
  pagedErrors,
  successResponses,
} from "@/api/lib/openapi";
import { PAGE_QUERY, pageQueryDocs } from "@/api/lib/page-query";
import { pageSchema } from "@/api/lib/page-schema";
import { literalUnion } from "@/shared/literal-union";
import { EXPORTS_PAGE_SIZE } from "@/shared/page-limits";
import {
  assertMayStart,
  cancelExport,
  downloadExport,
  EXPORT_SCOPES,
  ExportFinishedError,
  ExportForbiddenError,
  ExportNotFoundError,
  getExport,
  listExports,
  startExport,
} from "./exports.service";
import { exportBackend } from "./exports.storage";
import {
  assertMayRequestPersonalExports,
  getPersonalExportRequests,
  PersonalExportRequestCooldownError,
  PersonalExportRequestForbiddenError,
  PersonalExportRequestNobodyError,
  requestPersonalExports,
} from "./personal-export-requests";

// NOTE: fazer-ai/projects#677 (docs/portability.md 10.2). The exports of the caller's organization:
// the organization's (the admin view: a session of an owner or admin, or an `admin` key whose owner is
// one; a `read,write` key is a 403) and each person's own Pessoal (any member, `write`). Every route
// that names an export authorizes against it: a personal export is its person's alone, an
// organization's is open to whoever holds the admin view now, and anyone else gets the 404 of an export
// that does not exist. Outside the request budget (docs/saas.md 4.6): the export is never throttled.

// NOTE: The 403 of the personal-request routes carries `code` `not_admin`; the generic `errors(403)`
// body would make Elysia drop it (Codex r18 on #982).
const personalRequestForbidden = t.Object(
  { error: t.String(), code: t.Optional(t.String()) },
  {
    description: docText(
      "openapi.exports.personalRequests.forbidden",
      "Forbidden: only an owner or admin with the admin view sends or reads the request (`code` `not_admin`).",
    ),
  },
);

export function exportRefusal(error: unknown): {
  status: number;
  error: string;
  code?: string;
  extra?: Record<string, unknown>;
} | null {
  // NOTE: fazer-ai/projects#979. Asking the members to export their Pessoal.
  if (error instanceof PersonalExportRequestForbiddenError)
    return {
      status: 403,
      code: "not_admin",
      error: translate(
        "errors.personalExportRequestForbidden",
        "Only an organization owner or admin can send the request using a credential with admin scope",
      ),
    };
  if (error instanceof PersonalExportRequestNobodyError)
    return {
      status: 409,
      code: "export_request_nobody",
      error: translate(
        "errors.personalExportRequestNobody",
        "There is no one else in the organization to ask",
      ),
      extra: { code: "export_request_nobody" },
    };
  if (error instanceof PersonalExportRequestCooldownError) {
    const nextRequestAt = error.nextRequestAt.toISOString();
    return {
      status: 409,
      code: "export_request_cooldown",
      error: translate(
        "errors.personalExportRequestCooldown",
        "A request was sent less than 24 hours ago. You can send another starting {{at}}",
        { at: nextRequestAt },
      ),
      extra: { code: "export_request_cooldown", nextRequestAt },
    };
  }
  if (error instanceof ExportNotFoundError)
    return {
      status: 404,
      error: translate("errors.exportNotFound", "We couldn't find that export"),
    };
  if (error instanceof ExportForbiddenError)
    return {
      status: 403,
      error:
        error.scope === "personal"
          ? translate(
              "errors.exportPersonalForbidden",
              "To export your own data, use a credential with the write scope",
            )
          : translate(
              "errors.exportOrganizationForbidden",
              "To export the organization, you need to be an owner or admin and use a credential with the admin scope",
            ),
    };
  if (error instanceof ExportFinishedError)
    return {
      status: 409,
      error: translate(
        "errors.exportFinished",
        "You can only cancel an export while it's queued or preparing",
      ),
    };
  return null;
}

async function answer<T>(
  set: { status?: number | string },
  run: () => Promise<T>,
): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    const refusal = exportRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return {
      error: refusal.error,
      ...(refusal.code ? { code: refusal.code } : {}),
      ...refusal.extra,
    };
  }
}

const IdParam = t.Object({ id: t.String({ maxLength: 30 }) });

export const exportsController = new Elysia({
  prefix: "/v1",
  tags: ["Exports"],
})
  .use(authPlugin)
  .post(
    "/exports",
    async ({ requirePrincipal, body, set, request, headers }) => {
      const principal = await requirePrincipal();
      // NOTE: The scope is checked before the ledger, so a replay never answers a credential that may
      // no longer start this export (docs/api.md).
      const refused = await answer(set, async () =>
        assertMayStart(principal, body.scope),
      );
      if (refused) return refused;
      // NOTE: Through the request ledger like `export_start`: a retry with the same Idempotency-Key
      // answers the first export even after it finished, instead of building a second one. The
      // announcement waits for the commit.
      const announcements: Array<() => void> = [];
      const result = await answer(set, () =>
        withRequestIdempotency({
          principalUserId: principal.user.id,
          orgId: principal.orgId,
          actorKeyId: principal.keyId,
          actorOAuthClientId: principal.oauthClientId ?? null,
          method: request.method,
          path: new URL(request.url).pathname,
          idempotencyKey: headers["idempotency-key"] ?? null,
          body: body ?? null,
          translate,
          run: async (tx) => {
            const started = await startExport(
              principal,
              {
                scope: body.scope,
                includeAttachments: body.includeAttachments,
              },
              { client: tx, afterCommit: (work) => announcements.push(work) },
            );
            return { status: 202, body: started.export };
          },
        }),
      );
      if ("error" in result) return result;
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      else for (const work of announcements) work();
      return result.body;
    },
    {
      requireScope: "any",
      body: t.Object({
        scope: literalUnion(EXPORT_SCOPES),
        includeAttachments: t.Optional(
          t.Boolean({
            description: docText(
              "openapi.exports.start.includeAttachments",
              "Include the original attachment files. Defaults to true.",
            ),
          }),
        ),
      }),
      detail: {
        ...fieldDescriptions({
          body: {
            scope: docText(
              "openapi.exports.start.scope",
              "`organization` exports all shared projects, including private ones, along with the organization’s workflows, labels and shared saved views. It excludes members’ Pessoal projects and requires an owner or admin session, or a key with the `admin` scope owned by an owner or admin. `personal` exports the caller’s Pessoal project and their own saved views.",
            ),
          },
        }),
        ...idempotencyKeyHeader(),
        ...doc(
          docText("openapi.exports.start.summary", "Ask for an export"),
          docText(
            "openapi.exports.start.description",
            "Requests an export. Repeating the request while an export of the same scope is in progress returns the existing export. When the export is ready, the requester receives an email linking to the app’s export page.",
          ),
        ),
        ...successResponses({
          202: jsonResponse(
            docText(
              "openapi.exports.started",
              "The export, PENDING or the one already running.",
            ),
            ExportSchema,
          ),
        }),
      },
      response: errors(401, 403, 409, 422, 503),
    },
  )
  .get(
    "/exports",
    async ({ requirePrincipal, query }) => {
      const principal = await requirePrincipal();
      const page = await listExports(principal, {
        page: query.page,
        pageSize: query.pageSize,
        scope: query.scope,
        expired: query.expired,
      });
      // NOTE: `storage` says where a ready file is kept: the bucket, or the server's own disk with no
      // bucket, where a restart without a volume loses it (the page says so).
      // NOTE: `mail` says whether the ready e-mail goes out at all, so the page does not promise one an
      // instance with no mail provider never sends.
      return {
        data: page.data,
        total: page.total,
        page: page.page,
        pageSize: page.pageSize,
        totalPages: page.totalPages,
        storage: exportBackend(),
        mail: isMailEnabled(),
      };
    },
    {
      requireScope: "any",
      query: t.Object({
        ...PAGE_QUERY,
        scope: t.Optional(literalUnion(EXPORT_SCOPES)),
        expired: t.Optional(
          t.BooleanString({
            description: docText(
              "openapi.exports.list.expired",
              "Use `expired=false` to exclude EXPIRED exports and READY exports past `expiresAt`. Both are included by default.",
            ),
          }),
        ),
      }),
      detail: {
        ...pageQueryDocs(EXPORTS_PAGE_SIZE),
        ...doc(
          docText("openapi.exports.list.summary", "List the exports"),
          docText(
            "openapi.exports.list.description",
            "Lists exports the caller can open, newest first. The list includes their own personal exports and, with the admin view, the organization’s exports. New export requests can shift results between pages.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.exports.theExports",
              "Returns `{ data, total, page, pageSize, totalPages, storage, mail }`. A READY export has a `downloadUrl` until its `expiresAt`, seven days after completion, when it becomes EXPIRED.",
            ),
            pageSchema("data", ExportSchema, {
              storage: literalUnion(["dir", "bucket"]),
              mail: t.Boolean(),
            }),
          ),
        }),
      },
      response: pagedErrors([401, 403, 422, 503]),
    },
  )
  .get(
    "/exports/personal-requests",
    async ({ requirePrincipal, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => getPersonalExportRequests(principal));
    },
    {
      requireScope: "any",
      detail: {
        ...doc(
          docText(
            "openapi.exports.personalRequests.get.summary",
            "Read the request for the members to export their Pessoal",
          ),
          docText(
            "openapi.exports.personalRequests.get.description",
            "Shows whether the organization can send a new request for members to export their Pessoal projects and tracks progress on the latest request. Export completion is reported only as a count.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.exports.personalRequests.state",
              "`nextRequestAt` is null when a request can be sent now, and `recipients` counts the active people the request would reach, including the caller. `last` is null if there is no previous request. Otherwise it records the reason, requester, and counts in `asked` and `exported`.",
            ),
            PersonalExportRequestsSchema,
          ),
        }),
      },
      response: { ...errors(401, 503), 403: personalRequestForbidden },
    },
  )
  .post(
    "/exports/personal-requests",
    async ({ requirePrincipal, set, request, headers }) => {
      const principal = await requirePrincipal();
      // NOTE: The admin view is checked before the ledger, so a replay never answers a credential that
      // may no longer send this request (docs/api.md).
      const refused = await answer(set, async () =>
        assertMayRequestPersonalExports(principal),
      );
      if (refused) return refused;
      const result = await answer(set, () =>
        withRequestIdempotency({
          principalUserId: principal.user.id,
          orgId: principal.orgId,
          actorKeyId: principal.keyId,
          actorOAuthClientId: principal.oauthClientId ?? null,
          method: request.method,
          path: new URL(request.url).pathname,
          idempotencyKey: headers["idempotency-key"] ?? null,
          body: null,
          translate,
          run: async (tx) => ({
            status: 201,
            body: await requestPersonalExports(principal, { client: tx }),
          }),
        }),
      );
      if ("error" in result) return result;
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      return result.body;
    },
    {
      requireScope: "any",
      detail: {
        ...idempotencyKeyHeader(),
        ...doc(
          docText(
            "openapi.exports.personalRequests.send.summary",
            "Ask the members to export their Pessoal",
          ),
          docText(
            "openapi.exports.personalRequests.send.description",
            "Asks every active person in the organization, including the caller, to export their own Pessoal project via an Inbox notification and an email. Scheduling the organization’s deletion sends the same request automatically, regardless of the cooldown.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.exports.personalRequests.sent",
              "Returns the updated state in the same format as `GET /v1/exports/personal-requests`.",
            ),
            PersonalExportRequestsSchema,
          ),
        }),
      },
      response: {
        ...errors(401, 422, 503),
        403: personalRequestForbidden,
        409: t.Object(
          {
            error: t.String(),
            code: t.Optional(t.String()),
            nextRequestAt: t.Optional(
              t.String({
                format: "date-time",
                description: docText(
                  "openapi.exports.personalRequests.nextRequestAt",
                  "When the 24 hours since the last request end and another one can go.",
                ),
              }),
            ),
          },
          {
            description: docText(
              "openapi.exports.personalRequests.cooldown",
              "Conflict: a request went out less than 24 hours ago (`code` `export_request_cooldown`, with `nextRequestAt`), or there is no one else in the organization to ask (`export_request_nobody`).",
            ),
          },
        ),
      },
    },
  )
  .get(
    "/exports/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => getExport(principal, params.id));
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.exports.get.summary", "Read an export"),
          docText(
            "openapi.exports.get.description",
            "Checks the state of an export so the caller can find out when it is ready to download.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.exports.theExport",
              "The export starts in PENDING, moves to RUNNING, and reaches READY, FAILED with `error`, or CANCELED. A READY export has a `downloadUrl` until `expiresAt`, seven days after completion, when it becomes EXPIRED. The ZIP contains `manifest.json`, `schema.json`, `data/<entity>.jsonl`, `csv/<entity>.csv`, and any included attachments and project icons.",
            ),
            ExportSchema,
          ),
        }),
      },
      response: {
        ...errors(401, 403, 503),
        404: {
          ...errors(404)[404],
          description: docText(
            "openapi.exports.get.response404",
            "Not found. Also returned for another person’s personal export or when the caller lacks the admin view for an organization export.",
          ),
        },
      },
    },
  )
  .get(
    "/exports/:id/download",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      const result = await answer(set, () =>
        downloadExport(principal, params.id),
      );
      if ("error" in result) return result;
      set.headers["cache-control"] = "no-store";
      set.headers["referrer-policy"] = "no-referrer";
      if (result.kind === "redirect") {
        set.status = 302;
        set.headers.location = result.url;
        return null;
      }
      set.headers["content-type"] = "application/zip";
      set.headers["content-disposition"] =
        `attachment; filename="${result.fileName.replace(/[^\x20-\x7e]|"/g, "_")}"`;
      return Bun.file(result.path);
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.exports.download.summary", "Download an export"),
          docText(
            "openapi.exports.download.description",
            "Downloads an unexpired READY export. If redirected, follow the download URL within five minutes.",
          ),
        ),
        ...successResponses({
          200: binaryResponse(
            docText(
              "openapi.exports.theZip",
              "The zip, on an instance with no bucket.",
            ),
            "application/zip",
          ),
          302: {
            description: docText(
              "openapi.exports.theRedirect",
              "A redirect to the short-lived download URL.",
            ),
          },
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .delete(
    "/exports/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => cancelExport(principal, params.id));
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.exports.cancel.summary", "Cancel an export"),
          docText(
            "openapi.exports.cancel.description",
            "Cancels an export still PENDING or RUNNING (409 once it finished); what it staged is deleted by the sweep.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.exports.canceled", "The export, CANCELED."),
            ExportSchema,
          ),
        }),
      },
      response: errors(401, 403, 404, 409, 503),
    },
  );
