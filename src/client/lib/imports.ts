import { api } from "@/client/lib/api";
import { sendToBucket } from "@/client/lib/attachments";
import { ApiError, idempotencyHeaders, unwrap } from "@/client/lib/tasks";

type EdenAnswer<T> = { data: T; error: unknown };

// NOTE: fazer-ai/projects#976 (docs/portability.md 10.1). The client's side of an import of our own
// format: the three steps of the upload (the run, the address to send the zip to, the complete that
// reads it into a plan), the people mapped by hand, the apply, the cancel and the undo. Types come from
// the Eden treaty (docs/eden-treaty.md).

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;
type DataOf<F extends (...args: never[]) => Promise<{ data: unknown }>> = Ok<
  Awaited<ReturnType<F>>["data"]
>;
type RunRoute = ReturnType<typeof api.api.v1.imports>;

export type ImportRun = DataOf<typeof api.api.v1.imports.get>["data"][number];
export type ImportDetail = DataOf<RunRoute["get"]>;
export type ImportPlan = NonNullable<ImportRun["plan"]>;
export type PlannedPerson = ImportPlan["people"][number];
export type UndoPreview = DataOf<RunRoute["undo"]["get"]>;

// NOTE: a run carries its own `error` (why it failed or was refused), which `unwrap` would read as the
// API's refusal: an answer that came with a 2xx is the run, whatever it says (Codex r2 on #978).
function read<T>(result: EdenAnswer<T>): Ok<T> {
  if (result.error || result.data === null || typeof result.data !== "object")
    return unwrap(result as never) as Ok<T>;
  return result.data as Ok<T>;
}

// NOTE: past this size the browser does not read the whole file to hash it (it would hold all of it in
// memory); the size alone binds the address, and the complete checks the bytes it received.
const HASH_UP_TO_BYTES = 256 * 1024 * 1024;

export async function sha256Of(file: Blob): Promise<string | undefined> {
  if (file.size > HASH_UP_TO_BYTES) return undefined;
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

// NOTE: the list is an envelope, not a run: a 2xx without its array (a proxy's JSON page) is an error,
// never a list (Codex r16 on #978).
export async function listImports(): Promise<ImportRun[]> {
  const list = read(await api.api.v1.imports.get()).data;
  if (!Array.isArray(list)) throw new ApiError(0, null, { unreadable: true });
  return list;
}

export async function readImport(id: string): Promise<ImportDetail> {
  return read(await api.api.v1.imports({ id }).get());
}

// NOTE: The run is created first, so a failure after it leaves a run the list shows and the person can
// cancel; `onRun` hands it to the screen as soon as it exists.
export async function uploadImport(
  file: File,
  options: { withoutFiles: boolean },
  onRun: (run: ImportRun) => void,
  onProgress: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<ImportRun> {
  const run = read(
    await api.api.v1.imports.post({
      source: "projects",
      input: { upload: true },
      ...(options.withoutFiles ? { options: { withoutFiles: true } } : {}),
    }),
  );
  onRun(run);
  const sha256 = await sha256Of(file);
  const begun = read(
    await api.api.v1
      .imports({ id: run.id })
      .upload.begin.post({ size: file.size, ...(sha256 ? { sha256 } : {}) }),
  );
  await sendToBucket(begun.upload, file, onProgress, signal);
  onProgress(1);
  return read(await api.api.v1.imports({ id: run.id }).upload.complete.post());
}

export async function mapPeople(
  id: string,
  people: Record<string, string | null>,
): Promise<ImportRun> {
  return read(await api.api.v1.imports({ id }).mapping.put({ people }));
}

// NOTE: one key per press, so a retry of the same press replays the first answer. `parentId`, the
// shared project the archive's root projects go under (null for the root), only on the first apply of
// an organization's run: a resume keeps the one it wrote under.
export async function applyImport(
  id: string,
  key: string,
  parentId?: string | null,
): Promise<ImportRun> {
  return read(
    await api.api.v1
      .imports({ id })
      .apply.post(
        parentId === undefined ? undefined : { parentId },
        idempotencyHeaders(key),
      ),
  );
}

export async function cancelImport(id: string): Promise<ImportRun> {
  return read(await api.api.v1.imports({ id }).delete());
}

export async function previewUndo(id: string): Promise<UndoPreview> {
  return read(await api.api.v1.imports({ id }).undo.get());
}

// NOTE: `seenFinishedAt`, the run's finish as the preview read it: the server refuses the undo of a run
// that finished again since (`undo_preview_stale`).
export async function undoImport(
  id: string,
  key: string,
  seenFinishedAt?: string | null,
): Promise<ImportRun> {
  return read(
    await api.api.v1
      .imports({ id })
      .undo.post(
        seenFinishedAt ? { seenFinishedAt } : undefined,
        idempotencyHeaders(key),
      ),
  );
}
