// NOTE: Our archive, end to end (docs/portability.md 2.1, 2.4 and 9; fazer-ai/projects#676).
// `writeProjectsArchive` turns records into the zip: schema.json, data/*.jsonl, csv/*.csv, the
// attachments and icons, and manifest.json last, with the size and SHA-256 of every other file.
// `readProjectsArchive` reads one back under the limits of section 9 and parses it into the neutral
// model, the same shape every other source becomes (5.1). Both are pure over a sink and a source,
// so P6's job and P7's import supply the bucket and the files.

import { Value } from "@sinclair/typebox/value";
import {
  type CsvLookups,
  csvHeader,
  csvLine,
  emptyLookups,
} from "@/shared/portability/csv";
import {
  ENTITIES,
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
  emptyNeutralModel,
  type Loss,
  type NeutralModel,
} from "@/shared/portability/neutral";
import {
  checkFormatVersion,
  dropUnknownFields,
} from "@/shared/portability/version";
import {
  ArchiveError,
  DEFAULT_MAX_LINE_BYTES,
  jsonLines,
  type ZipContent,
  type ZipLimits,
  ZipReader,
  type ZipSink,
  type ZipSource,
  ZipWriter,
  type ZipWriterOptions,
} from "@/shared/portability/zip";
import { SNIFF_BYTES, sniffedType, verifiedContentType } from "./sniff";

export const csvFile = (entity: EntityName) => `csv/${entity}.csv`;
export const MANIFEST_PATH = "manifest.json";
export const SCHEMA_FILE = "schema.json";
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_FILE_NAME_BYTES = 200;

// NOTE: A file name as it goes under attachments/<id>/ (2.1): no separators, no control characters,
// no `.` or `..` of its own, at most 200 bytes of UTF-8 cut on a character. What is left empty is
// `file`. The original name stays in the record's `fileName`.
export function sanitizeFileName(name: string): string {
  let clean = name
    .normalize("NFC")
    .replace(/[/\\]/g, "_")
    .replace(/\p{Cc}/gu, "")
    .trim()
    .replace(/^\.+$/, "")
    // NOTE: No `..` anywhere in the name (docs/portability.md 2.1), not only as the whole of it.
    .replace(/\.{2,}/g, "_");
  const encoder = new TextEncoder();
  while (encoder.encode(clean).length > MAX_FILE_NAME_BYTES) {
    clean = Array.from(clean).slice(0, -1).join("");
  }
  return clean || "file";
}

export const attachmentPath = (id: string, fileName: string) =>
  `attachments/${id}/${sanitizeFileName(fileName)}`;

type Many<T> = Iterable<T> | AsyncIterable<T>;

export interface ArchiveInput {
  manifest: Pick<Manifest, "exportedAt" | "scope" | "source" | "requestedBy">;
  data: { [E in EntityName]?: Many<EntityRecord<E>> };
  // NOTE: The bytes of an attachment, or null when its object could not be read (the record then goes
  // with `path: null` and the manifest lists it under `missing`, 3.3). Called once per attachment
  // record, in order, only when `includeAttachments` is not false.
  attachmentContent?: (
    record: EntityRecord<"attachments">,
  ) => Promise<ZipContent | null> | ZipContent | null;
  includeAttachments?: boolean;
  // NOTE: Project icons, by the path the project record names (`icons/<id>.<ext>`).
  icons?: Many<{ path: string; content: ZipContent }>;
}

export interface ArchiveSummary {
  manifest: Manifest;
}

export function assertRecord(
  entity: EntityName,
  record: unknown,
  index: number,
) {
  if (Value.Check(ENTITIES[entity], record)) return;
  const first = Value.Errors(ENTITIES[entity], record).First();
  throw new Error(
    `export: ${entity} record ${index} is outside the format at ${first?.path ?? "/"}: ${first?.message ?? "invalid"}`,
  );
}

// NOTE: The writer never writes a record the reader would refuse: each one is checked against its
// schema on the way in, and a failure is a bug in whoever built it, so it throws instead of writing
// half an archive.
export async function writeProjectsArchive(
  sink: ZipSink,
  input: ArchiveInput,
  options: ZipWriterOptions = {},
): Promise<ArchiveSummary> {
  const zip = new ZipWriter(sink, {
    modified: new Date(input.manifest.exportedAt),
    ...options,
  });
  const files: Manifest["files"] = [];
  const counts = Object.fromEntries(ENTITY_NAMES.map((e) => [e, 0]));
  const missing: Manifest["missing"] = [];
  const lookups: CsvLookups = emptyLookups();
  const add = async (path: string, content: ZipContent) => {
    const info = await zip.add(path, content);
    files.push({ path, size: info.size, sha256: info.sha256 });
  };

  await add(SCHEMA_FILE, renderExportSchema());
  const includeAttachments = input.includeAttachments !== false;
  const encoder = new TextEncoder();
  // NOTE: Records are consumed once: each line goes into the JSON Lines entry as it is read and its
  // CSV row into a spool, so the export holds one entry's worth at a time, never the organization.
  // Attachments are the exception, kept whole: each file is its own entry, written before the
  // records that name them, and the records themselves are small.
  for (const entity of ENTITY_NAMES) {
    const records = (input.data[entity] ?? []) as AsyncIterable<
      EntityRecord<EntityName>
    >;
    const csv = zip.spool();
    try {
      await csv.push(encoder.encode(csvHeader(entity)));
      let index = 0;
      const accept = async (record: EntityRecord<EntityName>) => {
        assertRecord(entity, record, index++);
        if (entity === "people") {
          const person = record as EntityRecord<"people">;
          lookups.handles.set(person.id, person.handle);
        }
        if (entity === "labels") {
          const label = record as EntityRecord<"labels">;
          lookups.labels.set(label.id, label.title);
        }
        await csv.push(encoder.encode(csvLine(entity, record, lookups)));
        return encoder.encode(`${JSON.stringify(record)}\n`);
      };
      if (entity === "attachments") {
        const kept: Uint8Array[] = [];
        for await (const original of records) {
          const record = await withAttachment(
            original as EntityRecord<"attachments">,
            includeAttachments ? input.attachmentContent : undefined,
            add,
            missing,
          );
          kept.push(await accept(record));
        }
        await add(entityFile(entity), kept);
      } else {
        await add(
          entityFile(entity),
          (async function* () {
            for await (const record of records) yield await accept(record);
          })(),
        );
      }
      counts[entity] = index;
      await add(csvFile(entity), csv.read());
    } finally {
      await csv.dispose();
    }
  }
  for await (const icon of (input.icons ?? []) as AsyncIterable<{
    path: string;
    content: ZipContent;
  }>) {
    if (!icon.path.startsWith("icons/"))
      throw new Error(`export: icon path ${icon.path} is outside icons/`);
    await add(icon.path, icon.content);
  }
  const manifest: Manifest = {
    formatVersion: FORMAT_VERSION,
    $schema: SCHEMA_ID,
    ...input.manifest,
    counts,
    files,
    missing,
  };
  if (!Value.Check(ManifestRecord, manifest)) {
    const first = Value.Errors(ManifestRecord, manifest).First();
    throw new Error(`export: manifest is outside the format at ${first?.path}`);
  }
  await zip.add(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
  await zip.finish();
  return { manifest };
}

async function withAttachment(
  record: EntityRecord<"attachments">,
  content: ArchiveInput["attachmentContent"],
  add: (path: string, content: ZipContent) => Promise<void>,
  missing: Manifest["missing"],
): Promise<EntityRecord<"attachments">> {
  if (!content) return { ...record, path: null };
  const bytes = await content(record);
  if (bytes === null) {
    missing.push({ attachmentId: record.id, reason: "object_unreadable" });
    return { ...record, path: null };
  }
  const path = attachmentPath(record.id, record.fileName);
  // NOTE: A streamed object can fail after it started (the sweep removed it, the bucket dropped the
  // connection). The writer spools an entry whole before it emits a byte, so a failure of the source
  // leaves the archive as it was, and the file goes in `missing` like one that never opened; a
  // failure of the archive's own output still ends the export.
  try {
    await add(
      path,
      typeof bytes === "string" || bytes instanceof Uint8Array
        ? bytes
        : tagged(bytes),
    );
  } catch (error) {
    if (!(error instanceof SourceReadError)) throw error;
    missing.push({ attachmentId: record.id, reason: "object_unreadable" });
    return { ...record, path: null };
  }
  return { ...record, path };
}

export class SourceReadError extends Error {}

export async function* tagged(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const iterator =
    Symbol.asyncIterator in source
      ? source[Symbol.asyncIterator]()
      : source[Symbol.iterator]();
  while (true) {
    let next: IteratorResult<Uint8Array>;
    try {
      next = await iterator.next();
    } catch (error) {
      throw new SourceReadError(String(error));
    }
    if (next.done) return;
    yield next.value;
  }
}

export interface ReadOptions {
  limits?: Partial<ZipLimits>;
  maxLineBytes?: number;
}

export type ArchiveData = { [E in EntityName]: EntityRecord<E>[] };

export interface ReadResult {
  manifest: Manifest;
  // NOTE: The records as validated (fields of a newer minor already dropped), for whoever needs them
  // as they are; the plan and the writer read `model`.
  data: ArchiveData;
  model: NeutralModel;
  losses: Loss[];
  newerMinor: boolean;
}

async function* hashing(
  chunks: AsyncIterable<Uint8Array>,
  hash: Bun.CryptoHasher,
  counter: { size: number },
): AsyncIterable<Uint8Array> {
  for await (const chunk of chunks) {
    hash.update(chunk);
    counter.size += chunk.length;
    yield chunk;
  }
}

// NOTE: Section 9, in the order it reads: the central directory under the entry limits, the
// manifest and its version (a newer major refused naming the version, an older one walked up the
// upgraders), each data file line by line against its schema and its hash in the manifest, then each
// attachment's bytes against the SHA-256 and size of its record. A data file that disagrees with
// the manifest refuses the archive; an attachment that disagrees with its record goes in as a loss
// and stays out of the model, so its bytes are never taken as the original.
export async function readProjectsArchive(
  source: ZipSource,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const zip = await ZipReader.open(source, options.limits);
  const maxLine = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  const losses: Loss[] = [];

  const manifestEntry = zip.get(MANIFEST_PATH);
  if (!manifestEntry)
    throw new ArchiveError(
      "missing_entry",
      "the archive has no manifest.json",
      MANIFEST_PATH,
    );
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        await zip.readAll(manifestEntry, MAX_MANIFEST_BYTES),
      ),
    );
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError(
      "invalid_manifest",
      "manifest.json is not JSON",
      MANIFEST_PATH,
    );
  }
  const version = checkFormatVersion(
    (rawManifest as { formatVersion?: unknown } | null)?.formatVersion,
  );
  if (!version.ok)
    throw new ArchiveError(version.code, version.message, MANIFEST_PATH);
  // TODO: Format 1 is the only major, so `checkFormatVersion` refuses anything older and there is
  // nothing to upgrade. With format 2.0.0, an archive of major 1 is read raw, passed through
  // `UPGRADERS` (version.ts) and only then validated against this release's schemas.
  if (version.upgrades > 0)
    throw new ArchiveError(
      "no_upgrader",
      `format ${version.version.major}.x needs an upgrader`,
      MANIFEST_PATH,
    );

  const clean = (
    schema: (typeof ENTITIES)[EntityName] | typeof ManifestRecord,
    value: unknown,
    ref: string,
  ) => {
    if (!version.newerMinor) return value;
    const { value: kept, dropped } = dropUnknownFields(schema, value);
    for (const field of dropped)
      losses.push({
        kind: "unknown_field",
        sourceRef: ref,
        detail: `${field.path} was written by format ${version.version.major}.${version.version.minor}, which this release does not read`,
      });
    return kept;
  };

  const manifestValue = clean(ManifestRecord, rawManifest, MANIFEST_PATH);
  if (!Value.Check(ManifestRecord, manifestValue)) {
    const first = Value.Errors(ManifestRecord, manifestValue).First();
    throw new ArchiveError(
      "invalid_manifest",
      `manifest.json is outside the format at ${first?.path ?? "/"}: ${first?.message ?? "invalid"}`,
      MANIFEST_PATH,
    );
  }
  const manifest = manifestValue as Manifest;
  const listed = new Map(manifest.files.map((f) => [f.path, f]));

  const data = Object.fromEntries(
    ENTITY_NAMES.map((e) => [e, []]),
  ) as unknown as ArchiveData;
  for (const entity of ENTITY_NAMES) {
    const path = entityFile(entity);
    const entry = zip.get(path);
    const expected = manifest.counts[entity] ?? 0;
    if (!entry) {
      if (expected === 0) continue;
      throw new ArchiveError("missing_entry", `${path} is missing`, path);
    }
    const hash = new Bun.CryptoHasher("sha256");
    const counter = { size: 0 };
    let lineNumber = 0;
    const records = data[entity] as unknown[];
    // NOTE: Every reference in the archive is by id, so an id twice makes the second record ambiguous:
    // which of two attachments `300` was verified, which task a comment belongs to.
    const ids = new Set<string>();
    for await (const line of jsonLines(
      hashing(zip.stream(entry), hash, counter),
      maxLine,
      path,
    )) {
      lineNumber++;
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new ArchiveError(
          "invalid_record",
          `${path} line ${lineNumber} is not JSON`,
          path,
        );
      }
      const value = clean(ENTITIES[entity], parsed, `${path}:${lineNumber}`);
      if (!Value.Check(ENTITIES[entity], value)) {
        const first = Value.Errors(ENTITIES[entity], value).First();
        throw new ArchiveError(
          "invalid_record",
          `${path} line ${lineNumber} is outside the format at ${first?.path ?? "/"}: ${first?.message ?? "invalid"}`,
          path,
        );
      }
      const id = (value as { id?: unknown }).id;
      if (typeof id === "string") {
        if (ids.has(id))
          throw new ArchiveError(
            "duplicate_record",
            `${path} line ${lineNumber} repeats the id ${id}`,
            path,
          );
        ids.add(id);
      }
      if (
        entity === "projects" &&
        manifest.scope === "organization" &&
        (value as EntityRecord<"projects">).kind === "PERSONAL"
      )
        throw new ArchiveError(
          "invalid_record",
          `${path} line ${lineNumber} is a PERSONAL project, which an organization's archive never holds`,
          path,
        );
      records.push(value);
    }
    checkListed(listed, path, counter.size, hash.digest("hex"));
    if (records.length !== expected)
      throw new ArchiveError(
        "count_mismatch",
        `${path} holds ${records.length} records and the manifest counts ${expected}`,
        path,
      );
  }

  for (const missing of manifest.missing) {
    losses.push({
      kind: "attachment_missing",
      sourceRef: `attachments:${missing.attachmentId}`,
      detail: `the export could not read this file (${missing.reason})`,
    });
  }
  const missingIds = new Set(manifest.missing.map((m) => m.attachmentId));
  // NOTE: Each verified attachment with the content type its bytes give (section 9).
  const verified = new Map<string, string>();
  for (const record of data.attachments) {
    if (record.path === null) {
      if (!missingIds.has(record.id))
        losses.push({
          kind: "attachment_missing",
          sourceRef: `attachments:${record.id}`,
          detail: "exported without its file",
        });
      continue;
    }
    const entry = zip.get(record.path);
    if (!entry) {
      losses.push({
        kind: "attachment_missing",
        sourceRef: `attachments:${record.id}`,
        detail: `${record.path} is not in the archive`,
      });
      continue;
    }
    const hash = new Bun.CryptoHasher("sha256");
    const counter = { size: 0 };
    const head = new Uint8Array(SNIFF_BYTES);
    let headLength = 0;
    // NOTE: Read only to hash and to keep the first bytes; the bytes are fetched again by the writer
    // when it stores them.
    // NOTE: A file whose bytes are damaged (its CRC or its size off its header) is that file's loss,
    // like a SHA-256 that disagrees; a limit of section 9 still refuses the whole archive.
    let damaged = false;
    try {
      for await (const chunk of hashing(zip.stream(entry), hash, counter)) {
        if (headLength < SNIFF_BYTES) {
          const take = chunk.subarray(0, SNIFF_BYTES - headLength);
          head.set(take, headLength);
          headLength += take.length;
        }
      }
    } catch (error) {
      if (!isFileDamage(error)) throw error;
      damaged = true;
    }
    const sha256 = hash.digest("hex");
    if (damaged || sha256 !== record.sha256 || counter.size !== record.size) {
      losses.push({
        kind: "attachment_checksum",
        sourceRef: `attachments:${record.id}`,
        detail: `${record.path} does not match its record's SHA-256 and size, so it is not imported`,
      });
      continue;
    }
    checkListed(listed, record.path, counter.size, sha256);
    const typed = verifiedContentType(
      record.contentType,
      head.subarray(0, headLength),
    );
    if (typed.mismatch)
      losses.push({
        kind: "attachment_content_type",
        sourceRef: `attachments:${record.id}`,
        detail: `${record.path} is declared ${record.contentType} and its bytes are not, so it comes in as ${typed.contentType}`,
      });
    verified.set(record.id, typed.contentType);
  }

  // NOTE: A project's uploaded icon is a file like an attachment: read, held to the size and SHA-256
  // the manifest lists and to an image signature, or the project comes without it and a loss says so.
  for (const project of data.projects) {
    if (project.icon === null) continue;
    const reason = await iconProblem(zip, listed, project.icon);
    if (!reason) continue;
    losses.push({
      kind: "icon_missing",
      sourceRef: `projects:${project.id}`,
      detail: `${project.icon} ${reason}, so the project comes without its icon`,
    });
    project.icon = null;
  }

  const model = toNeutral(manifest, data, verified);
  model.losses.push(...losses);
  return {
    manifest,
    data,
    model,
    losses,
    newerMinor: version.newerMinor,
  };
}

// NOTE: What the zip throws when one file's bytes are damaged, as opposed to a limit of section 9.
function isFileDamage(error: unknown): boolean {
  return (
    error instanceof ArchiveError &&
    (error.code === "crc_mismatch" || error.code === "entry_size_exceeded")
  );
}

async function iconProblem(
  zip: ZipReader,
  listed: Map<string, Manifest["files"][number]>,
  path: string,
): Promise<string | null> {
  const entry = path.startsWith("icons/") ? zip.get(path) : undefined;
  if (!entry) return "is not in the archive";
  const hash = new Bun.CryptoHasher("sha256");
  const counter = { size: 0 };
  const head = new Uint8Array(SNIFF_BYTES);
  let headLength = 0;
  try {
    for await (const chunk of hashing(zip.stream(entry), hash, counter)) {
      if (headLength < SNIFF_BYTES) {
        const take = chunk.subarray(0, SNIFF_BYTES - headLength);
        head.set(take, headLength);
        headLength += take.length;
      }
    }
  } catch (error) {
    if (!isFileDamage(error)) throw error;
    return "is damaged (its CRC or size do not match its header)";
  }
  const file = listed.get(path);
  if (!file || file.size !== counter.size || file.sha256 !== hash.digest("hex"))
    return "does not match the size and SHA-256 the manifest lists";
  if (!sniffedType(head.subarray(0, headLength))?.startsWith("image/"))
    return "is not an image";
  return null;
}

function checkListed(
  listed: Map<string, Manifest["files"][number]>,
  path: string,
  size: number,
  sha256: string,
) {
  const entry = listed.get(path);
  if (!entry)
    throw new ArchiveError(
      "file_checksum_mismatch",
      `${path} is not listed in the manifest`,
      path,
    );
  if (entry.size !== size || entry.sha256 !== sha256)
    throw new ArchiveError(
      "file_checksum_mismatch",
      `${path} does not match the size and SHA-256 the manifest lists`,
      path,
    );
}

const lower = (type: "TASK" | "PROJECT") =>
  type === "TASK" ? ("task" as const) : ("project" as const);

// NOTE: Our records into the neutral model. Every entity carries its record as `exact`, so P7's
// writer restores what the neutral fields cannot say (sort order, trash, the roll history).
function toNeutral(
  manifest: Manifest,
  data: ArchiveData,
  verified: Map<string, string>,
): NeutralModel {
  const org = manifest.source.organization;
  const model = emptyNeutralModel({
    kind: "projects",
    key: `projects:${org.uuid}`,
    label: `fazer.ai projects: ${org.name}`,
    links: {
      instanceUrl: manifest.source.instanceUrl,
      slug: org.slug,
      oldSlugs: org.oldSlugs,
      ownsLegacyUrls: org.ownsLegacyUrls,
    },
  });
  model.people = data.people.map((p) => ({
    exact: p,
    sourceId: p.id,
    name: p.name,
    email: p.email,
    handleHint: p.handle,
    avatarUrl: null,
  }));
  model.workflows = data.workflows.map((w) => ({
    exact: w,
    sourceId: w.id,
    name: w.name,
    statuses: [...w.statuses]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((s) => ({
        sourceId: s.id,
        name: s.name,
        category: s.category,
        color: s.color,
      })),
  }));
  model.labels = data.labels.map((l) => ({
    exact: l,
    sourceId: l.id,
    title: l.title,
    color: l.color,
  }));
  model.projects = data.projects.map((p) => ({
    exact: p,
    sourceId: p.id,
    parentSourceId: p.parentId,
    title: p.title,
    description: p.description,
    color: p.color,
    workflowSourceId: p.workflowId,
    isPrivate: p.isPrivate,
    memberSourceIds: p.memberIds.map((m) => m.personId),
    archived: p.archivedAt !== null,
  }));
  model.tasks = data.tasks.map((t) => ({
    exact: t,
    sourceId: t.id,
    projectSourceId: t.projectId,
    statusSourceId: t.statusId,
    title: t.title,
    description: t.description,
    authorSourceId: t.createdById,
    importedAuthor: t.importedAuthor,
    priority: t.priority,
    startAt: t.startAt,
    dueAt: t.dueAt,
    allDay: t.allDay,
    timezone: t.timezone,
    doneAt: t.doneAt,
    assigneeSourceIds: t.assigneeIds.map((a) => a.personId),
    labelSourceIds: t.labelIds.map((l) => l.labelId),
    watcherSourceIds: t.subscriberIds.map((s) => s.personId),
    recurrence: t.recurrence && {
      rrule: t.recurrence.rrule,
      dtstart: t.recurrence.dtstart,
      timezone: t.recurrence.timezone,
      mode: t.recurrence.mode,
      offsetDays: t.recurrence.offsetDays,
      shorthand: t.recurrence.shorthand,
    },
    customFields: [],
    createdAt: t.createdAt,
  }));
  model.subscriptions = [
    ...data.projects.flatMap((p) =>
      p.subscriberIds.map((s) => ({
        personSourceId: s.personId,
        entity: "project" as const,
        entitySourceId: p.id,
        reasons: s.reasons,
      })),
    ),
    ...data.tasks.flatMap((t) =>
      t.subscriberIds.map((s) => ({
        personSourceId: s.personId,
        entity: "task" as const,
        entitySourceId: t.id,
        reasons: s.reasons,
      })),
    ),
  ];
  model.comments = data.comments.map((c) => ({
    exact: c,
    sourceId: c.id,
    entityType: lower(c.entityType),
    entitySourceId: c.entityId,
    parentSourceId: c.parentId,
    authorSourceId: c.authorId,
    importedAuthor: c.importedAuthor,
    body: c.body,
    reactions: c.reactions.map((r) => ({
      personSourceId: r.personId,
      emoji: r.emoji,
      createdAt: r.createdAt,
    })),
    createdAt: c.createdAt,
    editedAt: c.editedAt,
    deletedAt: c.deletedAt,
  }));
  model.links = data.links.map((l) => ({
    exact: l,
    fromType: lower(l.fromType),
    fromSourceId: l.fromId,
    toType: lower(l.toType),
    toSourceId: l.toId,
    kind: l.kind,
  }));
  model.attachments = data.attachments
    .filter((a) => a.path !== null && verified.has(a.id))
    .map((a) => ({
      exact: a,
      sourceId: a.id,
      taskSourceId: a.taskId,
      commentSourceId: a.commentId,
      fileName: a.fileName,
      contentType: verified.get(a.id) ?? a.contentType,
      size: a.size,
      sha256: a.sha256,
      bytes: { kind: "archive" as const, path: a.path as string },
      uploaderSourceId: a.uploadedById,
      createdAt: a.createdAt,
    }));
  model.filesLeftOut = data.attachments
    .filter((a) => a.path === null || !verified.has(a.id))
    .map((a) => ({
      sourceId: a.id,
      taskSourceId: a.taskId,
      fileName: a.fileName,
    }));
  model.reminders = data.reminders.map((r) => ({
    exact: r,
    sourceId: r.id,
    taskSourceId: r.taskId,
    personSourceId: r.userId,
    remindAt: r.remindAt,
    relativeTo: r.relativeTo,
    relativeSeconds: r.relativeSeconds,
  }));
  model.reviews = data.reviews.map((r) => ({
    exact: r,
    sourceId: r.id,
    taskSourceId: r.taskId,
    approverSourceId: r.approverId,
    requesterSourceId: r.requestedById,
    note: r.note,
    onApprove: r.onApprove,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt,
    resolverSourceId: r.resolvedById,
    outcome: r.outcome,
  }));
  model.savedViews = data["saved-views"].map((v) => ({
    exact: v,
    sourceId: v.id,
    ownerSourceId: v.ownerId,
    name: v.name,
    filter: v.filter,
    sort: v.sort,
    groupBy: v.groupBy,
    layout: v.layout,
  }));
  model.completions = data.completions.map((c) => ({
    exact: c,
    sourceId: c.id,
    taskSourceId: c.taskId,
    occurrenceDueAt: c.occurrenceDueAt,
    completedAt: c.completedAt,
    completedBySourceId: c.completedById,
    via: c.via,
    note: c.note,
  }));
  return model;
}
