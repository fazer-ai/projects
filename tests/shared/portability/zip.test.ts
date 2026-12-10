import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { deflateRawSync } from "node:zlib";
import {
  ArchiveError,
  bytesSource,
  jsonLines,
  READER_MAX_RATIO,
  Spool,
  unsafePathReason,
  WRITER_MAX_RATIO,
  type ZipLimits,
  ZipReader,
  ZipWriter,
} from "@/shared/portability/zip";
import { forgeZip, memorySink } from "./zip-forge";

async function writeZip(
  entries: [string, Uint8Array | string][],
  options: ConstructorParameters<typeof ZipWriter>[1] = {},
) {
  const { sink, bytes } = memorySink();
  const writer = new ZipWriter(sink, options);
  const infos = [];
  for (const [path, content] of entries)
    infos.push(await writer.add(path, content));
  await writer.finish();
  return { zip: bytes(), infos };
}

async function readEntry(reader: ZipReader, path: string) {
  const entry = reader.get(path);
  if (!entry) throw new Error(`no ${path}`);
  return reader.readAll(entry, Number.MAX_SAFE_INTEGER);
}

async function refusal(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    if (error instanceof ArchiveError)
      return { code: error.code, message: error.message };
    throw error;
  }
  return null;
}

async function drain(zip: Uint8Array, limits: Partial<ZipLimits> = {}) {
  const reader = await ZipReader.open(bytesSource(zip), limits);
  for (const entry of reader.entries) {
    for await (const _ of reader.stream(entry)) {
      // NOTE: drained only for the bounds checked while inflating
    }
  }
  return reader;
}

const repeated = (length: number) => "a".repeat(length);

describe("the writer", () => {
  test("round trips through the reader, byte for byte", async () => {
    const random = crypto.getRandomValues(new Uint8Array(40_000));
    const text = "linha de exemplo com acentuação\n".repeat(30);
    const { zip } = await writeZip([
      ["random.bin", random],
      ["data/text.jsonl", text],
      ["empty", new Uint8Array()],
    ]);
    const reader = await ZipReader.open(bytesSource(zip));
    expect(reader.entries.map((e) => e.path)).toEqual([
      "random.bin",
      "data/text.jsonl",
      "empty",
    ]);
    expect(await readEntry(reader, "random.bin")).toEqual(random);
    expect(
      new TextDecoder().decode(await readEntry(reader, "data/text.jsonl")),
    ).toBe(text);
    expect((await readEntry(reader, "empty")).length).toBe(0);
  });

  test("deflates below 50:1 and stores at or above it", async () => {
    const { infos } = await writeZip([
      ["moderate.txt", "uma frase que se repete um pouco. ".repeat(20)],
      ["extreme.txt", repeated(50_000)],
      ["zeros.bin", new Uint8Array(1_000_000)],
      ["random.bin", crypto.getRandomValues(new Uint8Array(10_000))],
    ]);
    const [moderate, extreme, zeros, random] = infos;
    expect(moderate?.method).toBe(8);
    expect(
      (moderate?.size ?? 0) / (moderate?.compressedSize ?? 1),
    ).toBeLessThan(WRITER_MAX_RATIO);
    expect(extreme).toMatchObject({ method: 0, compressedSize: 50_000 });
    expect(zeros).toMatchObject({ method: 0, compressedSize: 1_000_000 });
    expect(random?.method).toBe(0);
  });

  test("every entry it writes is accepted by the reader's ratio bound", async () => {
    const { zip, infos } = await writeZip(
      [10, 60, 200, 5_000, 100_000].map((n) => [`f${n}`, repeated(n)]),
    );
    for (const info of infos)
      if (info.method === 8)
        expect(info.size / info.compressedSize).toBeLessThan(READER_MAX_RATIO);
    expect(await refusal(() => drain(zip))).toBeNull();
  });

  test("accepts the content as a stream, and spools past its memory limit to disk", async () => {
    const dir = await mkdtemp(`${tmpdir()}/zip-spool-test-`);
    try {
      async function* chunks() {
        for (let i = 0; i < 64; i++)
          yield crypto.getRandomValues(new Uint8Array(16_384));
      }
      const { sink, bytes } = memorySink();
      const writer = new ZipWriter(sink, {
        memoryLimit: 64 * 1024,
        spoolDir: dir,
      });
      const info = await writer.add("big.bin", chunks());
      expect(info.size).toBe(64 * 16_384);
      await writer.finish();
      expect(await readdir(dir)).toEqual([]);
      const reader = await ZipReader.open(bytesSource(bytes()));
      expect((await readEntry(reader, "big.bin")).length).toBe(64 * 16_384);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses a path longer than a zip header can hold", async () => {
    const { sink } = memorySink();
    const writer = new ZipWriter(sink, { modified: new Date(0) });
    expect(
      await refusal(() => writer.add("a".repeat(65_536), "x")),
    ).toMatchObject({ code: "unsafe_path" });
  });

  test("a spool past its memory limit is a file only its owner can read", async () => {
    const dir = await mkdtemp(`${tmpdir()}/zip-spool-mode-`);
    const spool = new Spool(10, dir);
    try {
      await spool.push(new Uint8Array(100));
      const [file] = await readdir(dir);
      expect(file).toBeDefined();
      expect((await stat(`${dir}/${file}`)).mode & 0o777).toBe(0o600);
    } finally {
      await spool.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses a path the reader would refuse, and a repeated one", async () => {
    const writer = new ZipWriter(memorySink().sink);
    for (const path of ["/abs", "../x", "a\\b", "a//b", "a/./b", ""]) {
      expect(await refusal(() => writer.add(path, "x"))).toMatchObject({
        code: "unsafe_path",
      });
    }
    await writer.add("ok", "x");
    expect(await refusal(() => writer.add("ok", "y"))).toMatchObject({
      code: "duplicate_entry",
    });
  });

  test("the same content gives the same bytes", async () => {
    const a = await writeZip([
      ["a", "1"],
      ["b", repeated(300)],
    ]);
    const b = await writeZip([
      ["a", "1"],
      ["b", repeated(300)],
    ]);
    expect(a.zip).toEqual(b.zip);
  });

  test("past 65535 entries the directory goes as Zip64 and reads back", async () => {
    const entries: [string, string][] = [];
    for (let i = 0; i < 65_540; i++) entries.push([`e/${i}`, ""]);
    const { zip } = await writeZip(entries);
    const reader = await ZipReader.open(bytesSource(zip), {
      maxEntries: 70_000,
    });
    expect(reader.entries.length).toBe(65_540);
    expect(reader.entries.at(-1)?.path).toBe("e/65539");
  }, 60_000);
});

describe("the reader refuses a hostile archive, naming why", () => {
  test("zip slip: an absolute path, a parent segment, a backslash, a drive letter", async () => {
    for (const name of [
      "/etc/passwd",
      "../../evil",
      "data/../../evil",
      "a\\..\\b",
      "C:/x",
    ]) {
      const verdict = await refusal(() =>
        ZipReader.open(bytesSource(forgeZip([{ name, data: "x" }]))),
      );
      expect(verdict).toMatchObject({ code: "unsafe_path" });
      expect(verdict?.message).toContain(name);
    }
    expect(unsafePathReason("data/tasks.jsonl")).toBeNull();
    expect(unsafePathReason("/etc/passwd")).toBe("absolute path");
    expect(unsafePathReason("a\\b")).toBe("backslash in path");
  });

  test("an entry that repeats another's path", async () => {
    const zip = forgeZip([
      { name: "data/tasks.jsonl", data: "a" },
      { name: "data/tasks.jsonl", data: "b" },
    ]);
    expect(await refusal(() => ZipReader.open(bytesSource(zip)))).toMatchObject(
      {
        code: "duplicate_entry",
      },
    );
  });

  test("more entries than the limit, from the directory, before reading any", async () => {
    const zip = forgeZip(
      Array.from({ length: 6 }, (_, i) => ({ name: `f${i}`, data: "" })),
    );
    expect(
      await refusal(() => ZipReader.open(bytesSource(zip), { maxEntries: 5 })),
    ).toMatchObject({ code: "too_many_entries" });
    expect(
      await refusal(() => ZipReader.open(bytesSource(zip), { maxEntries: 6 })),
    ).toBeNull();
  });

  test("a central directory larger than its bound or than its count allows, before it is read", async () => {
    const zip = forgeZip([{ name: "a", data: "conteúdo" }]);
    expect(
      await refusal(() =>
        ZipReader.open(bytesSource(zip), { maxDirectoryBytes: 10 }),
      ),
    ).toMatchObject({ code: "directory_too_large" });
    // NOTE: One entry claims a megabyte of directory: more than one record can hold. The source is
    // padded so the claim fits inside it, and no read that large may happen.
    const padded = new Uint8Array(zip.length + 2_000_000);
    padded.set(zip.subarray(0, zip.length - 22));
    const eocd = zip.slice(zip.length - 22);
    const view = new DataView(eocd.buffer);
    view.setUint32(12, 1_000_000, true);
    padded.set(eocd, padded.length - 22);
    const source = bytesSource(padded);
    const reads: number[] = [];
    const watched = {
      ...source,
      read: (start: number, length: number) => {
        reads.push(length);
        return source.read(start, length);
      },
    };
    expect(await refusal(() => ZipReader.open(watched))).toMatchObject({
      code: "directory_too_large",
    });
    expect(reads.every((n) => n < 1_000_000)).toBe(true);
  });

  test("a compression bomb whose header lies about its size is stopped while inflating", async () => {
    const zeros = new Uint8Array(20 * 1024 * 1024);
    const zip = forgeZip([
      { name: "data/tasks.jsonl", data: zeros, method: 8, declaredSize: 1000 },
    ]);
    const verdict = await refusal(() => drain(zip, { maxRatio: 10_000 }));
    expect(verdict).toMatchObject({ code: "entry_size_exceeded" });
    expect(verdict?.message).toContain("data/tasks.jsonl");
  });

  test("an honest header over the ratio is stopped too", async () => {
    const zip = forgeZip([
      { name: "big", data: new Uint8Array(5 * 1024 * 1024), method: 8 },
    ]);
    expect(await refusal(() => drain(zip))).toMatchObject({
      code: "ratio_exceeded",
    });
  });

  test("a ratio between 60:1 and 90:1 is read", async () => {
    let text = "";
    let seed = 1;
    for (let i = 0; i < 40_000; i++) {
      if (i % 113 === 0) {
        seed = (seed * 48271) % 2147483647;
        text += String.fromCharCode(98 + (seed % 20));
      } else text += "a";
    }
    const ratio = text.length / deflateRawSync(text).length;
    expect(ratio).toBeGreaterThan(60);
    expect(ratio).toBeLessThan(90);
    const zip = forgeZip([{ name: "mid.txt", data: text, method: 8 }]);
    expect(await refusal(() => drain(zip))).toBeNull();
  });

  // NOTE: The ratio is held against the entry's compressed size, not against the bytes the inflater
  // has taken so far: a file that opens with 20 MB of zeros passes 1000:1 on its first 20 KB and is
  // still, whole, a file under 50:1 that the writer deflates.
  test("an entry whose start is far more compressible than the whole is read", async () => {
    const noise = new Uint8Array(400_000);
    for (let i = 0, x = 7; i < noise.length; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      noise[i] = x >>> 24;
    }
    const data = new Uint8Array(20_000_000 + noise.length);
    data.set(noise, 20_000_000);
    const zip = forgeZip([{ name: "a.bin", data, method: 8 }]);
    const reader = await ZipReader.open(bytesSource(zip));
    const entry = reader.get("a.bin");
    if (!entry) throw new Error("entry");
    expect(entry.compressedSize * 100).toBeGreaterThan(data.length);
    expect((await reader.readAll(entry, 1 << 30)).length).toBe(data.length);
  });

  test("the total inflated across entries, counted as read", async () => {
    const zip = forgeZip([
      { name: "a", data: "x".repeat(600) },
      { name: "b", data: "y".repeat(600) },
    ]);
    expect(
      await refusal(() => drain(zip, { maxTotalBytes: 1000 })),
    ).toMatchObject({
      code: "total_size_exceeded",
    });
    expect(await refusal(() => drain(zip, { maxTotalBytes: 1200 }))).toBeNull();
  });

  test("an entry larger than its header says still meets the total first, which no caller may take as damage", async () => {
    const noise = new Uint8Array(5000);
    for (let i = 0, x = 3; i < noise.length; i++) {
      x = (Math.imul(x, 1103515245) + 12345) >>> 0;
      noise[i] = x >>> 24;
    }
    const zip = forgeZip([
      { name: "a.bin", data: noise, method: 8, declaredSize: 10 },
    ]);
    const reader = await ZipReader.open(bytesSource(zip), {
      maxTotalBytes: 100,
    });
    const entry = reader.get("a.bin");
    if (!entry) throw new Error("entry");
    expect(await refusal(() => reader.readAll(entry, 1 << 30))).toMatchObject({
      code: "total_size_exceeded",
    });
  });

  test("a CRC that does not match", async () => {
    const zip = forgeZip([{ name: "a", data: "conteúdo", crc: 12345 }]);
    expect(await refusal(() => drain(zip))).toMatchObject({
      code: "crc_mismatch",
    });
  });

  test("an encrypted entry, or a method other than stored and deflated", async () => {
    expect(
      await refusal(() =>
        ZipReader.open(
          bytesSource(forgeZip([{ name: "a", data: "x", flags: 1 }])),
        ),
      ),
    ).toMatchObject({ code: "unsupported_entry" });
    expect(
      await refusal(() =>
        ZipReader.open(
          bytesSource(forgeZip([{ name: "a", data: "x", methodField: 12 }])),
        ),
      ),
    ).toMatchObject({ code: "unsupported_entry" });
  });

  test("an archive comment that holds the end record's signature is not taken for it", async () => {
    const zip = forgeZip([{ name: "a.txt", data: "conteúdo" }]);
    const comment = new Uint8Array(30);
    comment.set([0x50, 0x4b, 0x05, 0x06]);
    const commented = new Uint8Array(zip.length + comment.length);
    commented.set(zip);
    commented.set(comment, zip.length);
    new DataView(commented.buffer).setUint16(
      zip.length - 2,
      comment.length,
      true,
    );
    const reader = await ZipReader.open(bytesSource(commented));
    expect(reader.entries.map((e) => e.path)).toEqual(["a.txt"]);
  });

  test("a Zip64 field shorter than the values it must hold", async () => {
    // NOTE: One central record whose sizes say "see Zip64" and whose extra field is only the Zip64
    // header, declaring 8 bytes it does not have.
    const name = new TextEncoder().encode("a.bin");
    const extra = new Uint8Array([0x01, 0x00, 0x08, 0x00]);
    const central = new Uint8Array(46 + name.length + extra.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint32(20, 0xffffffff, true);
    c.setUint32(24, 0xffffffff, true);
    c.setUint16(28, name.length, true);
    c.setUint16(30, extra.length, true);
    central.set(name, 46);
    central.set(extra, 46 + name.length);
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, 1, true);
    e.setUint16(10, 1, true);
    e.setUint32(12, central.length, true);
    e.setUint32(16, 0, true);
    const zip = new Uint8Array(central.length + end.length);
    zip.set(central);
    zip.set(end, central.length);
    expect(await refusal(() => ZipReader.open(bytesSource(zip)))).toMatchObject(
      {
        code: "not_a_zip",
      },
    );
  });

  test("something that is not a zip", async () => {
    expect(
      await refusal(() =>
        ZipReader.open(bytesSource(new TextEncoder().encode("oi"))),
      ),
    ).toMatchObject({ code: "not_a_zip" });
  });
});

describe("JSON Lines under a line limit", () => {
  async function* pieces(...parts: string[]) {
    for (const part of parts) yield new TextEncoder().encode(part);
  }
  const collect = async (source: AsyncIterable<string>) => {
    const out: string[] = [];
    for await (const line of source) out.push(line);
    return out;
  };

  test("cuts on newlines across chunk boundaries", async () => {
    expect(
      await collect(
        jsonLines(pieces('{"a":', '1}\n{"b"', ":2}\n", '{"c":3}'), 100, "x"),
      ),
    ).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  test("refuses a line past the limit, and accepts one at it", async () => {
    expect(
      await collect(jsonLines(pieces("a".repeat(10), "\n"), 10, "x")),
    ).toEqual(["a".repeat(10)]);
    expect(
      await refusal(() =>
        collect(
          jsonLines(pieces("a".repeat(6), "a".repeat(5)), 10, "data/t.jsonl"),
        ),
      ),
    ).toMatchObject({ code: "line_too_long" });
  });
});
