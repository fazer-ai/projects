import { Type } from "@sinclair/typebox";
import {
  base64DecodedSize,
  curlLine,
} from "@/api/features/attachments/attachments.rules";
import {
  AttachmentNotFoundError,
  AttachmentTooLargeError,
  type AttachmentView,
  authorizeAttachment,
  authorizeAttachmentTask,
  beginUpload,
  completeUpload,
  contentLink,
  finishInlineUpload,
  freezeUpload,
  getAttachment,
  listAttachments,
  removeAttachment,
  restoreAttachment,
  stageInlineUpload,
  uploadFor,
} from "@/api/features/attachments/attachments.service";
import {
  attachmentLimits,
  attachmentSettings,
} from "@/api/features/attachments/attachments.storage";
import {
  IdArg,
  requireTaskToolId,
  requireToolId,
} from "@/api/features/mcp/tools/args";
import { defineTool, writeClient } from "@/api/features/mcp/tools/define";
import { TaskIdArg } from "@/api/features/mcp/tools/tasks";
import {
  type ProjectViewer,
  viewerOf,
} from "@/api/features/tasks/projects/projects.service";
import {
  actorOf,
  TaskNotFoundError,
} from "@/api/features/tasks/tasks/tasks.service";

// NOTE: fazer-ai/projects#210. Attachments over the same service as the REST routes, in the same
// phases. Upload has two paths because an agent either has a shell or does not: `attachment_upload_begin`
// hands a presigned PUT and a ready `curl -T` line (the full limit, the bytes never pass through the
// app) and `attachment_upload_complete` finishes it; `attachment_upload` carries the bytes as base64
// inside the call, so its limit is lower. Upload from a URL the server would fetch is left out on
// purpose: it opens SSRF.

const taskNotFound = () => new TaskNotFoundError("task");
const attachmentNotFound = () => new AttachmentNotFoundError();
const AttachmentIdArg = IdArg("The attachment's id.");

const FILE_NAME = Type.String({
  minLength: 1,
  maxLength: 1000,
  description:
    "The file's name as people will see it (and the name of the download).",
});
const CONTENT_TYPE = Type.Optional(
  Type.String({
    maxLength: 255,
    description:
      "Its media type, such as application/pdf or image/png; application/octet-stream when omitted. A png, jpeg, gif or webp can preview inline; anything else always downloads.",
  }),
);

async function uploadWithCurl(
  attachment: AttachmentView,
  viewer: ProjectViewer,
) {
  const upload = await uploadFor(attachment.id, viewer);
  return upload && { ...upload, curl: curlLine(attachment.fileName, upload) };
}

const ATTACHMENT_LIMITS = defineTool({
  name: "attachment_limits",
  description:
    "Whether file attachments are on, and the limits this server enforces: { configured, maxBytes, inlineMaxBytes, urlTtlSeconds }. maxBytes bounds attachment_upload_begin, inlineMaxBytes bounds attachment_upload (the bytes in the call), urlTtlSeconds is how long an upload or download URL lives. With configured false every other attachment tool answers unavailable. Same answer as GET /api/v1/attachments/limits.",
  mode: "read",
  scope: "read",
  input: Type.Object({}),
  handler: async () => attachmentLimits(),
});

const TASK_ATTACHMENTS_LIST = defineTool({
  name: "task_attachments_list",
  description:
    "A task's files, oldest first: { data: [{ id, fileName, contentType, size, sha256, uploadedBy, url, preview, createdAt }] }. url is the app's content route (it redirects to a short-lived link for whoever can see the task); attachment_url gives that link directly. Same answer as GET /api/v1/tasks/:id/attachments.",
  mode: "read",
  scope: "read",
  input: Type.Object({ taskId: TaskIdArg }),
  handler: async (args, { principal }) => {
    const data = await listAttachments(
      viewerOf(principal),
      await requireTaskToolId(principal.orgId, args.taskId, taskNotFound),
    );
    if (data === null) throw taskNotFound();
    return { data };
  },
});

const ATTACHMENT_UPLOAD_BEGIN = defineTool({
  name: "attachment_upload_begin",
  description:
    "Attach a file you have on disk, the path for an agent with a shell (Claude Code and the like), up to the full limit (100 MB by default). Declare the file (fileName, size in bytes, contentType, optionally its sha256 in hex); this returns { created, upload }: the pending attachment and upload { url, method: PUT, headers, expiresAt, curl }. Run upload.curl from the directory that holds the file (or change the path after -T): it sends the bytes straight to storage, with the headers the URL was signed with. The URL lives a few minutes. Then call attachment_upload_complete with created.id. A file nobody completes is deleted after an hour. Pass idempotencyKey if you might retry: the same key returns the same attachment with a fresh URL.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    fileName: FILE_NAME,
    contentType: CONTENT_TYPE,
    size: Type.Integer({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description:
        "The exact size in bytes; the upload URL only takes this length.",
    }),
    sha256: Type.Optional(
      Type.String({
        maxLength: 64,
        description:
          "The file's SHA-256 in hex (shasum -a 256). Optional; when given, storage refuses any other bytes.",
      }),
    ),
  }),
  prepare: async (args, { principal }) => {
    const taskId = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    await authorizeAttachmentTask(viewerOf(principal), taskId);
    return taskId;
  },
  handler: async (args, context) => ({
    created: await beginUpload(
      context.prepared,
      args,
      actorOf(context.principal),
      writeClient(context),
    ),
  }),
  present: async (recorded, { principal }) => {
    const created = recorded.created as AttachmentView;
    return {
      created,
      upload: await uploadWithCurl(created, viewerOf(principal)),
    };
  },
});

const ATTACHMENT_UPLOAD_COMPLETE = defineTool({
  name: "attachment_upload_complete",
  description:
    "Finish an upload started with attachment_upload_begin, once its curl line ran: checks the stored file against what was declared, records its sha256 and makes it part of the task (it lists from then on). Refused (unprocessable) while the bytes have not arrived or do not match. Completing it again changes nothing. Returns { attachment }.",
  mode: "write",
  scope: "write",
  input: Type.Object({ attachmentId: AttachmentIdArg }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.attachmentId, attachmentNotFound);
    await authorizeAttachment(viewerOf(principal), id);
    return id;
  },
  // NOTE: The copy runs here, after the idempotency key is reserved and before the ledger's
  // transaction, so a key the ledger refuses or replays copies nothing (Codex r9 on #234).
  stage: (_args, { principal, prepared }) =>
    freezeUpload(prepared, viewerOf(principal)),
  handler: async (_args, context) => ({
    attachment: await completeUpload(
      context.prepared,
      context.staged,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    ),
  }),
});

const ATTACHMENT_UPLOAD = defineTool({
  name: "attachment_upload",
  description:
    "Attach a file in one call, with its bytes as base64 in contentBase64: the path for an agent without a shell. Limited to 5 MB of file by default, because the bytes travel inside the call; over it the call is refused and you should use attachment_upload_begin instead. Returns { created }, the attachment. Pass idempotencyKey if you might retry: the same key never creates a second file.",
  mode: "write",
  scope: "write",
  input: Type.Object({
    taskId: TaskIdArg,
    fileName: FILE_NAME,
    contentType: CONTENT_TYPE,
    contentBase64: Type.String({
      maxLength: 200_000_000,
      description: "The file's bytes, base64 encoded.",
    }),
  }),
  prepare: async (args, { principal }) => {
    const taskId = await requireTaskToolId(
      principal.orgId,
      args.taskId,
      taskNotFound,
    );
    await authorizeAttachmentTask(viewerOf(principal), taskId);
    // NOTE: Refused here, before the ledger, from the length alone: nothing is decoded or written.
    const { inlineMaxBytes } = attachmentSettings();
    if (base64DecodedSize(args.contentBase64) > inlineMaxBytes) {
      throw new AttachmentTooLargeError(inlineMaxBytes, "inline");
    }
    return taskId;
  },
  // NOTE: The bytes go to the bucket here: after the key is reserved (a replay never uploads again)
  // and before the ledger's transaction opens, so no transaction is held across the upload (Codex r2
  // on #234). The handler then only turns the staged row READY.
  stage: (args, { principal, prepared }) =>
    stageInlineUpload(actorOf(principal), prepared, {
      fileName: args.fileName,
      contentType: args.contentType,
      base64: args.contentBase64,
    }),
  handler: async (_args, context) => ({
    created: await finishInlineUpload(
      context.staged,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    ),
  }),
});

const ATTACHMENT_URL = defineTool({
  name: "attachment_url",
  description:
    "A short-lived download URL for an attachment (it stops working after a few minutes; ask again for a new one): { url, expiresAt, disposition }. A png, jpeg, gif or webp comes inline unless download is true; anything else always as an attachment with its file name.",
  mode: "read",
  scope: "read",
  input: Type.Object({
    attachmentId: AttachmentIdArg,
    download: Type.Optional(
      Type.Boolean({ description: "Force a download even for an image." }),
    ),
  }),
  handler: async (args, { principal }) =>
    contentLink(
      viewerOf(principal),
      requireToolId(args.attachmentId, attachmentNotFound),
      args.download === true,
    ),
});

const ATTACHMENT_DELETE = defineTool({
  name: "attachment_delete",
  description:
    "Remove an attachment from its task: it leaves the list at once, and the stored file is deleted for good 7 days later (attachment_restore brings it back until then). Needs confirm: true. Returns { before, after: null }.",
  mode: "write",
  scope: "write",
  requiresConfirm: {
    undo: "The file leaves the task; attachment_restore (or a person, from the task panel) brings it back for 7 days, after which it is deleted for good.",
  },
  input: Type.Object({ attachmentId: AttachmentIdArg }),
  prepare: async (args, { principal }) => {
    const viewer = viewerOf(principal);
    const id = requireToolId(args.attachmentId, attachmentNotFound);
    await authorizeAttachment(viewer, id);
    return { id, before: await getAttachment(viewer, id) };
  },
  handler: async (_args, context) => {
    await removeAttachment(
      context.prepared.id,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    );
    return { before: context.prepared.before, after: null };
  },
});

const ATTACHMENT_RESTORE = defineTool({
  name: "attachment_restore",
  description:
    "Bring back a file attachment_delete removed, within the 7 days before it is deleted for good: it is back in the task's list. One that was not removed comes back unchanged; one already deleted for good is not_found. Returns { attachment }. Same as POST /api/v1/attachments/:id/restore.",
  mode: "write",
  scope: "write",
  input: Type.Object({ attachmentId: AttachmentIdArg }),
  prepare: async (args, { principal }) => {
    const id = requireToolId(args.attachmentId, attachmentNotFound);
    await authorizeAttachment(viewerOf(principal), id);
    return id;
  },
  handler: async (_args, context) => ({
    attachment: await restoreAttachment(
      context.prepared,
      actorOf(context.principal),
      writeClient(context),
      context.changes,
    ),
  }),
});

export const ATTACHMENT_TOOLS = [
  ATTACHMENT_LIMITS,
  TASK_ATTACHMENTS_LIST,
  ATTACHMENT_UPLOAD_BEGIN,
  ATTACHMENT_UPLOAD_COMPLETE,
  ATTACHMENT_UPLOAD,
  ATTACHMENT_URL,
  ATTACHMENT_DELETE,
  ATTACHMENT_RESTORE,
];
