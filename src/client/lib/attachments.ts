import { api, appFetch } from "@/client/lib/api";
import { withOrganizationParam } from "@/client/lib/pageOrganization";
import { announceStorageChanged } from "@/client/lib/storageChanged";
import { changingPart } from "@/client/lib/taskParts";
import { ApiError, idempotencyHeaders, unwrap } from "@/client/lib/tasks";

// The client's side of task attachments (fazer-ai/projects#210, docs/attachments.md): the three steps
// of an upload, where the bytes go from the browser straight to the bucket through a presigned PUT
// (an XMLHttpRequest, since `fetch` reports no upload progress), and the reads. Types come from the
// Eden treaty (docs/eden-treaty.md).

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;
type DataOf<F extends (...args: never[]) => Promise<{ data: unknown }>> = Ok<
  Awaited<ReturnType<F>>["data"]
>;
type TaskRoute = ReturnType<typeof api.api.v1.tasks>;

export type AttachmentLimits = DataOf<typeof api.api.v1.attachments.limits.get>;
export type Attachment = DataOf<
  TaskRoute["attachments"]["get"]
>["data"][number];
type Begun = DataOf<TaskRoute["attachments"]["post"]>;
type PresignedUpload = NonNullable<Begun["upload"]>;

export async function fetchAttachmentLimits(): Promise<AttachmentLimits> {
  return unwrap(await api.api.v1.attachments.limits.get());
}

export async function fetchAttachments(taskId: string): Promise<Attachment[]> {
  return unwrap(await api.api.v1.tasks({ id: taskId }).attachments.get()).data;
}

// NOTE: fazer-ai/projects#268. The inline link the viewer frames a PDF from, or plays an audio or a video
// from (#294), on the bucket's origin; never put in a page or in markdown, since it dies in minutes.
export async function fetchAttachmentPreview(
  id: string,
  signal?: AbortSignal,
): Promise<{ url: string; expiresAt: string }> {
  return unwrap(
    await api.api.v1.attachments({ id }).preview.get({ fetch: { signal } }),
  );
}

// NOTE: The content route asked for a download, which makes even an image an attachment with its
// original name.
export function attachmentDownloadUrl(url: string): string {
  return withOrganizationParam(`${url.split("?")[0]}?download=1`);
}

export async function removeAttachment(id: string): Promise<void> {
  unwrap(
    await api.api.v1
      .attachments({ id })
      .delete(undefined, idempotencyHeaders()),
  );
}

// NOTE: takes the file, not its id, so the task whose files change is the file's own
// (`taskParts.ts`), never one a caller passes beside it.
export async function restoreAttachment(
  attachment: Pick<Attachment, "id" | "taskId">,
): Promise<void> {
  await changingPart(attachment.taskId, "attachments", async () =>
    unwrap(
      await api.api.v1
        .attachments({ id: attachment.id })
        .restore.post(undefined, idempotencyHeaders()),
    ),
  );
}

// NOTE: The file's SHA-256, which binds the upload URL to these exact bytes. `crypto.subtle` exists
// only in a secure context (HTTPS or localhost); elsewhere the upload goes without it.
export async function sha256Of(file: Blob): Promise<string | undefined> {
  if (typeof crypto === "undefined" || !crypto.subtle) return undefined;
  try {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      await file.arrayBuffer(),
    );
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return undefined;
  }
}

// NOTE: Straight to the bucket, with the headers the URL was signed with. A refusal there (an expired
// URL, a mismatch) is an ApiError with the bucket's status.
export function sendToBucket(
  upload: Pick<PresignedUpload, "method" | "url" | "headers">,
  file: Blob,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(upload.method, upload.url);
    for (const [name, value] of Object.entries(upload.headers)) {
      xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(event.loaded / event.total);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new ApiError(xhr.status, null));
    };
    xhr.onerror = () => reject(new ApiError(0, null));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

// NOTE: The three steps: declare (refused at once when over the limit), send the bytes to the bucket,
// complete. One Idempotency-Key per file, for its declaration. Marked as a change to the task's files
// (`taskParts.ts`) for every caller: the panel's section and a paste into a description or comment.
export function uploadAttachment(
  taskId: string,
  file: File,
  onProgress: (fraction: number) => void = () => {},
): Promise<Attachment> {
  return changingPart(taskId, "attachments", () =>
    // NOTE: fazer-ai/projects#843. Sent or refused, the storage banner reads the use again.
    upload(taskId, file, onProgress).finally(announceStorageChanged),
  );
}

async function upload(
  taskId: string,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<Attachment> {
  const sha256 = await sha256Of(file);
  const begun = unwrap(
    await api.api.v1.tasks({ id: taskId }).attachments.post(
      {
        fileName: file.name || "arquivo",
        contentType: file.type || "application/octet-stream",
        size: file.size,
        ...(sha256 ? { sha256 } : {}),
      },
      idempotencyHeaders(),
    ),
  );
  if (!begun.upload) return begun.attachment;
  await sendToBucket(begun.upload, file, onProgress);
  onProgress(1);
  return unwrap(
    await api.api.v1
      .attachments({ id: begun.attachment.id })
      .complete.post(undefined, idempotencyHeaders()),
  ).attachment;
}

// NOTE: How a pasted or dropped file is referenced in markdown: by the app's URL, which checks who
// reads it. A file that previews (png, jpeg, gif, webp) is embedded; any other is a link, which
// `MarkdownView` draws as a file chip.
export function attachmentMarkdown(attachment: Attachment): string {
  const alt = attachment.fileName.replace(/[[\]]/g, "");
  return attachment.preview
    ? `![${alt}](${attachment.url})`
    : `[${alt}](${attachment.url})`;
}

export { formatByteRange, formatBytes } from "@/shared/bytes";

export interface AttachmentText {
  text: string;
  // NOTE: the whole file's size and the bytes of it `text` holds, both in bytes.
  size: number;
  shownBytes: number;
  truncated: boolean;
}

// NOTE: fazer-ai/projects#294. A text, code, markdown, CSV or JSON file's text from the app's own text
// route (at most its first 1 MiB), through `appFetch` and not the Eden client: Eden turns a text body
// that reads like a number, a boolean or a date into one, and a file has to arrive exactly as it is.
// Line endings are normalized here, once, to `\n` (Codex r3 on #299): every preview after this (text
// lines, CSV rows, the markdown budget) reads one kind of break, so a CR-only file cannot slip past
// the render budget.
export async function fetchAttachmentText(
  id: string,
  signal?: AbortSignal,
): Promise<AttachmentText> {
  const response = await appFetch(
    `/api/v1/attachments/${encodeURIComponent(id)}/text`,
    { signal },
  );
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;
    // NOTE: the answer arrived and its body could not be read: the server's fault, not the connection's.
    throw new ApiError(response.status, null, {
      cause: error,
      unreadable: true,
    });
  }
  const text = raw.replace(/\r\n?/g, "\n");
  const header = (name: string) => {
    const value = Number(response.headers.get(name));
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const shownBytes =
    header("x-attachment-shown") ?? new TextEncoder().encode(text).byteLength;
  return {
    text,
    size: header("x-attachment-size") ?? shownBytes,
    shownBytes,
    truncated: response.headers.get("x-attachment-truncated") === "1",
  };
}
