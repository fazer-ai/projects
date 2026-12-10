// NOTE: The zip of docs/portability.md 2.1, written and read here and nowhere else (fazer-ai/projects#676).
// Both halves are ours, with no zip library, because the reader has to enforce the limits of
// section 9 while it inflates (a library hands over an entry already inflated, or trusts the
// header's sizes) and the writer has to decide store or deflate per entry by the ratio the reader
// will accept. Plain ZIP (APPNOTE 6.3), methods 0 (stored) and 8 (deflated), UTF-8 names, Zip64
// when a size, an offset or the entry count passes the 32/16-bit fields.

import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { crc32 } from "node:zlib";

export const WRITER_MAX_RATIO = 50;
export const READER_MAX_RATIO = 100;
export const DEFAULT_MAX_ENTRIES = 250_000;
// NOTE: Twice the default `IMPORT_MAX_ARCHIVE_BYTES` (5 GB, section 8), the bound of section 9.
export const DEFAULT_MAX_TOTAL_BYTES = 10 * 1024 ** 3;
export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;

export type ArchiveErrorCode =
  | "not_a_zip"
  | "unsafe_path"
  | "duplicate_entry"
  | "duplicate_record"
  | "too_many_entries"
  | "directory_too_large"
  | "unsupported_entry"
  | "entry_size_exceeded"
  | "ratio_exceeded"
  | "total_size_exceeded"
  | "crc_mismatch"
  | "line_too_long"
  | "missing_entry"
  | "file_checksum_mismatch"
  | "count_mismatch"
  | "invalid_manifest"
  | "invalid_record"
  | "malformed_version"
  | "newer_major"
  | "no_upgrader";

// NOTE: Every refusal of an archive is one of these, with a stable code a caller (the import's
// report, a test) can name and a message that says which entry and why.
export class ArchiveError extends Error {
  constructor(
    readonly code: ArchiveErrorCode,
    message: string,
    readonly entry?: string,
  ) {
    super(message);
    this.name = "ArchiveError";
  }
}

// NOTE: One rule for both halves, so the writer can never produce a path the reader refuses. A path
// is relative, forward-slashed, has no empty, `.` or `..` segment, no NUL and no drive letter.
export function unsafePathReason(path: string): string | null {
  if (path.length === 0) return "empty path";
  if (path.includes("\\")) return "backslash in path";
  if (path.includes("\0")) return "NUL in path";
  if (path.startsWith("/")) return "absolute path";
  if (/^[A-Za-z]:/.test(path)) return "drive letter in path";
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..")
      return `"${segment}" segment in path`;
  }
  return null;
}

export type ZipContent =
  | Uint8Array
  | string
  | AsyncIterable<Uint8Array>
  | Iterable<Uint8Array>;

export interface ZipSink {
  write(chunk: Uint8Array): unknown;
}

export interface ZipEntryInfo {
  path: string;
  size: number;
  compressedSize: number;
  method: 0 | 8;
  sha256: string;
}

const encoder = new TextEncoder();
const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const FLAG_UTF8 = 0x0800;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const CHUNK = 64 * 1024;

async function* chunksOf(content: ZipContent): AsyncIterable<Uint8Array> {
  if (typeof content === "string") {
    yield encoder.encode(content);
    return;
  }
  if (content instanceof Uint8Array) {
    for (let i = 0; i < content.length; i += CHUNK)
      yield content.subarray(i, i + CHUNK);
    return;
  }
  for await (const chunk of content as AsyncIterable<Uint8Array>) yield chunk;
}

// NOTE: An entry is written whole only once its sizes and CRC are known, so the local header carries
// them and no data descriptor is needed; until then its bytes wait in a spool, in memory up to
// `memoryLimit` and in a file of `spoolDir` past it, so a large attachment streamed in holds a
// bounded amount of memory (its raw form and its deflated form, each spooled the same way).
export class Spool {
  private chunks: Uint8Array[] = [];
  private file: {
    path: string;
    sink: ReturnType<ReturnType<typeof Bun.file>["writer"]>;
  } | null = null;
  length = 0;

  constructor(
    private readonly memoryLimit: number,
    private readonly spoolDir: string,
  ) {}

  async push(chunk: Uint8Array) {
    if (chunk.length === 0) return;
    this.length += chunk.length;
    if (!this.file && this.length > this.memoryLimit) {
      const path = `${this.spoolDir}/zip-spool-${process.pid}-${crypto.randomUUID()}`;
      // NOTE: Created owner-only and exclusively before the writer opens it: the spool holds records
      // and attachment bytes, and the default spool directory is a shared /tmp.
      await (await open(path, "wx", 0o600)).close();
      const sink = Bun.file(path).writer();
      for (const held of this.chunks) sink.write(held);
      this.chunks = [];
      this.file = { path, sink };
    }
    if (this.file) await this.file.sink.write(chunk);
    else this.chunks.push(chunk.slice());
  }

  async *read(): AsyncIterable<Uint8Array> {
    if (!this.file) {
      yield* this.chunks;
      return;
    }
    await this.file.sink.end();
    for await (const chunk of Bun.file(this.file.path).stream()) yield chunk;
  }

  async dispose() {
    if (this.file) {
      await Promise.resolve(this.file.sink.end()).catch(() => undefined);
      await Bun.file(this.file.path)
        .delete()
        .catch(() => undefined);
      this.file = null;
    }
    this.chunks = [];
  }
}

async function deflateInto(raw: Spool, out: Spool): Promise<void> {
  const input = raw.read()[Symbol.asyncIterator]();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await input.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  }).pipeThrough(
    new CompressionStream("deflate-raw") as unknown as ReadableWritablePair<
      Uint8Array,
      Uint8Array
    >,
  );
  for await (const chunk of stream) await out.push(chunk);
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getUTCFullYear());
  return {
    time:
      (date.getUTCHours() << 11) |
      (date.getUTCMinutes() << 5) |
      Math.floor(date.getUTCSeconds() / 2),
    date:
      ((year - 1980) << 9) |
      ((date.getUTCMonth() + 1) << 5) |
      date.getUTCDate(),
  };
}

interface CentralRecord {
  name: Uint8Array;
  crc: number;
  size: number;
  compressedSize: number;
  method: 0 | 8;
  offset: number;
}

export interface ZipWriterOptions {
  // NOTE: The entries' modification time, fixed so the same content gives the same bytes.
  modified?: Date;
  maxRatio?: number;
  memoryLimit?: number;
  spoolDir?: string;
  // NOTE: fazer-ai/projects#677 (docs/portability.md 3.3). Where an earlier run of the same archive
  // stopped: the bytes it already wrote (`offset`) and every entry they hold, which is all the central
  // directory written at the end needs. The sink is the caller's, already holding those bytes.
  resume?: ZipWriterState;
}

// NOTE: What a writer has written so far, as JSON: an export's checkpoint (docs/portability.md 3.3).
export interface ZipWriterState {
  offset: number;
  entries: Array<{
    path: string;
    crc: number;
    size: number;
    compressedSize: number;
    method: 0 | 8;
    offset: number;
  }>;
}

export class ZipWriter {
  private offset = 0;
  private readonly central: CentralRecord[] = [];
  private readonly names = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private finished = false;
  private readonly stamp: { time: number; date: number };
  private readonly maxRatio: number;
  private readonly memoryLimit: number;
  private readonly spoolDir: string;

  constructor(
    private readonly sink: ZipSink,
    options: ZipWriterOptions = {},
  ) {
    this.stamp = dosDateTime(
      options.modified ?? new Date(Date.UTC(1980, 0, 1)),
    );
    this.maxRatio = options.maxRatio ?? WRITER_MAX_RATIO;
    this.memoryLimit = options.memoryLimit ?? 8 * 1024 * 1024;
    this.spoolDir = options.spoolDir ?? tmpdir();
    if (options.resume) {
      this.offset = options.resume.offset;
      for (const entry of options.resume.entries) {
        this.names.add(entry.path);
        this.central.push({
          name: encoder.encode(entry.path),
          crc: entry.crc,
          size: entry.size,
          compressedSize: entry.compressedSize,
          method: entry.method,
          offset: entry.offset,
        });
      }
    }
  }

  // NOTE: The entries written so far and where the next one starts, once every pending `add` settled.
  async state(): Promise<ZipWriterState> {
    await this.queue;
    const decoder = new TextDecoder();
    return {
      offset: this.offset,
      entries: this.central.map((record) => ({
        path: decoder.decode(record.name),
        crc: record.crc,
        size: record.size,
        compressedSize: record.compressedSize,
        method: record.method,
        offset: record.offset,
      })),
    };
  }

  // NOTE: A spool with this writer's limits, for a caller that builds one entry while another is
  // being written (the archive writes each CSV beside its JSON Lines).
  spool(): Spool {
    return new Spool(this.memoryLimit, this.spoolDir);
  }

  // NOTE: Entries are written one after the other in call order, even when the calls overlap.
  add(path: string, content: ZipContent): Promise<ZipEntryInfo> {
    const run = this.queue.then(() => this.write(path, content));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async finish(): Promise<void> {
    await this.queue;
    if (this.finished) throw new Error("zip already finished");
    this.finished = true;
    const start = this.offset;
    for (const record of this.central)
      await this.emit(centralHeader(record, this.stamp));
    const size = this.offset - start;
    const count = this.central.length;
    if (count >= MAX16 || start >= MAX32 || size >= MAX32) {
      const zip64At = this.offset;
      await this.emit(zip64End(count, size, start));
      await this.emit(zip64Locator(zip64At));
    }
    await this.emit(endOfCentral(count, size, start));
  }

  private async write(
    path: string,
    content: ZipContent,
  ): Promise<ZipEntryInfo> {
    if (this.finished) throw new Error("zip already finished");
    const reason = unsafePathReason(path);
    if (reason)
      throw new ArchiveError("unsafe_path", `${path}: ${reason}`, path);
    if (this.names.has(path))
      throw new ArchiveError("duplicate_entry", `${path} written twice`, path);
    // NOTE: The headers hold the name's length in 16 bits.
    if (encoder.encode(path).length > MAX16)
      throw new ArchiveError(
        "unsafe_path",
        `a path of more than ${MAX16} bytes does not fit a zip header`,
        path,
      );
    this.names.add(path);
    const raw = new Spool(this.memoryLimit, this.spoolDir);
    const deflated = new Spool(this.memoryLimit, this.spoolDir);
    try {
      const hash = new Bun.CryptoHasher("sha256");
      let crc = 0;
      for await (const chunk of chunksOf(content)) {
        crc = crc32(chunk, crc);
        hash.update(chunk);
        await raw.push(chunk);
      }
      if (raw.length > 0) await deflateInto(raw, deflated);
      // NOTE: Deflated only while the ratio stays under `maxRatio` (half the reader's limit) and it
      // actually saves room; otherwise stored, which inflates to its own size, so the reader's ratio
      // bound never applies to it (docs/portability.md 2.3).
      const deflate =
        raw.length > 0 &&
        deflated.length < raw.length &&
        raw.length < this.maxRatio * deflated.length;
      const body = deflate ? deflated : raw;
      const record: CentralRecord = {
        name: encoder.encode(path),
        crc: crc >>> 0,
        size: raw.length,
        compressedSize: body.length,
        method: deflate ? 8 : 0,
        offset: this.offset,
      };
      await this.emit(localHeader(record, this.stamp));
      for await (const chunk of body.read()) await this.emit(chunk);
      this.central.push(record);
      return {
        path,
        size: record.size,
        compressedSize: record.compressedSize,
        method: record.method,
        sha256: hash.digest("hex"),
      };
    } finally {
      await raw.dispose();
      await deflated.dispose();
    }
  }

  private async emit(bytes: Uint8Array) {
    await this.sink.write(bytes);
    this.offset += bytes.length;
  }
}

function zip64Extra(values: number[]): Uint8Array {
  const extra = new Uint8Array(4 + 8 * values.length);
  const view = new DataView(extra.buffer);
  view.setUint16(0, 0x0001, true);
  view.setUint16(2, 8 * values.length, true);
  values.forEach((v, i) => {
    view.setBigUint64(4 + 8 * i, BigInt(v), true);
  });
  return extra;
}

function localHeader(r: CentralRecord, stamp: { time: number; date: number }) {
  const big = r.size >= MAX32 || r.compressedSize >= MAX32;
  const extra = big ? zip64Extra([r.size, r.compressedSize]) : new Uint8Array();
  const header = new Uint8Array(30 + r.name.length + extra.length);
  const v = new DataView(header.buffer);
  v.setUint32(0, LOCAL_SIG, true);
  v.setUint16(4, big ? 45 : 20, true);
  v.setUint16(6, FLAG_UTF8, true);
  v.setUint16(8, r.method, true);
  v.setUint16(10, stamp.time, true);
  v.setUint16(12, stamp.date, true);
  v.setUint32(14, r.crc, true);
  v.setUint32(18, big ? MAX32 : r.compressedSize, true);
  v.setUint32(22, big ? MAX32 : r.size, true);
  v.setUint16(26, r.name.length, true);
  v.setUint16(28, extra.length, true);
  header.set(r.name, 30);
  header.set(extra, 30 + r.name.length);
  return header;
}

function centralHeader(
  r: CentralRecord,
  stamp: { time: number; date: number },
) {
  const wide: number[] = [];
  if (r.size >= MAX32) wide.push(r.size);
  if (r.compressedSize >= MAX32) wide.push(r.compressedSize);
  if (r.offset >= MAX32) wide.push(r.offset);
  const extra = wide.length ? zip64Extra(wide) : new Uint8Array();
  const header = new Uint8Array(46 + r.name.length + extra.length);
  const v = new DataView(header.buffer);
  v.setUint32(0, CENTRAL_SIG, true);
  v.setUint16(4, (3 << 8) | 45, true);
  v.setUint16(6, wide.length ? 45 : 20, true);
  v.setUint16(8, FLAG_UTF8, true);
  v.setUint16(10, r.method, true);
  v.setUint16(12, stamp.time, true);
  v.setUint16(14, stamp.date, true);
  v.setUint32(16, r.crc, true);
  v.setUint32(20, r.compressedSize >= MAX32 ? MAX32 : r.compressedSize, true);
  v.setUint32(24, r.size >= MAX32 ? MAX32 : r.size, true);
  v.setUint16(28, r.name.length, true);
  v.setUint16(30, extra.length, true);
  v.setUint32(38, 0o100644 << 16, true);
  v.setUint32(42, r.offset >= MAX32 ? MAX32 : r.offset, true);
  header.set(r.name, 46);
  header.set(extra, 46 + r.name.length);
  return header;
}

function zip64End(count: number, size: number, start: number) {
  const out = new Uint8Array(56);
  const v = new DataView(out.buffer);
  v.setUint32(0, ZIP64_EOCD_SIG, true);
  v.setBigUint64(4, 44n, true);
  v.setUint16(12, 45, true);
  v.setUint16(14, 45, true);
  v.setBigUint64(24, BigInt(count), true);
  v.setBigUint64(32, BigInt(count), true);
  v.setBigUint64(40, BigInt(size), true);
  v.setBigUint64(48, BigInt(start), true);
  return out;
}

function zip64Locator(at: number) {
  const out = new Uint8Array(20);
  const v = new DataView(out.buffer);
  v.setUint32(0, ZIP64_LOCATOR_SIG, true);
  v.setBigUint64(8, BigInt(at), true);
  v.setUint32(16, 1, true);
  return out;
}

function endOfCentral(count: number, size: number, start: number) {
  const out = new Uint8Array(22);
  const v = new DataView(out.buffer);
  v.setUint32(0, EOCD_SIG, true);
  v.setUint16(8, Math.min(count, MAX16), true);
  v.setUint16(10, Math.min(count, MAX16), true);
  v.setUint32(12, Math.min(size, MAX32), true);
  v.setUint32(16, Math.min(start, MAX32), true);
  return out;
}

// NOTE: Random access to the archive's bytes: a file on disk (`fileSource`) or bytes in memory.
export interface ZipSource {
  size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export function bytesSource(bytes: Uint8Array): ZipSource {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
  };
}

export function fileSource(path: string): ZipSource {
  const file = Bun.file(path);
  return {
    size: file.size,
    read: async (offset, length) =>
      new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  };
}

export interface ZipLimits {
  maxEntries: number;
  // NOTE: The central directory is read whole, so its declared size is bounded before the read.
  maxDirectoryBytes: number;
  maxTotalBytes: number;
  maxRatio: number;
}

export const DEFAULT_LIMITS: ZipLimits = {
  maxEntries: DEFAULT_MAX_ENTRIES,
  maxDirectoryBytes: 64 * 1024 * 1024,
  maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
  maxRatio: READER_MAX_RATIO,
};

export interface ZipEntry {
  path: string;
  method: number;
  crc: number;
  // NOTE: What the central directory claims. Never trusted: the reader stops an entry the moment it
  // inflates past either size or past the ratio, whatever the header said.
  declaredSize: number;
  compressedSize: number;
  localOffset: number;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export class ZipReader {
  private produced = 0;

  private constructor(
    private readonly source: ZipSource,
    readonly entries: ZipEntry[],
    private readonly byPath: Map<string, ZipEntry>,
    private readonly limits: ZipLimits,
  ) {}

  static async open(
    source: ZipSource,
    limits: Partial<ZipLimits> = {},
  ): Promise<ZipReader> {
    const bounds = { ...DEFAULT_LIMITS, ...limits };
    const { count, size, start } = await findCentral(source);
    if (count > bounds.maxEntries)
      throw new ArchiveError(
        "too_many_entries",
        `the archive has ${count} entries, over the limit of ${bounds.maxEntries}`,
      );
    // NOTE: A central record is 46 bytes plus a name, an extra field and a comment of at most 64 KiB
    // each, so a directory larger than that for its count is a lie, and one larger than the bound
    // is refused before it is read.
    if (size > bounds.maxDirectoryBytes || size > count * (46 + 3 * MAX16))
      throw new ArchiveError(
        "directory_too_large",
        `the central directory declares ${size} bytes for ${count} entries`,
      );
    if (start + size > source.size)
      throw new ArchiveError("not_a_zip", "central directory out of bounds");
    const dir = await source.read(start, size);
    const view = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
    const entries: ZipEntry[] = [];
    const byPath = new Map<string, ZipEntry>();
    let at = 0;
    for (let i = 0; i < count; i++) {
      if (at + 46 > dir.length || view.getUint32(at, true) !== CENTRAL_SIG)
        throw new ArchiveError("not_a_zip", `central entry ${i} is malformed`);
      const flags = view.getUint16(at + 8, true);
      const method = view.getUint16(at + 10, true);
      const crc = view.getUint32(at + 16, true);
      let compressedSize = view.getUint32(at + 20, true);
      let declaredSize = view.getUint32(at + 24, true);
      const nameLength = view.getUint16(at + 28, true);
      const extraLength = view.getUint16(at + 30, true);
      const commentLength = view.getUint16(at + 32, true);
      let localOffset = view.getUint32(at + 42, true);
      const nameBytes = dir.subarray(at + 46, at + 46 + nameLength);
      let path: string;
      try {
        path = decoder.decode(nameBytes);
      } catch {
        throw new ArchiveError(
          "unsafe_path",
          `entry ${i} has a name that is not UTF-8`,
        );
      }
      const extra = dir.subarray(
        at + 46 + nameLength,
        at + 46 + nameLength + extraLength,
      );
      const wide = readZip64(extra, {
        size: declaredSize === MAX32,
        compressed: compressedSize === MAX32,
        offset: localOffset === MAX32,
      });
      declaredSize = wide.size ?? declaredSize;
      compressedSize = wide.compressed ?? compressedSize;
      localOffset = wide.offset ?? localOffset;
      at += 46 + nameLength + extraLength + commentLength;
      const reason = unsafePathReason(path);
      if (reason)
        throw new ArchiveError("unsafe_path", `${path}: ${reason}`, path);
      if (byPath.has(path))
        throw new ArchiveError(
          "duplicate_entry",
          `${path} appears twice`,
          path,
        );
      if (flags & 0x0001)
        throw new ArchiveError(
          "unsupported_entry",
          `${path} is encrypted`,
          path,
        );
      if (method !== 0 && method !== 8)
        throw new ArchiveError(
          "unsupported_entry",
          `${path} uses compression method ${method}`,
          path,
        );
      const entry = {
        path,
        method,
        crc,
        declaredSize,
        compressedSize,
        localOffset,
      };
      entries.push(entry);
      byPath.set(path, entry);
    }
    return new ZipReader(source, entries, byPath, bounds);
  }

  get(path: string): ZipEntry | undefined {
    return this.byPath.get(path);
  }

  // NOTE: The entry's bytes, inflated as they are read. Refused, mid-stream, the moment the output
  // passes the declared size, the ratio or the archive's total; and at the end when the CRC or the
  // size disagree with the header.
  async *stream(entry: ZipEntry): AsyncIterable<Uint8Array> {
    const start = await this.dataStart(entry);
    if (start + entry.compressedSize > this.source.size)
      throw new ArchiveError(
        "not_a_zip",
        `${entry.path} runs past the end`,
        entry.path,
      );
    const compressed = this.compressedChunks(start, entry.compressedSize);
    const output = entry.method === 8 ? inflate(compressed) : compressed;
    let produced = 0;
    let crc = 0;
    const ratioCap =
      entry.method === 8
        ? this.limits.maxRatio * Math.max(entry.compressedSize, 1)
        : Infinity;
    for await (const chunk of output) {
      produced += chunk.length;
      this.produced += chunk.length;
      if (produced > ratioCap)
        throw new ArchiveError(
          "ratio_exceeded",
          `${entry.path} inflates past ${this.limits.maxRatio}:1`,
          entry.path,
        );
      if (this.produced > this.limits.maxTotalBytes)
        throw new ArchiveError(
          "total_size_exceeded",
          `the archive inflates past ${this.limits.maxTotalBytes} bytes`,
          entry.path,
        );
      // NOTE: After the limits, which refuse the archive: a caller may take this one as damage to a
      // single file and go on, and must not be handed a way past the ratio or the total.
      if (produced > entry.declaredSize)
        throw new ArchiveError(
          "entry_size_exceeded",
          `${entry.path} inflates past the ${entry.declaredSize} bytes its header declares`,
          entry.path,
        );
      crc = crc32(chunk, crc);
      yield chunk;
    }
    if (produced !== entry.declaredSize || crc >>> 0 !== entry.crc)
      throw new ArchiveError(
        "crc_mismatch",
        `${entry.path} does not match its header (size or CRC)`,
        entry.path,
      );
  }

  async readAll(entry: ZipEntry, maxBytes: number): Promise<Uint8Array> {
    if (entry.declaredSize > maxBytes)
      throw new ArchiveError(
        "entry_size_exceeded",
        `${entry.path} is ${entry.declaredSize} bytes, over ${maxBytes}`,
        entry.path,
      );
    const out = new Uint8Array(entry.declaredSize);
    let at = 0;
    for await (const chunk of this.stream(entry)) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  private async dataStart(entry: ZipEntry): Promise<number> {
    const head = await this.source.read(entry.localOffset, 30);
    const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (head.length < 30 || v.getUint32(0, true) !== LOCAL_SIG)
      throw new ArchiveError(
        "not_a_zip",
        `${entry.path} has no local header`,
        entry.path,
      );
    return (
      entry.localOffset + 30 + v.getUint16(26, true) + v.getUint16(28, true)
    );
  }

  private async *compressedChunks(start: number, length: number) {
    for (let at = 0; at < length; at += CHUNK / 4) {
      yield await this.source.read(
        start + at,
        Math.min(CHUNK / 4, length - at),
      );
    }
  }
}

// NOTE: Fed in 16 KiB pieces, so one step of the inflater holds at most what 16 KiB can expand to
// before the caller's bounds look at it.
async function* inflate(
  input: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const iterator = input[Symbol.asyncIterator]();
  const source = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
  const reader = source
    .pipeThrough(
      new DecompressionStream("deflate-raw") as unknown as ReadableWritablePair<
        Uint8Array,
        Uint8Array
      >,
    )
    .getReader();
  try {
    while (true) {
      let next: { done: boolean; value?: Uint8Array };
      try {
        next = await reader.read();
      } catch (error) {
        throw new ArchiveError(
          "crc_mismatch",
          `the deflated data is corrupt: ${String(error)}`,
        );
      }
      if (next.done || !next.value) return;
      yield next.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

function readZip64(
  extra: Uint8Array,
  wants: { size: boolean; compressed: boolean; offset: boolean },
): { size?: number; compressed?: number; offset?: number } {
  const v = new DataView(extra.buffer, extra.byteOffset, extra.byteLength);
  for (let at = 0; at + 4 <= extra.length; ) {
    const id = v.getUint16(at, true);
    const length = v.getUint16(at + 2, true);
    if (id === 0x0001) {
      let p = at + 4;
      const take = () => {
        if (p + 8 > at + 4 + length || p + 8 > extra.length)
          throw new ArchiveError("not_a_zip", "malformed Zip64 field");
        const value = Number(v.getBigUint64(p, true));
        p += 8;
        return value;
      };
      return {
        size: wants.size ? take() : undefined,
        compressed: wants.compressed ? take() : undefined,
        offset: wants.offset ? take() : undefined,
      };
    }
    at += 4 + length;
  }
  if (wants.size || wants.compressed || wants.offset)
    throw new ArchiveError(
      "not_a_zip",
      "a 32-bit field is saturated with no Zip64 field",
    );
  return {};
}

async function findCentral(
  source: ZipSource,
): Promise<{ count: number; size: number; start: number }> {
  const tailLength = Math.min(source.size, 22 + MAX16);
  const tail = await source.read(source.size - tailLength, tailLength);
  const v = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let at = -1;
  // NOTE: The record ends the file, so a candidate counts only when its comment length reaches
  // exactly the last byte; a comment may itself hold the signature.
  for (let i = tail.length - 22; i >= 0; i--) {
    if (
      v.getUint32(i, true) === EOCD_SIG &&
      i + 22 + v.getUint16(i + 20, true) === tail.length
    ) {
      at = i;
      break;
    }
  }
  if (at < 0)
    throw new ArchiveError("not_a_zip", "no end of central directory");
  let count = v.getUint16(at + 10, true);
  let size = v.getUint32(at + 12, true);
  let start = v.getUint32(at + 16, true);
  if (count === MAX16 || size === MAX32 || start === MAX32) {
    const locatorAt = source.size - tailLength + at - 20;
    if (locatorAt < 0) throw new ArchiveError("not_a_zip", "no Zip64 locator");
    const locator = await source.read(locatorAt, 20);
    const lv = new DataView(
      locator.buffer,
      locator.byteOffset,
      locator.byteLength,
    );
    if (lv.getUint32(0, true) !== ZIP64_LOCATOR_SIG)
      throw new ArchiveError("not_a_zip", "no Zip64 locator");
    const endAt = Number(lv.getBigUint64(8, true));
    const end = await source.read(endAt, 56);
    const ev = new DataView(end.buffer, end.byteOffset, end.byteLength);
    if (end.length < 56 || ev.getUint32(0, true) !== ZIP64_EOCD_SIG)
      throw new ArchiveError("not_a_zip", "no Zip64 end of central directory");
    count = Number(ev.getBigUint64(32, true));
    size = Number(ev.getBigUint64(40, true));
    start = Number(ev.getBigUint64(48, true));
  }
  return { count, size, start };
}

// NOTE: The lines of a `data/*.jsonl` entry, cut at `\n` on the bytes, refused the moment one line
// grows past `maxLineBytes` (it never has to be held whole to be refused).
export async function* jsonLines(
  chunks: AsyncIterable<Uint8Array>,
  maxLineBytes: number,
  entry: string,
): AsyncIterable<string> {
  let pending: Uint8Array[] = [];
  let pendingLength = 0;
  let lineNumber = 0;
  const flush = () => {
    const line = new Uint8Array(pendingLength);
    let at = 0;
    for (const piece of pending) {
      line.set(piece, at);
      at += piece.length;
    }
    pending = [];
    pendingLength = 0;
    lineNumber++;
    try {
      return decoder.decode(line);
    } catch {
      throw new ArchiveError(
        "invalid_record",
        `${entry} line ${lineNumber} is not UTF-8`,
        entry,
      );
    }
  };
  const tooLong = () =>
    new ArchiveError(
      "line_too_long",
      `${entry} line ${lineNumber + 1} is longer than ${maxLineBytes} bytes`,
      entry,
    );
  for await (const chunk of chunks) {
    let from = 0;
    while (from < chunk.length) {
      const newline = chunk.indexOf(0x0a, from);
      const end = newline < 0 ? chunk.length : newline;
      pendingLength += end - from;
      if (pendingLength > maxLineBytes) throw tooLong();
      pending.push(chunk.subarray(from, end));
      if (newline < 0) break;
      yield flush();
      from = newline + 1;
    }
  }
  if (pendingLength > 0) yield flush();
}
