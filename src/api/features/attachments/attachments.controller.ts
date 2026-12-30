import { Elysia, t } from "elysia";
import {
  AttachmentSchema,
  AttachmentUploadSchema,
} from "@/api/features/attachments/attachments.schemas";
import {
  AttachmentNotFoundError,
  type AttachmentView,
  authorizeAttachment,
  authorizeAttachmentTask,
  beginUpload,
  completeUpload,
  contentLink,
  type FrozenUpload,
  freezeUpload,
  listAttachments,
  previewLink,
  removeAttachment,
  restoreAttachment,
  textPreview,
  uploadFor,
} from "@/api/features/attachments/attachments.service";
import { attachmentLimits } from "@/api/features/attachments/attachments.storage";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  IdParam,
  ruleRefused,
  taskPathId,
  tasksRefusal,
  taskWrite,
  taskWriteErrors,
} from "@/api/features/tasks/tasks/tasks.http";
import {
  actorOf,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  errors,
  idempotencyKeyHeader,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import {
  count,
  dateTime,
  listSchema,
  SuccessSchema,
} from "@/api/lib/response-schemas";
import { parseId } from "@/shared/ids";

function attachmentPathId(raw: string): bigint {
  const id = parseId(raw);
  if (id === null) throw new AttachmentNotFoundError();
  return id;
}

// NOTE: A read's refusal through the same table as the writes, so a 404, a 503 or a 422 says the
// same thing on every route.
async function answer<T>(
  set: { status?: number | string },
  run: () => Promise<T>,
): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    const refusal = tasksRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return { ...refusal.extra, error: refusal.error } as { error: string };
  }
}

const BEGIN = t.Object({
  fileName: t.String({ minLength: 1, maxLength: 1000 }),
  contentType: t.Optional(t.String({ maxLength: 255 })),
  size: t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  sha256: t.Optional(t.String({ maxLength: 64 })),
});

// NOTE: fazer-ai/projects#694. A 413 is a file over the per-file limit, or one the organization's
// storage cannot take (`code: storage_quota`, with the bytes used and allowed).
const UploadTooLargeResponse = t.Object(
  {
    error: t.String(),
    code: t.Optional(t.Literal("storage_quota")),
    usedBytes: t.Optional(t.Integer()),
    allowedBytes: t.Optional(t.Integer()),
  },
  {
    description: docText(
      "openapi.attachments.payloadTooLargeTheFile",
      "Payload too large: the file is over the per-file limit, or would take the organization past its storage (`code: storage_quota`, `usedBytes`, `allowedBytes`).",
    ),
  },
);

// NOTE: fazer-ai/projects#210, docs/attachments.md. A file is visible exactly when its task is; an
// invisible task is a 404 on every route here, the same 404 as a file that does not exist.
export const attachmentsController = new Elysia({
  prefix: "/v1",
  tags: ["Attachments"],
})
  .use(authPlugin)
  .get(
    "/attachments/limits",
    async ({ requirePrincipal }) => {
      await requirePrincipal();
      return attachmentLimits();
    },
    {
      requireScope: "read",
      detail: {
        ...doc(
          docText(
            "openapi.attachments.whetherAttachmentsAreOnAndTheir.summary",
            "Whether attachments are on, and their limits",
          ),
          docText(
            "openapi.attachments.whetherAttachmentsAreOnAndTheir.description",
            "`configured` is false without the `ATTACHMENTS_S3_*` variables. `maxBytes` bounds the presigned upload, `inlineMaxBytes` the MCP tool that carries the bytes in the call, and `urlTtlSeconds` how long a presigned URL lives. Never 503 for the feature being off, so a client can say so before anything else.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.attachments.theAttachmentLimits",
              "The attachment limits.",
            ),
            t.Object({
              configured: t.Boolean(),
              maxBytes: count,
              inlineMaxBytes: count,
              urlTtlSeconds: count,
            }),
          ),
        }),
      },
      response: errors(401, 403, 503),
    },
  )
  .get(
    "/tasks/:id/attachments",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const taskId: bigint = await taskPathId(principal.orgId, params.id);
        const data = await listAttachments(viewerOf(principal), taskId);
        if (data === null) throw new TaskNotFoundError("task");
        return { data };
      });
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.listATaskSAttachments.summary",
            "List a task's attachments",
          ),
          docText(
            "openapi.attachments.listATaskSAttachments.description",
            "Lists completed attachments still on the task, oldest first. The list includes links to access their contents.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.attachments.theTaskSAttachments",
              "Returns `{ data }`. Each attachment has a `url` for its content and `preview` is true for PNG, JPEG, GIF and WebP images.",
            ),
            listSchema(AttachmentSchema),
          ),
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .post(
    "/tasks/:id/attachments",
    async ({ requirePrincipal, params, body, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body, set },
        201,
        async (): Promise<bigint> => {
          const taskId = await taskPathId(principal.orgId, params.id);
          await authorizeAttachmentTask(actor.viewer, taskId);
          return taskId;
        },
        async (tx, taskId) => ({
          attachment: await beginUpload(taskId, body, actor, tx),
        }),
        async (_taskId, recorded) => ({
          ...recorded,
          upload: await uploadFor(recorded.attachment.id, actor.viewer),
        }),
      ) as Promise<
        | {
            attachment: AttachmentView;
            upload: Awaited<ReturnType<typeof uploadFor>>;
          }
        | { error: string }
      >;
    },
    {
      requireScope: "write",
      params: IdParam,
      body: BEGIN,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.beginAnUpload.summary",
            "Begin an upload",
          ),
          docText(
            "openapi.attachments.beginAnUpload.description",
            "Starts an attachment upload. Send the file with PUT to the returned URL using the supplied `headers`, then call `POST /attachments/:id/complete`. An idempotent replay gives you a fresh URL for the same attachment while its upload is pending.",
          ),
        ),
        ...successResponses({
          201: jsonResponse(
            docText(
              "openapi.attachments.thePendingAttachmentAndIts",
              "Returns the pending `attachment` and an `upload` with a presigned PUT URL, required `headers` and `expiresAt`. The upload is bound to the declared size, content type and checksum when supplied. Complete it within an hour: a pending upload left longer is swept, and then a new upload starts over. If the upload has already been completed, an idempotent replay returns `upload: null`.",
            ),
            AttachmentUploadSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...taskWriteErrors(401, 403, 404, 422, 503),
        413: UploadTooLargeResponse,
      },
    },
  )
  .post(
    "/attachments/:id/complete",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      let frozen: FrozenUpload = null;
      return taskWrite(
        { principal, request, headers, body: null, set },
        200,
        async () => {
          const id = attachmentPathId(params.id);
          await authorizeAttachment(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) => ({
          attachment: await completeUpload(id, frozen, actor, tx, changes),
        }),
        undefined,
        async (id) => {
          frozen = await freezeUpload(id, actor.viewer);
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.completeAnUpload.summary",
            "Complete an upload",
          ),
          docText(
            "openapi.attachments.completeAnUpload.description",
            "Finalizes an attachment after the file has been uploaded. The uploader calls this route to verify that the file matches its declaration and make it available on the task.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.attachments.theCompleteAttachment",
              "Returns the READY attachment in `attachment`, with the stored file’s SHA-256 in `sha256`. Completing a READY attachment again returns it unchanged.",
            ),
            t.Object({ attachment: AttachmentSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: {
        ...taskWriteErrors(401, 403, 404, 422, 503),
        413: UploadTooLargeResponse,
      },
    },
  )
  .get(
    "/attachments/:id/content",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      const result = await answer(set, () =>
        contentLink(
          viewerOf(principal),
          attachmentPathId(params.id),
          query.download === "1" || query.download === "true",
        ),
      );
      if ("error" in result) return result;
      set.status = 302;
      set.headers.location = result.url;
      set.headers["cache-control"] = "no-store";
      set.headers["referrer-policy"] = "no-referrer";
      return null;
    },
    {
      requireScope: "read",
      params: IdParam,
      query: t.Object({
        download: t.Optional(
          t.String({
            maxLength: 5,
            description: docText(
              "openapi.attachments.downloadAnAttachment.download",
              "Use `?download=1` to download an image as `attachment`.",
            ),
          }),
        ),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.attachments.downloadAnAttachment.summary",
            "Download an attachment",
          ),
          docText(
            "openapi.attachments.downloadAnAttachment.description",
            "Redirects callers who can see the task to a short-lived download URL. PNG, JPEG, GIF and WebP files can open `inline`. Other files download as `attachment` with the original filename.",
          ),
        ),
        ...successResponses({
          302: {
            description: docText(
              "openapi.attachments.aRedirectToTheShort",
              "The `Location` header contains a presigned GET URL valid for the attachment limit `urlTtlSeconds`.",
            ),
          },
        }),
      },
      response: errors(401, 403, 404, 503),
    },
  )
  .get(
    "/attachments/:id/preview",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      set.headers["cache-control"] = "no-store";
      return answer(set, () =>
        previewLink(viewerOf(principal), attachmentPathId(params.id)),
      );
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.previewLinkOfAPdfAn.summary",
            "Preview link of a PDF, an audio or a video",
          ),
          docText(
            "openapi.attachments.previewLinkOfAPdfAn.description",
            "Returns a short-lived URL for displaying a supported PDF, audio or video attachment `inline`. Open the returned URL to load the preview.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.attachments.theShortLivedInlineLink",
              "Returns `{ url, expiresAt }`. The presigned URL serves a supported attachment from the storage origin. The attachment’s `previewKind` identifies its preview type.",
            ),
            t.Object({ url: t.String(), expiresAt: dateTime }),
          ),
        }),
      },
      response: { ...errors(401, 403, 404, 422, 503), ...ruleRefused() },
    },
  )
  .get(
    "/attachments/:id/text",
    async ({ requirePrincipal, params, set }) => {
      const principal = await requirePrincipal();
      set.headers["cache-control"] = "no-store";
      const preview = await answer(set, () =>
        textPreview(viewerOf(principal), attachmentPathId(params.id)),
      );
      if ("error" in preview) return preview;
      return new Response(preview.text, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "x-attachment-size": String(preview.size),
          "x-attachment-shown": String(preview.shownBytes),
          "x-attachment-truncated": preview.truncated ? "1" : "0",
        },
      });
    },
    {
      requireScope: "read",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.textOfATextCodeMarkdown.summary",
            "Text of a text, code, markdown, CSV or JSON file",
          ),
          docText(
            "openapi.attachments.textOfATextCodeMarkdown.description",
            "Returns a plain-text preview of a supported UTF-8 attachment, up to the first 1 MiB without splitting a character. Check for `X-Attachment-Truncated` set to `1` before treating the preview as the complete file.",
          ),
        ),
        ...successResponses({
          200: {
            description: docText(
              "openapi.attachments.theFileSTextOr",
              "Returns UTF-8 `text/plain` with `nosniff` and `no-store`. The `X-Attachment-Size` header gives the full file size in bytes, and `X-Attachment-Shown` gives the number of bytes returned.",
            ),
            content: { "text/plain": { schema: { type: "string" } } },
          },
        }),
      },
      response: { ...errors(401, 403, 404, 422, 503), ...ruleRefused() },
    },
  )
  .delete(
    "/attachments/:id",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body: null, set },
        200,
        async () => {
          const id = attachmentPathId(params.id);
          await authorizeAttachment(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) => {
          await removeAttachment(id, actor, tx, changes);
          return { success: true as const };
        },
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.removeAnAttachment.summary",
            "Remove an attachment",
          ),
          docText(
            "openapi.attachments.removeAnAttachment.description",
            "Removes an attachment from a task the caller can see. Use `POST /attachments/:id/restore` within seven days to undo the removal.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.attachments.theAttachmentIsRemoved",
              "The attachment is removed.",
            ),
            SuccessSchema,
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  )
  .post(
    "/attachments/:id/restore",
    async ({ requirePrincipal, params, set, headers, request }) => {
      const principal = await requirePrincipal();
      const actor = actorOf(principal);
      return taskWrite(
        { principal, request, headers, body: null, set },
        200,
        async () => {
          const id = attachmentPathId(params.id);
          await authorizeAttachment(actor.viewer, id);
          return id;
        },
        async (tx, id, changes) => ({
          attachment: await restoreAttachment(id, actor, tx, changes),
        }),
      );
    },
    {
      requireScope: "write",
      params: IdParam,
      detail: {
        ...doc(
          docText(
            "openapi.attachments.restoreARemovedAttachment.summary",
            "Restore a removed attachment",
          ),
          docText(
            "openapi.attachments.restoreARemovedAttachment.description",
            "Restores an attachment within seven days of removal and records `task.attachment_restored`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.attachments.theRestoredAttachment",
              "Returns the restored `attachment`. An attachment that was never removed is returned unchanged.",
            ),
            t.Object({ attachment: AttachmentSchema }),
          ),
        }),
        ...idempotencyKeyHeader(),
      },
      response: taskWriteErrors(401, 403, 404, 422, 503),
    },
  );
