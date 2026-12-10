// NOTE: fazer-ai/projects#677 (docs/portability.md 2.1, 2.4 and 3.3, phase 2). The zip of an export,
// assembled from the records phase 1 staged and the files it collected, in the layout `archive.ts`
// writes (schema.json, each entity's data/*.jsonl and csv/*.csv in the format's order with the
// attachments' bytes before their records, the icons, manifest.json last), so the reader of P5 reads
// it back. Unlike `writeProjectsArchive` it is resumable: the entries form a fixed list of steps, and
// after a step, once new parts went up, the state is checkpointed (the upload id and its parts with
// their ETags, the bytes past the last part as a carry object of the staging, every entry's offset,
// size and CRC-32, the manifest's file list so far). A run on another replica rebuilds the writer from
// the checkpoint and goes on from the next step; the staged records and the READY objects it reads
// never change, and the deflate is deterministic, so the zip it finishes is the one an unbroken run would have written.

import { Value } from "@sinclair/typebox/value";
import logger from "@/api/lib/logger";
import {
  attachmentPath,
  csvFile,
  MANIFEST_PATH,
  MAX_MANIFEST_BYTES,
  SCHEMA_FILE,
  SourceReadError,
  tagged,
} from "@/shared/portability/archive";
import {
  type CsvLookups,
  csvHeader,
  csvLine,
  emptyLookups,
} from "@/shared/portability/csv";
import {
  ENTITY_NAMES,
  type EntityName,
  type EntityRecord,
  entityFile,
  FORMAT_VERSION,
  type Manifest,
  ManifestRecord,
  renderExportSchema,
  SCHEMA_ID,
} from "@/shared/portability/format";
import {
  type ZipContent,
  type ZipSink,
  ZipWriter,
  type ZipWriterState,
} from "@/shared/portability/zip";
import type { SnapshotFiles } from "./exports.snapshot";
import {
  abortMultipart,
  completeMultipart,
  type ExportBackend,
  localPath,
  type MultipartState,
  objectSize,
  openStream,
  privateDir,
  privateFile,
  putObject,
  readAllStream,
  removeObject,
  startMultipart,
  uploadPart,
} from "./exports.storage";

export interface AssembleCheckpoint {
  step: number;
  zip: ZipWriterState;
  files: Manifest["files"];
  missing: Manifest["missing"];
  multipart: MultipartState | null;
}

export interface AssembleInput {
  backend: ExportBackend;
  // NOTE: Where phase 1 left its records: `<prefix><entity>.jsonl` and `<prefix>files.json`.
  stagingPrefix: string;
  zipKey: string;
  manifest: Pick<Manifest, "exportedAt" | "scope" | "source" | "requestedBy">;
  counts: Record<EntityName, number>;
  includeAttachments: boolean;
  checkpoint: AssembleCheckpoint | null;
  // NOTE: Called with each new checkpoint, which the caller writes to the export's row before the
  // next step starts. Answers true to go on, "yield" when it saved the checkpoint and the run should
  // stop here (its time is up; the next run resumes from it), and false when it did not save it (the
  // export ended, or the run lost its job).
  onCheckpoint: (checkpoint: AssembleCheckpoint) => Promise<boolean | "yield">;
  spoolDir?: string;
  // NOTE: Asked before every step and before every part goes up or the upload is completed: true once
  // the run lost its job (cancelled, reaped), so it stops writing at once instead of at its next
  // checkpoint, which a local zip never has.
  shouldStop?: () => boolean;
  // NOTE: The least time between two checkpoints after the first part went up: each one copies the
  // bytes past the last whole part to the staging, so a step of a few kilobytes does not pay for it.
  checkpointEveryMs?: number;
}

// NOTE: `manifest` is null when the run found the zip already complete in the bucket (a run that died
// between completing the upload and the READY write): the file is final, only its size is read back.
export type AssembleResult =
  | { done: true; manifest: Manifest | null; size: number }
  | { done: false };

const CHECKPOINT_EVERY_MS = 15_000;

// NOTE: Writes to the multipart upload in parts of exactly `partBytes`, holding what is not a whole
// part yet in memory, and the last part, of any size, at `finish()`. R2 refuses a completion whose
// parts before the last differ in size, so a part is never cut short: at a checkpoint the bytes held
// are copied to the staging as the carry, and a resumed run starts by holding them again.
export class AssemblyStoppedError extends Error {
  constructor() {
    super("exports: the assembly stopped, its run no longer holds the job");
    this.name = "AssemblyStoppedError";
  }
}

class MultipartSink implements ZipSink {
  private held: Uint8Array[] = [];
  private heldBytes = 0;

  constructor(
    private readonly key: string,
    readonly state: MultipartState,
    private readonly partBytes: number,
    private readonly shouldStop: () => boolean = () => false,
  ) {}

  private guard() {
    if (this.shouldStop()) throw new AssemblyStoppedError();
  }

  hold(bytes: Uint8Array) {
    if (bytes.length === 0) return;
    this.held.push(bytes.slice());
    this.heldBytes += bytes.length;
  }

  async write(chunk: Uint8Array) {
    this.hold(chunk);
    while (this.heldBytes >= this.partBytes) {
      this.guard();
      await uploadPart(this.key, this.state, this.take(this.partBytes));
    }
  }

  private take(count: number): Uint8Array {
    const bytes = new Uint8Array(count);
    let at = 0;
    while (at < count) {
      const chunk = this.held[0] as Uint8Array;
      const used = Math.min(chunk.length, count - at);
      bytes.set(chunk.subarray(0, used), at);
      at += used;
      if (used === chunk.length) this.held.shift();
      else this.held[0] = chunk.subarray(used);
    }
    this.heldBytes -= count;
    return bytes;
  }

  get parts(): number {
    return this.state.parts.length;
  }

  // NOTE: The held bytes, copied to `key` without letting go of them; null when nothing is held.
  async carry(key: string): Promise<{ key: string; size: number } | null> {
    if (this.heldBytes === 0) return null;
    const bytes = new Uint8Array(this.heldBytes);
    let at = 0;
    for (const chunk of this.held) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    await putObject("bucket", key, bytes);
    return { key, size: bytes.length };
  }

  async finish() {
    this.guard();
    if (this.heldBytes > 0 || this.state.parts.length === 0)
      await uploadPart(this.key, this.state, this.take(this.heldBytes));
    this.guard();
    await completeMultipart(this.key, this.state);
  }
}

class FileSink implements ZipSink {
  private writer: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null =
    null;
  constructor(
    private readonly path: string,
    private readonly shouldStop: () => boolean = () => false,
  ) {}
  async open() {
    await privateFile(this.path);
    this.writer = Bun.file(this.path).writer();
  }
  async write(chunk: Uint8Array) {
    if (this.shouldStop()) throw new AssemblyStoppedError();
    await this.writer?.write(chunk);
  }
  async finish() {
    const writer = this.writer;
    this.writer = null;
    await writer?.end();
  }
  // NOTE: On a failed or stopped run, so the descriptor of a partial zip is let go (an unlinked file
  // keeps its disk space while it is open). A no-op after `finish`.
  async close() {
    const writer = this.writer;
    this.writer = null;
    try {
      await writer?.end();
    } catch {
      // NOTE: Nothing to keep from a partial zip's last flush.
    }
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  return value;
}

export const PART_BYTES = 8 * 1024 * 1024;
const MIB = 1024 * 1024;
// NOTE: S3 and R2 take at most 10,000 parts; the size is chosen to stay well under it.
const MAX_PARTS = 9000;

// NOTE: One part size for the whole upload, chosen before the first part from an upper bound of the
// zip (every attachment's bytes, and three times the staged records, for the data and the CSV with
// room to spare), so an export past 78 GiB still fits in the part count; it lives in the checkpoint,
// and a resumed run uses the same.
async function partSizeFor(
  input: AssembleInput,
  files: SnapshotFiles,
): Promise<number> {
  let bound = 0;
  if (input.includeAttachments)
    for (const file of files.attachments) bound += file.size ?? 0;
  for (const entity of ENTITY_NAMES)
    bound +=
      3 * ((await objectSize(`${input.stagingPrefix}${entity}.jsonl`)) ?? 0);
  bound += files.icons.length * MIB;
  const needed = Math.ceil(bound / MAX_PARTS / MIB) * MIB;
  return Math.max(PART_BYTES, needed);
}

type Step =
  | { kind: "schema" }
  | { kind: "attachment"; index: number }
  | { kind: "data"; entity: EntityName }
  | { kind: "csv"; entity: EntityName }
  | { kind: "icon"; index: number }
  | { kind: "manifest" };

function plan(files: SnapshotFiles, includeAttachments: boolean): Step[] {
  const steps: Step[] = [{ kind: "schema" }];
  for (const entity of ENTITY_NAMES) {
    if (entity === "attachments" && includeAttachments)
      files.attachments.forEach((_, index) => {
        steps.push({ kind: "attachment", index });
      });
    steps.push({ kind: "data", entity }, { kind: "csv", entity });
  }
  files.icons.forEach((_, index) => {
    steps.push({ kind: "icon", index });
  });
  steps.push({ kind: "manifest" });
  return steps;
}

async function* lines(
  stream: AsyncIterable<Uint8Array>,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    rest += decoder.decode(chunk, { stream: true });
    let at = rest.indexOf("\n");
    while (at >= 0) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      if (line.length > 0) yield line;
      at = rest.indexOf("\n");
    }
  }
  rest += decoder.decode();
  if (rest.length > 0) yield rest;
}

export async function assembleExport(
  input: AssembleInput,
): Promise<AssembleResult> {
  const opened: FileSink[] = [];
  try {
    return await assembleRun(input, opened);
  } finally {
    for (const sink of opened) await sink.close();
  }
}

async function assembleRun(
  input: AssembleInput,
  opened: FileSink[],
): Promise<AssembleResult> {
  const { backend } = input;
  const staged = (entity: EntityName) =>
    `${input.stagingPrefix}${entity}.jsonl`;
  const stagedStream = async (key: string) => {
    const stream = await openStream(backend, key);
    if (!stream) throw new Error(`exports: staged ${key} is missing`);
    return stream;
  };
  const files = JSON.parse(
    new TextDecoder().decode(
      await readAllStream(
        await stagedStream(`${input.stagingPrefix}files.json`),
      ),
    ),
  ) as SnapshotFiles;

  // NOTE: The CSVs name people by handle and labels by title, from the staged records (2.4).
  const lookups: CsvLookups = emptyLookups();
  for await (const line of lines(await stagedStream(staged("people")))) {
    const person = JSON.parse(line) as EntityRecord<"people">;
    lookups.handles.set(person.id, person.handle);
  }
  for await (const line of lines(await stagedStream(staged("labels")))) {
    const label = JSON.parse(line) as EntityRecord<"labels">;
    lookups.labels.set(label.id, label.title);
  }

  const checkpoint: AssembleCheckpoint = input.checkpoint ?? {
    step: 0,
    zip: { offset: 0, entries: [] },
    files: [],
    missing: [],
    multipart: null,
  };
  // NOTE: A run that died after completing the upload and before the row went READY left the final
  // object, and its upload id is spent: the zip is done, and only its size is read back.
  if (backend === "bucket" && checkpoint.multipart) {
    const size = await objectSize(input.zipKey);
    if (size !== null) return { done: true, manifest: null, size };
  }
  if (backend === "bucket" && !checkpoint.multipart) {
    // NOTE: Everything that can fail before the upload's id is saved runs before it is opened.
    const partBytes = await partSizeFor(input, files);
    const multipart: MultipartState = {
      ...(await startMultipart(input.zipKey)),
      partBytes,
    };
    checkpoint.multipart = multipart;
    // NOTE: An upload whose id no checkpoint holds would be left in the bucket: when the first save is
    // refused (the export ended, or the run lost its job) or fails, it is aborted here. Only a process
    // that dies between the two calls leaves one, for the bucket's lifecycle rule (3.6).
    let answer: boolean | "yield";
    try {
      answer = await input.onCheckpoint(structuredClone(checkpoint));
    } catch (error) {
      await abortMultipart(input.zipKey, multipart.uploadId).catch(() => {});
      throw error;
    }
    if (answer === false) {
      await abortMultipart(input.zipKey, multipart.uploadId);
      return { done: false };
    }
    if (answer === "yield") return { done: false };
  }
  // NOTE: The spool of large entries is local to whichever replica runs this, so it is made here on
  // every run, not only by the run that staged.
  if (input.spoolDir) await privateDir(input.spoolDir);
  let sink: MultipartSink | FileSink;
  if (backend === "bucket") {
    const multipart = checkpoint.multipart as MultipartState;
    const bucketSink = new MultipartSink(
      input.zipKey,
      multipart,
      multipart.partBytes ?? PART_BYTES,
      input.shouldStop,
    );
    if (multipart.carry) {
      const stream = await openStream("bucket", multipart.carry.key);
      if (!stream)
        throw new Error("exports: the checkpoint's carry is missing");
      const bytes = await readAllStream(stream);
      if (bytes.length !== multipart.carry.size)
        throw new Error("exports: the checkpoint's carry has another size");
      bucketSink.hold(bytes);
    }
    sink = bucketSink;
  } else {
    const fileSink = new FileSink(localPath(input.zipKey), input.shouldStop);
    opened.push(fileSink);
    await fileSink.open();
    sink = fileSink;
  }
  const checkpointEveryMs = input.checkpointEveryMs ?? CHECKPOINT_EVERY_MS;
  let checkpointedParts = checkpoint.multipart?.parts.length ?? 0;
  let checkpointedAt = Date.now();
  // NOTE: With no bucket there is no checkpoint: the export is one run, which starts over.
  if (backend === "dir") {
    checkpoint.step = 0;
    checkpoint.zip = { offset: 0, entries: [] };
    checkpoint.files = [];
    checkpoint.missing = [];
  }
  const zip = new ZipWriter(sink, {
    modified: new Date(input.manifest.exportedAt),
    resume: checkpoint.zip,
    spoolDir: input.spoolDir,
  });
  const missingIds = new Set(checkpoint.missing.map((m) => m.attachmentId));
  const add = async (path: string, content: ZipContent) => {
    const info = await zip.add(path, content);
    checkpoint.files.push({ path, size: info.size, sha256: info.sha256 });
  };
  const encoder = new TextEncoder();

  const steps = plan(files, input.includeAttachments);
  for (let index = checkpoint.step; index < steps.length; index++) {
    if (input.shouldStop?.()) throw new AssemblyStoppedError();
    const step = steps[index] as Step;
    switch (step.kind) {
      case "schema":
        await add(SCHEMA_FILE, renderExportSchema());
        break;
      case "attachment": {
        const file = files.attachments[step.index];
        if (!file) break;
        // NOTE: Opening the object is reading the source too: a denial or a dropped connection at the
        // check puts the file in `missing` like one that fails mid-read.
        let stream: Awaited<ReturnType<typeof openStream>>;
        try {
          stream = await openStream(backend, file.storageKey);
        } catch (error) {
          logger.warn(
            { err: error, attachmentId: file.id },
            "exports: an attachment could not be opened",
          );
          stream = null;
        }
        if (!stream) {
          missingIds.add(file.id);
          checkpoint.missing.push({
            attachmentId: file.id,
            reason: "object_unreadable",
          });
          break;
        }
        // NOTE: The path the record names; phase 1 wrote it from the same id and name. The writer
        // spools an entry whole before it emits a byte, so an object that fails mid-read (removed
        // after the check, a dropped connection) leaves the zip as it was and goes in `missing`; a
        // failure of the zip's own output still fails the run.
        try {
          await add(attachmentPath(file.id, file.fileName), tagged(stream));
        } catch (error) {
          if (!(error instanceof SourceReadError)) throw error;
          missingIds.add(file.id);
          checkpoint.missing.push({
            attachmentId: file.id,
            reason: "object_unreadable",
          });
        }
        break;
      }
      case "data": {
        const source = await stagedStream(staged(step.entity));
        const patch = step.entity === "attachments";
        await add(
          entityFile(step.entity),
          (async function* () {
            for await (const line of lines(source)) {
              if (!patch) {
                yield encoder.encode(`${line}\n`);
                continue;
              }
              const record = JSON.parse(line) as EntityRecord<"attachments">;
              if (!input.includeAttachments || missingIds.has(record.id))
                record.path = null;
              yield encoder.encode(`${JSON.stringify(record)}\n`);
            }
          })(),
        );
        break;
      }
      case "csv": {
        const source = await stagedStream(staged(step.entity));
        const entity = step.entity;
        const patch = entity === "attachments";
        await add(
          csvFile(entity),
          (async function* () {
            yield encoder.encode(csvHeader(entity));
            for await (const line of lines(source)) {
              const record = JSON.parse(line) as EntityRecord<EntityName>;
              if (patch) {
                const a = record as EntityRecord<"attachments">;
                if (!input.includeAttachments || missingIds.has(a.id))
                  a.path = null;
              }
              yield encoder.encode(csvLine(entity, record, lookups));
            }
          })(),
        );
        break;
      }
      case "icon": {
        const icon = files.icons[step.index];
        if (!icon) break;
        if (icon.staged) {
          await add(
            icon.path,
            await stagedStream(`${input.stagingPrefix}${icon.staged}`),
          );
          break;
        }
        if (!icon.storageKey) break;
        const stream = await openStream(backend, icon.storageKey);
        if (stream) await add(icon.path, stream);
        break;
      }
      case "manifest": {
        const manifest: Manifest = {
          formatVersion: FORMAT_VERSION,
          $schema: SCHEMA_ID,
          ...input.manifest,
          counts: input.counts,
          files: checkpoint.files,
          missing: checkpoint.missing,
        };
        if (!Value.Check(ManifestRecord, manifest)) {
          const first = Value.Errors(ManifestRecord, manifest).First();
          throw new Error(
            `export: manifest is outside the format at ${first?.path}`,
          );
        }
        // NOTE: Keys sorted at every level: a resumed build reads `source` and `counts` back from jsonb,
        // which keeps no key order, and the same snapshot must give the same bytes and checksum.
        const manifestText = `${JSON.stringify(canonical(manifest), null, 2)}\n`;
        // NOTE: The reader's own limit: a manifest it would refuse fails the build instead of making
        // a READY archive nobody can import.
        if (encoder.encode(manifestText).byteLength > MAX_MANIFEST_BYTES)
          throw new Error(
            "export: the manifest is larger than the reader takes",
          );
        await zip.add(MANIFEST_PATH, manifestText);
        await zip.finish();
        const size = (await zip.state()).offset;
        await sink.finish();
        return { done: true, manifest, size };
      }
    }
    checkpoint.step = index + 1;
    if (
      sink instanceof MultipartSink &&
      sink.parts > checkpointedParts &&
      Date.now() - checkpointedAt >= checkpointEveryMs
    ) {
      const multipart = checkpoint.multipart as MultipartState;
      const previous = multipart.carry?.key ?? null;
      // NOTE: A key of its own per write, published only by the fenced checkpoint: a stale run that
      // reaches the same step cannot overwrite the carry a newer run saved.
      multipart.carry = await sink.carry(
        `${input.stagingPrefix}carry-${checkpoint.step}-${crypto.randomUUID()}`,
      );
      checkpoint.zip = await zip.state();
      checkpointedParts = sink.parts;
      checkpointedAt = Date.now();
      const answer = await input.onCheckpoint(structuredClone(checkpoint));
      // NOTE: A refused checkpoint published nothing, so its carry is nobody's: it goes now, since the
      // row may already be cleaned. "yield" saved it.
      if (answer === false && multipart.carry)
        await removeObject("bucket", multipart.carry.key).catch(() => {});
      // NOTE: A saved checkpoint (continue or yield) names the new carry, so the one it replaced is no
      // longer needed for a resume. A failed delete is left for the export's own cleanup.
      if (answer !== false && previous && previous !== multipart.carry?.key)
        await removeObject("bucket", previous).catch(() => {});
      if (answer !== true) return { done: false };
    }
  }
  throw new Error("export: the assembly ended without its manifest");
}
