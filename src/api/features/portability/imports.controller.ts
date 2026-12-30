import { Elysia, t } from "elysia";
import {
  ImportRunSchema,
  ImportUndoSchema,
  ImportUploadSchema,
} from "@/api/features/portability/imports.schemas";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import { withRequestIdempotency } from "@/api/lib/idempotency";
import {
  doc,
  docText,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { count, extend, listSchema } from "@/api/lib/response-schemas";
import {
  applyImportRun,
  cancelImport,
  getImport,
  ImportForbiddenError,
  listImports,
  mapImportPeople,
  openRun,
  startImportFromExport,
} from "./imports.api";
import { ImportRefusedError } from "./imports.service";
import { requestUndo, undoPreview } from "./imports.undo";
import {
  beginUpload,
  completeUpload,
  receiveUpload,
  startUploadImport,
} from "./imports.upload";

// NOTE: fazer-ai/projects#969 (docs/portability.md 10.2). The import runs of the caller's organization:
// an organization's archive takes the admin view (a session of an owner or admin, or an `admin` key whose
// owner is one, while a `read,write` key is a 403), a personal one `write` and lands in the caller's own
// Pessoal. Every route that names a run authorizes against it, and anyone who may not open it gets the
// 404 of a run that does not exist. The upload of an archive is P7c: a run starts from an export.

export function importRefusal(error: unknown): {
  status: number;
  error: string;
  code: string;
} | null {
  if (error instanceof ImportForbiddenError)
    return {
      status: 403,
      code: "forbidden",
      error:
        error.scope === "personal"
          ? translate(
              "errors.importPersonalForbidden",
              "To import into your own Pessoal, use a credential with the write scope",
            )
          : translate(
              "errors.importOrganizationForbidden",
              "To import an organization's archive, you need to be an owner or admin and use a credential with the admin scope",
            ),
    };
  if (!(error instanceof ImportRefusedError)) return null;
  const detail = error.detail ?? {};
  switch (error.code) {
    case "not_found":
      return {
        status: 404,
        code: error.code,
        error: translate(
          "errors.importNotFound",
          "We couldn't find that import",
        ),
      };
    case "export_not_found":
      return {
        status: 404,
        code: error.code,
        error: translate(
          "errors.importExportNotFound",
          "We couldn't find a ready export with that id that you can download",
        ),
      };
    case "export_other_organization_session_only":
      return {
        status: 403,
        code: error.code,
        error: translate(
          "errors.importOtherOrganizationSessionOnly",
          "An export of another organization is imported only from a signed-in session, never with a key",
        ),
      };
    case "not_admin":
      return {
        status: 403,
        code: error.code,
        error: translate(
          "errors.importOrganizationForbidden",
          "To import an organization's archive, you need to be an owner or admin and use a credential with the admin scope",
        ),
      };
    case "not_member":
      return {
        status: 403,
        code: error.code,
        error: translate(
          "errors.importNotMember",
          "Only an active member of the organization can import",
        ),
      };
    case "organization_suspended":
      return {
        status: 403,
        code: error.code,
        error: translate(
          "errors.organizationSuspended",
          "This organization is suspended. Contact support for help.",
        ),
      };
    case "organization_deletion_scheduled":
    case "organization_missing":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importOrganizationClosing",
          "This organization has a deletion scheduled and takes no import",
        ),
      };
    case "import_open":
      return {
        status: 409,
        code: error.code,
        error: detail.importId
          ? translate(
              "errors.importOpen",
              "You already have an import waiting in this organization (#{{importId}}). Apply or cancel it first",
              { importId: detail.importId },
            )
          : translate(
              "errors.importOpenElsewhere",
              "You already have an import waiting in this organization, started with another credential. Apply or cancel it there first",
            ),
      };
    case "mapping_stale":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importMappingStale",
          "Someone the import maps a person to is no longer a member. Map {{sourceId}} again before applying",
          { sourceId: detail.sourceId ?? "" },
        ),
      };
    case "mapping_changed":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importMappingChanged",
          "The mapping changed while you were editing it. Read the import again and send your change",
        ),
      };
    case "not_in_review":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importNotInReview",
          "The people can only be mapped while the import is in review",
        ),
      };
    case "not_resumable":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importNotResumable",
          "This import can only be applied in review, or again after its apply failed",
        ),
      };
    case "already_applying":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importAlreadyApplying",
          "Another import of this organization is being applied",
        ),
      };
    case "not_cancelable":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importNotCancelable",
          "Only an import nothing was written by can be cancelled",
        ),
      };
    case "not_uploading":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importNotUploading",
          "This import is no longer waiting for its archive",
        ),
      };
    case "upload_incomplete":
      return {
        status: 422,
        code: error.code,
        error: translate(
          "errors.importUploadIncomplete",
          "The archive did not arrive whole: send it again, with the size you declared",
        ),
      };
    case "undo_expired":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importUndoExpired",
          "An import can only be undone within 2 days of its end, and this one could be undone until {{until}}",
          { until: detail.until ?? "" },
        ),
      };
    case "not_undoable":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importNotUndoable",
          "Only an import that wrote something (done, or failed during its apply) can be undone",
        ),
      };
    case "already_undoing":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importAlreadyUndoing",
          "This import is already being undone",
        ),
      };
    case "undo_preview_stale":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importUndoPreviewStale",
          "This import changed since its undo was previewed: read the preview again",
        ),
      };
    case "parent_invalid":
      return {
        status: 422,
        code: error.code,
        error: translate(
          "errors.importParentInvalid",
          "The parent project must be a shared project of this organization, not in the trash and not merged",
        ),
      };
    case "parent_fixed":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importParentFixed",
          "This import already wrote under the parent chosen at its first apply, which a resume keeps",
        ),
      };
    case "parent_gone":
      return {
        status: 409,
        code: error.code,
        error: translate(
          "errors.importParentGone",
          "The parent project chosen for this import went to the trash or was merged. Choose another and apply again",
        ),
      };
    case "mapping_unknown_person":
      return {
        status: 422,
        code: error.code,
        error: translate(
          "errors.importMappingUnknownPerson",
          "{{sourceId}} is not a person of this archive",
          { sourceId: detail.sourceId ?? "" },
        ),
      };
    case "not_a_member":
      return {
        status: 422,
        code: error.code,
        error: translate(
          "errors.importMappingNotMember",
          "Map each person to an active member of the organization",
        ),
      };
    case "archive_too_large":
      return {
        status: 422,
        code: error.code,
        error: translate(
          "errors.importArchiveTooLarge",
          "The archive is over the import limit ({{size}} bytes, the limit is {{limit}}): archive_too_large",
          { size: detail.size ?? "", limit: detail.limit ?? "" },
        ),
      };
    default:
      return {
        status: 422,
        code: error.code,
        error: translate(
          "errors.importRefused",
          "The import was refused: {{code}}",
          { code: error.code },
        ),
      };
  }
}

async function answer<T>(
  set: { status?: number | string },
  run: () => Promise<T>,
): Promise<T | { error: string; code: string }> {
  try {
    return await run();
  } catch (error) {
    const refusal = importRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return { error: refusal.error, code: refusal.code };
  }
}

const IdParam = t.Object({ id: t.String({ maxLength: 30 }) });

// NOTE: a refusal carries its `code` (`not_found`, `not_in_review`, `mapping_changed`, `import_open`...),
// so a client tells them apart without reading the translated text; the generic error schema would
// strip it (Codex r4 on #973).
const ImportErrorResponse = () =>
  t.Object(
    { error: t.String(), code: t.Optional(t.String()) },
    {
      description: docText(
        "openapi.imports.error",
        "The refusal: `error` to show and `code` to tell it apart (`not_found`, `forbidden`, `not_in_review`, `not_resumable`, `already_applying`, `mapping_changed`, `mapping_stale`, `import_open`, `archive_too_large`, `not_a_member`, `mapping_unknown_person`...).",
      ),
    },
  );

function importErrors<const S extends readonly number[]>(
  ...statuses: S
): { [K in S[number]]: ReturnType<typeof ImportErrorResponse> } {
  const out = {} as {
    [K in S[number]]: ReturnType<typeof ImportErrorResponse>;
  };
  for (const status of statuses)
    (out as Record<number, ReturnType<typeof ImportErrorResponse>>)[status] =
      ImportErrorResponse();
  return out;
}

export const importsController = new Elysia({
  prefix: "/v1",
  tags: ["Imports"],
})
  .use(authPlugin)
  .post(
    "/imports",
    async ({ requirePrincipal, body, set }) => {
      const principal = await requirePrincipal();
      const { exportId, organization, upload } = body.input;
      const result = await answer(set, () => {
        if (upload === true && exportId === undefined)
          return startUploadImport(principal, {
            withoutFiles: body.options?.withoutFiles,
          });
        if (exportId === undefined || upload !== undefined)
          throw new ImportRefusedError("export_not_found");
        return startImportFromExport(principal, {
          exportId,
          organization,
          withoutFiles: body.options?.withoutFiles,
        });
      });
      if ("code" in result) return result;
      set.status = 201;
      return result;
    },
    {
      requireScope: "any",
      body: t.Object({
        source: t.Literal("projects"),
        input: t.Object(
          {
            exportId: t.Optional(t.String({ minLength: 1, maxLength: 30 })),
            organization: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
            upload: t.Optional(t.Literal(true)),
          },
          {
            description: docText(
              "openapi.imports.start.input",
              "Use `input.upload: true` to start a run in UPLOADING. Call `/imports/{id}/upload/begin`, send the archive using the returned PUT instructions, and call `/upload/complete`. To import directly from an export, choose one that is READY and that you can download. In a signed-in session, `input.organization` can specify the address of another organization you belong to. API keys and OAuth grants operate within their own organization.",
            ),
          },
        ),
        options: t.Optional(
          t.Object(
            { withoutFiles: t.Optional(t.Boolean()) },
            {
              description: docText(
                "openapi.imports.start.options",
                "Use `options.withoutFiles` to import the records and skip the files in the archive.",
              ),
            },
          ),
        ),
      }),
      detail: {
        ...doc(
          docText("openapi.imports.start.summary", "Start an import"),
          docText(
            "openapi.imports.start.description",
            "Starts an import from a fazer.ai export or an archive you upload. Organization exports require admin access. Personal exports are imported into your own Personal project and require `write`.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.imports.start.result",
              "The run starts in UPLOADING if you chose to upload an archive. For a direct import, the run is returned in REVIEW with its plan or FAILED with an error.",
            ),
            ImportRunSchema,
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .get(
    "/imports",
    async ({ requirePrincipal }) => {
      const principal = await requirePrincipal();
      return { data: await listImports(principal) };
    },
    {
      requireScope: "any",
      detail: {
        ...doc(
          docText("openapi.imports.list.summary", "List the imports"),
          docText(
            "openapi.imports.list.description",
            "Lists your recent personal imports and, with admin access, the organization's recent imports, newest first.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.imports.theRuns",
              "`data` contains up to the 50 most recent runs the caller can open.",
            ),
            listSchema(ImportRunSchema),
          ),
        }),
      },
      response: importErrors(401, 403, 503),
    },
  )
  .get(
    "/imports/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => getImport(principal, params.id));
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.imports.get.summary", "Read an import"),
          docText(
            "openapi.imports.get.description",
            "Retrieves a personal or organization import for plan review, progress monitoring, or access to its report. Organization imports require admin access.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.imports.theRun",
              "The run can move through UPLOADING, PARSING, REVIEW, and APPLYING, then reach DONE with `report`, FAILED with `error`, CANCELED, or UNDONE after undo. While applying, `progress.written` counts rows written, excluding skipped rows. `plan.people` gives each person's `userId` mapping and how it was matched in `matchedBy`. `plan.losses` and `report.losses` identify excluded items by `sourceRef`.",
            ),
            extend(ImportRunSchema, {
              progress: t.Nullable(t.Object({ written: count })),
            }),
          ),
        }),
      },
      response: importErrors(401, 403, 404, 503),
    },
  )
  .put(
    "/imports/:id/mapping",
    async ({ requirePrincipal, params, body, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        mapImportPeople(principal, params.id, body.people),
      );
    },
    {
      requireScope: "any",
      params: IdParam,
      body: t.Object({
        people: t.Record(
          t.String({ maxLength: 64 }),
          t.Union([t.String({ maxLength: 30 }), t.Null()]),
          {
            description: docText(
              "openapi.imports.mapping.people",
              "Map each person in the archive by `plan.people[].sourceId` to the user ID of an active human member of the organization, or use null to leave the person unmapped. Agents follow their owners' mapping.",
            ),
          },
        ),
      }),
      detail: {
        ...doc(
          docText("openapi.imports.mapping.summary", "Map the people by hand"),
          docText(
            "openapi.imports.mapping.description",
            "Updates the people mapping for an import in REVIEW. The changes extend the existing mapping and can override email matches. Applying the import uses the updated plan.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.imports.remapped", "The run, with its new plan."),
            ImportRunSchema,
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .post(
    "/imports/:id/apply",
    async ({ requirePrincipal, params, set, request, headers, body }) => {
      const principal = await requirePrincipal();
      // NOTE: the run is authorized for the credential asking now, before the ledger, so a replay never
      // answers someone who may no longer open it (Codex r1 on #969).
      const refused = await answer(set, async () => {
        await openRun(principal, params.id, { change: true });
      });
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
          body:
            body?.parentId === undefined ? null : { parentId: body.parentId },
          translate,
          run: async () => ({
            status: 202,
            body: await applyImportRun(principal, params.id, {
              parentId: body?.parentId,
            }),
          }),
        }),
      );
      if ("code" in result) return result;
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      return result.body;
    },
    {
      requireScope: "any",
      params: IdParam,
      // NOTE: fazer-ai/projects#976: where the archive's root projects go, chosen in review.
      body: t.Optional(
        t.Object({
          parentId: t.Optional(
            t.Union([t.String({ maxLength: 40 }), t.Null()], {
              description: docText(
                "openapi.imports.apply.parentId",
                "An organization's run only: the shared project the archive's root projects go under, by id. Absent or null is the organization's root. It is frozen at the run's first write: a resume keeps it, and one that names another parent is refused with `parent_fixed`. A parent that is not a shared project here, or is in the trash or merged, is refused with `parent_invalid`, and one that goes to the trash before the apply starts sends the run back to review with the error `parent_gone`.",
              ),
            }),
          ),
        }),
      ),
      detail: {
        ...doc(
          docText("openapi.imports.apply.summary", "Apply an import"),
          docText(
            "openapi.imports.apply.description",
            "Starts applying an import in REVIEW or resumes one that failed during application. If the run returns to REVIEW with `mapping_stale`, update the mapping for the affected person and apply again.",
          ),
        ),
        ...successResponses({
          202: jsonResponse(
            docText(
              "openapi.imports.applying",
              "The run in APPLYING. Poll it for DONE with `report`, FAILED with `error`, or a return to REVIEW.",
            ),
            ImportRunSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .post(
    "/imports/:id/upload/begin",
    async ({ requirePrincipal, params, body, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        beginUpload(principal, params.id, {
          size: body.size,
          sha256: body.sha256 ?? null,
        }),
      );
    },
    {
      requireScope: "any",
      params: IdParam,
      body: t.Object({
        size: t.Integer({ minimum: 1 }),
        sha256: t.Optional(t.String({ pattern: "^[0-9a-f]{64}$" })),
      }),
      detail: {
        ...doc(
          docText("openapi.imports.uploadBegin.summary", "Begin the upload"),
          docText(
            "openapi.imports.uploadBegin.description",
            "Prepares the archive upload for a run in UPLOADING. Calling again issues a new URL for the same archive. If the returned URL points to `PUT /imports/{id}/upload`, authenticate that PUT with your credential.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.imports.uploadTarget",
              "Returns the run and upload instructions. Send the archive to `upload.url` using `upload.method` and `upload.headers` before `upload.expiresAt`.",
            ),
            ImportUploadSchema,
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .put(
    "/imports/:id/upload",
    async ({ requirePrincipal, params, request, set }) => {
      const principal = await requirePrincipal();
      const result = await answer(set, async () => {
        await receiveUpload(principal, params.id, request.body);
        return { ok: true as const };
      });
      if ("code" in result) return result;
      set.status = 204;
      return;
    },
    {
      requireScope: "any",
      params: IdParam,
      parse: "none",
      detail: {
        ...doc(
          docText(
            "openapi.imports.upload.summary",
            "Send the archive (no bucket)",
          ),
          docText(
            "openapi.imports.upload.description",
            "Only on a server with no bucket, where `upload/begin` points here: the body is the archive, exactly the `size` begin declared (422 otherwise).",
          ),
        ),
        ...successResponses({
          204: jsonResponse(
            docText("openapi.imports.uploaded", "The archive was received."),
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .post(
    "/imports/:id/upload/complete",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => completeUpload(principal, params.id));
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.imports.uploadComplete.summary",
            "Complete the upload",
          ),
          docText(
            "openapi.imports.uploadComplete.description",
            "Call this after uploading the archive to validate it and prepare the import plan. Completing an organization upload requires admin access.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.imports.started",
              "The run in REVIEW with its import plan or FAILED with an error.",
            ),
            ImportRunSchema,
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .get(
    "/imports/:id/undo",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => undoPreview(principal, params.id));
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.imports.undoPreview.summary", "Preview the undo"),
          docText(
            "openapi.imports.undoPreview.description",
            "What undoing the run would remove (`items`, per kind of row) and what was added here on top of it that goes to the trash with it (`added`: the tasks created in an imported project and the comments on an imported task). Only a run DONE, or FAILED during its apply (409 otherwise).",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.imports.undoPreviewed", "What the undo removes."),
            ImportUndoSchema,
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 503),
    },
  )
  .post(
    "/imports/:id/undo",
    async ({ requirePrincipal, params, set, request, headers, body }) => {
      const principal = await requirePrincipal();
      const refused = await answer(set, async () => {
        await openRun(principal, params.id, { change: true });
      });
      if (refused) return refused;
      const seen = body?.seenFinishedAt;
      const result = await answer(set, () =>
        withRequestIdempotency({
          principalUserId: principal.user.id,
          orgId: principal.orgId,
          actorKeyId: principal.keyId,
          actorOAuthClientId: principal.oauthClientId ?? null,
          method: request.method,
          path: new URL(request.url).pathname,
          idempotencyKey: headers["idempotency-key"] ?? null,
          body: seen === undefined ? null : { seenFinishedAt: seen },
          translate,
          run: async () => ({
            status: 202,
            body: await requestUndo(principal, params.id, seen),
          }),
        }),
      );
      if ("code" in result) return result;
      set.status = result.status;
      if (result.replayed) set.headers["idempotent-replayed"] = "true";
      return result.body;
    },
    {
      requireScope: "any",
      params: IdParam,
      // NOTE: the run's `finishedAt` as the preview read it: a run resumed and finished again since is
      // refused (`undo_preview_stale`), so the undo never removes what its confirmation did not show
      // (Codex r14 on #978).
      body: t.Optional(
        t.Object({
          seenFinishedAt: t.Optional(
            t.String({
              maxLength: 40,
              description: docText(
                "openapi.imports.undo.seenFinishedAt",
                "The run's `finishedAt` as the undo preview read it. When sent, a run that finished again since is refused with `undo_preview_stale`.",
              ),
            }),
          ),
        }),
      ),
      detail: {
        ...doc(
          docText("openapi.imports.undo.summary", "Undo an import"),
          docText(
            "openapi.imports.undo.description",
            "Starts undoing an import that completed or failed during application, within two days after application ends. Read the undo preview first: tasks go to the trash and can be restored, while the projects, comments, saved views, links and reminders it removes cannot. Poll the run until it reaches UNDONE.",
          ),
        ),
        ...successResponses({
          202: jsonResponse(
            docText(
              "openapi.imports.undoing",
              "The run accepted for undo. Calling again resumes an undo requested in time. `undoUntil` gives the deadline to request undo, and `report.undo` records what was removed and what was left in place once the run reaches UNDONE.",
            ),
            ImportRunSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: importErrors(401, 403, 404, 409, 422, 503),
    },
  )
  .delete(
    "/imports/:id",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => cancelImport(principal, params.id));
    },
    {
      requireScope: "any",
      params: IdParam,
      detail: {
        ...doc(
          docText("openapi.imports.cancel.summary", "Cancel an import"),
          docText(
            "openapi.imports.cancel.description",
            "Cancels a run nothing was written by (still parsing, in review, or refused before its apply); 409 otherwise.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText("openapi.imports.canceled", "The run, CANCELED."),
            ImportRunSchema,
          ),
        }),
      },
      response: importErrors(401, 403, 404, 409, 503),
    },
  );
