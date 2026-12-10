import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticArchive } from "@/../scripts/portability/fixtures";
import {
  attachmentPath,
  csvFile,
  readProjectsArchive,
  sanitizeFileName,
  writeProjectsArchive,
} from "@/shared/portability/archive";
import {
  ENTITY_NAMES,
  type EntityName,
  type EntityRecord,
  entityFile,
} from "@/shared/portability/format";
import {
  ArchiveError,
  bytesSource,
  type ZipContent,
  ZipReader,
} from "@/shared/portability/zip";
import { forgeZip, memorySink } from "./zip-forge";

type Fixture = ReturnType<typeof syntheticArchive>;

async function archiveOf(
  fixture: Fixture,
  override: {
    attachment?: (record: EntityRecord<"attachments">) => ZipContent | null;
  } = {},
) {
  const { sink, bytes } = memorySink();
  const { manifest } = await writeProjectsArchive(sink, {
    manifest: {
      exportedAt: fixture.manifest.exportedAt,
      scope: fixture.manifest.scope,
      source: fixture.manifest.source,
      requestedBy: fixture.manifest.requestedBy,
    },
    data: fixture.data,
    attachmentContent:
      override.attachment ??
      ((record) => (record.path && fixture.files.get(record.path)) || null),
    icons: [...fixture.files]
      .filter(([path]) => path.startsWith("icons/"))
      .map(([path, content]) => ({ path, content })),
  });
  return { zip: bytes(), manifest };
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

// NOTE: An archive's entries, decoded, so a test can rebuild it with one entry changed.
async function entriesOf(zip: Uint8Array) {
  const reader = await ZipReader.open(bytesSource(zip));
  const out = new Map<string, Uint8Array>();
  for (const entry of reader.entries)
    out.set(entry.path, await reader.readAll(entry, 1 << 30));
  return out;
}

const rebuild = (entries: Map<string, Uint8Array | string>) =>
  forgeZip([...entries].map(([name, data]) => ({ name, data })));

const LONG = "x".repeat(50_000);

function largeFixture(): Fixture {
  const fixture = syntheticArchive();
  const task = fixture.data.tasks[0];
  if (!task) throw new Error("fixture");
  fixture.data.tasks[0] = {
    ...task,
    title: '=HYPERLINK("http://example.com","clique")',
    description: LONG,
  };
  const compressible = new Uint8Array(2_000_000).fill(0x41);
  const attachment = fixture.data.attachments[0];
  if (!attachment?.path) throw new Error("fixture");
  fixture.files.set(attachment.path, compressible);
  fixture.data.attachments[0] = {
    ...attachment,
    size: compressible.length,
    sha256: new Bun.CryptoHasher("sha256").update(compressible).digest("hex"),
  };
  return fixture;
}

describe("the round trip", () => {
  test("every record comes back as written, with its files verified", async () => {
    const fixture = syntheticArchive();
    const { zip, manifest } = await archiveOf(fixture);
    const read = await readProjectsArchive(bytesSource(zip));
    for (const entity of ENTITY_NAMES) {
      const records: unknown[] = read.data[entity];
      expect({ entity, records }).toEqual({
        entity,
        records: (fixture.data[entity] as EntityRecord<EntityName>[]).map(
          (record) =>
            entity === "attachments"
              ? {
                  ...record,
                  path:
                    (record as EntityRecord<"attachments">).path &&
                    attachmentPath(
                      record.id,
                      (record as EntityRecord<"attachments">).fileName,
                    ),
                }
              : record,
        ),
      });
    }
    expect(read.manifest).toEqual(manifest);
    expect(manifest.counts.tasks).toBe(fixture.data.tasks.length);
    expect(manifest.missing).toEqual([
      { attachmentId: "301", reason: "object_unreadable" },
    ]);
    expect(read.model.attachments.map((a) => a.sourceId)).toEqual(["300"]);
    expect(read.losses).toEqual([
      expect.objectContaining({
        kind: "attachment_missing",
        sourceRef: "attachments:301",
      }),
    ]);
    expect(read.model.source.key).toBe(
      `projects:${fixture.manifest.source.organization.uuid}`,
    );
  });

  test("a 50,000-character description and a highly compressible file are stored, and read back", async () => {
    const fixture = largeFixture();
    const { zip } = await archiveOf(fixture);
    const reader = await ZipReader.open(bytesSource(zip));
    expect(reader.get(entityFile("tasks"))?.method).toBe(0);
    expect(reader.get("attachments/300/nota.txt")?.method).toBe(0);
    const read = await readProjectsArchive(bytesSource(zip));
    expect(read.data.tasks[0]?.description).toBe(LONG);
    expect(read.model.attachments[0]?.size).toBe(2_000_000);
    expect(read.losses.filter((l) => l.kind === "attachment_checksum")).toEqual(
      [],
    );
  });

  test("a title that starts like a formula is prefixed in the CSV and intact in the JSON", async () => {
    const fixture = largeFixture();
    const { zip } = await archiveOf(fixture);
    const entries = await entriesOf(zip);
    const csv = new TextDecoder().decode(entries.get(csvFile("tasks")));
    expect(csv).toContain('"\'=HYPERLINK(""http://example.com"",""clique"")"');
    const jsonl = new TextDecoder().decode(entries.get(entityFile("tasks")));
    expect(JSON.parse(jsonl.split("\n")[0] as string).title).toBe(
      '=HYPERLINK("http://example.com","clique")',
    );
  });

  test("the model carries every entity with its record", async () => {
    const fixture = syntheticArchive();
    const { model } = await readProjectsArchive(
      bytesSource((await archiveOf(fixture)).zip),
    );
    expect(model.tasks.map((t) => t.exact?.id)).toEqual(
      fixture.data.tasks.map((t) => t.id),
    );
    expect(
      model.comments.find((c) => c.entityType === "project")?.entitySourceId,
    ).toBe("30");
    expect(
      model.comments.find((c) => c.body === null)?.deletedAt,
    ).not.toBeNull();
    expect(model.subscriptions.some((s) => s.entity === "project")).toBe(true);
    const reacted = fixture.data.comments.find((c) => c.reactions.length > 0);
    expect(
      model.comments.find((c) => c.sourceId === reacted?.id)?.reactions,
    ).toEqual(
      reacted?.reactions.map((r) => ({
        personSourceId: r.personId,
        emoji: r.emoji,
        createdAt: r.createdAt,
      })),
    );
    expect(model.workflows[0]?.statuses.map((s) => s.category)).toEqual([
      "BACKLOG",
      "TODO",
      "IN_PROGRESS",
      "DONE",
      "CANCELED",
    ]);
  });
});

describe("what the reader refuses or keeps out", () => {
  test("an attachment whose bytes do not match its record is a loss, not an import", async () => {
    const fixture = syntheticArchive();
    const { zip } = await archiveOf(fixture, {
      attachment: (record) => (record.id === "300" ? "bytes trocados" : null),
    });
    const read = await readProjectsArchive(bytesSource(zip));
    expect(read.model.attachments).toEqual([]);
    expect(read.model.losses).toEqual(read.losses);
    expect(read.losses).toContainEqual(
      expect.objectContaining({
        kind: "attachment_checksum",
        sourceRef: "attachments:300",
      }),
    );
  });

  test("a record whose id repeats another's in the same file refuses the archive", async () => {
    const fixture = syntheticArchive();
    const task = fixture.data.tasks[0];
    if (!task) throw new Error("fixture");
    fixture.data.tasks.push({ ...task, title: "Outra com o mesmo id" });
    const { zip } = await archiveOf(fixture);
    expect(
      await refusal(() => readProjectsArchive(bytesSource(zip))),
    ).toMatchObject({
      code: "duplicate_record",
    });
  });

  test("an attachment's content type comes from its bytes, and a false image claim is a loss", async () => {
    const fixture = syntheticArchive();
    const index = fixture.data.attachments.findIndex((a) => a.id === "300");
    const original = fixture.data.attachments[index];
    if (!original) throw new Error("fixture");
    fixture.data.attachments[index] = { ...original, contentType: "image/png" };
    const lying = await readProjectsArchive(
      bytesSource((await archiveOf(fixture)).zip),
    );
    expect(
      lying.model.attachments.find((a) => a.sourceId === "300")?.contentType,
    ).toBe("application/octet-stream");
    expect(lying.losses).toContainEqual(
      expect.objectContaining({
        kind: "attachment_content_type",
        sourceRef: "attachments:300",
      }),
    );
    const honest = await readProjectsArchive(
      bytesSource((await archiveOf(syntheticArchive())).zip),
    );
    expect(
      honest.model.attachments.find((a) => a.sourceId === "300")?.contentType,
    ).toBe("text/plain");
    expect(
      honest.losses.some((l) => l.kind === "attachment_content_type"),
    ).toBe(false);
  });

  test("a project icon missing from the archive, or not an image, is a loss and the project comes without it", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const iconOf = (read: Awaited<ReturnType<typeof readProjectsArchive>>) =>
      read.data.projects.find((p) => p.id === "31")?.icon;
    expect(
      iconOf(await readProjectsArchive(bytesSource(rebuild(entries)))),
    ).toBe("icons/31.png");

    const without = new Map<string, Uint8Array | string>(entries);
    without.delete("icons/31.png");
    const missing = await readProjectsArchive(bytesSource(rebuild(without)));
    expect(iconOf(missing)).toBeNull();
    expect(missing.losses).toContainEqual(
      expect.objectContaining({
        kind: "icon_missing",
        sourceRef: "projects:31",
      }),
    );

    const fake = "<svg onload=x></svg>";
    const manifest = JSON.parse(
      new TextDecoder().decode(entries.get("manifest.json")),
    );
    const listed = manifest.files.find(
      (f: { path: string }) => f.path === "icons/31.png",
    );
    listed.size = fake.length;
    listed.sha256 = new Bun.CryptoHasher("sha256").update(fake).digest("hex");
    const swapped = new Map<string, Uint8Array | string>(entries);
    swapped.set("icons/31.png", fake);
    swapped.set("manifest.json", JSON.stringify(manifest));
    const notImage = await readProjectsArchive(bytesSource(rebuild(swapped)));
    expect(iconOf(notImage)).toBeNull();
    expect(notImage.losses).toContainEqual(
      expect.objectContaining({
        kind: "icon_missing",
        sourceRef: "projects:31",
      }),
    );
  });

  test("an attachment whose bytes are damaged (its CRC off its header) is a loss, and the rest is read", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const path = [...entries.keys()].find((p) =>
      p.startsWith("attachments/300/"),
    );
    if (!path) throw new Error("fixture");
    const zip = forgeZip(
      [...entries].map(([name, data]) =>
        name === path ? { name, data, crc: 0x1234 } : { name, data },
      ),
    );
    const read = await readProjectsArchive(bytesSource(zip));
    expect(read.model.attachments.some((a) => a.sourceId === "300")).toBe(
      false,
    );
    expect(read.losses).toContainEqual(
      expect.objectContaining({
        kind: "attachment_checksum",
        sourceRef: "attachments:300",
      }),
    );
    expect(read.data.tasks.length).toBeGreaterThan(0);
  });

  test("an organization's archive that holds a PERSONAL project is refused", async () => {
    const fixture = syntheticArchive();
    const project = fixture.data.projects[0];
    if (!project) throw new Error("fixture");
    fixture.data.projects[0] = { ...project, kind: "PERSONAL" };
    const { zip } = await archiveOf(fixture);
    expect(
      await refusal(() => readProjectsArchive(bytesSource(zip))),
    ).toMatchObject({
      code: "invalid_record",
    });
  });

  test("a project icon whose bytes are damaged is a loss, not a refusal", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const zip = forgeZip(
      [...entries].map(([name, data]) =>
        name === "icons/31.png" ? { name, data, crc: 0x1234 } : { name, data },
      ),
    );
    const read = await readProjectsArchive(bytesSource(zip));
    expect(read.data.projects.find((p) => p.id === "31")?.icon).toBeNull();
    expect(read.losses).toContainEqual(
      expect.objectContaining({
        kind: "icon_missing",
        sourceRef: "projects:31",
      }),
    );
  });

  test("a data file that does not match the manifest refuses the archive", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const tasks = new TextDecoder().decode(entries.get(entityFile("tasks")));
    const altered = new Map<string, Uint8Array | string>(entries);
    altered.set(
      entityFile("tasks"),
      tasks.replace("Relatório semanal", "Relatório alterado"),
    );
    expect(
      await refusal(() => readProjectsArchive(bytesSource(rebuild(altered)))),
    ).toMatchObject({
      code: "file_checksum_mismatch",
    });
  });

  test("a line outside the format refuses the archive, naming the file and line", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const manifest = JSON.parse(
      new TextDecoder().decode(entries.get("manifest.json")),
    );
    const bad = `${JSON.stringify({ id: "1", kind: "ROBOT" })}\n`;
    const file = manifest.files.find(
      (f: { path: string }) => f.path === "data/people.jsonl",
    );
    file.size = bad.length;
    file.sha256 = new Bun.CryptoHasher("sha256").update(bad).digest("hex");
    manifest.counts.people = 1;
    const altered = new Map<string, Uint8Array | string>(entries);
    altered.set("data/people.jsonl", bad);
    altered.set("manifest.json", JSON.stringify(manifest));
    const verdict = await refusal(() =>
      readProjectsArchive(bytesSource(rebuild(altered))),
    );
    expect(verdict).toMatchObject({ code: "invalid_record" });
    expect(verdict?.message).toContain("data/people.jsonl line 1");
  });

  test("a newer major is refused with the version it needs; a newer minor is read with its extras reported", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const manifest = JSON.parse(
      new TextDecoder().decode(entries.get("manifest.json")),
    );
    const withVersion = (version: string, extra = {}) => {
      const altered = new Map<string, Uint8Array | string>(entries);
      altered.set(
        "manifest.json",
        JSON.stringify({ ...manifest, ...extra, formatVersion: version }),
      );
      return bytesSource(rebuild(altered));
    };
    const major = await refusal(() =>
      readProjectsArchive(withVersion("2.0.0")),
    );
    expect(major).toMatchObject({ code: "newer_major" });
    expect(major?.message).toContain("2.x");
    const minor = await readProjectsArchive(
      withVersion("1.2.0", { signedBy: "x" }),
    );
    expect(minor.newerMinor).toBe(true);
    expect(minor.losses).toContainEqual(
      expect.objectContaining({
        kind: "unknown_field",
        sourceRef: "manifest.json",
      }),
    );
    expect(
      await refusal(() =>
        readProjectsArchive(withVersion("1.0.0", { signedBy: "x" })),
      ),
    ).toMatchObject({
      code: "invalid_manifest",
    });
  });

  test("an archive without a manifest, or with fewer records than it counts", async () => {
    const entries = await entriesOf((await archiveOf(syntheticArchive())).zip);
    const noManifest = new Map<string, Uint8Array | string>(entries);
    noManifest.delete("manifest.json");
    expect(
      await refusal(() =>
        readProjectsArchive(bytesSource(rebuild(noManifest))),
      ),
    ).toMatchObject({
      code: "missing_entry",
    });
    const manifest = JSON.parse(
      new TextDecoder().decode(entries.get("manifest.json")),
    );
    manifest.counts.tasks += 1;
    const counted = new Map<string, Uint8Array | string>(entries);
    counted.set("manifest.json", JSON.stringify(manifest));
    expect(
      await refusal(() => readProjectsArchive(bytesSource(rebuild(counted)))),
    ).toMatchObject({
      code: "count_mismatch",
    });
  });

  test("a line longer than the limit is refused while it is read", async () => {
    const { zip } = await archiveOf(largeFixture());
    expect(
      await refusal(() =>
        readProjectsArchive(bytesSource(zip), { maxLineBytes: 10_000 }),
      ),
    ).toMatchObject({ code: "line_too_long" });
  });
});

describe("the writer", () => {
  test("reads its records as it writes them, spooling the CSV to disk instead of holding the export", async () => {
    const fixture = syntheticArchive();
    const first = fixture.data.tasks[0];
    if (!first) throw new Error("fixture");
    const task: EntityRecord<"tasks"> = first;
    const spoolDir = mkdtempSync(join(tmpdir(), "portability-spool-"));
    let spooledWhileReading = false;
    async function* tasks(): AsyncGenerator<EntityRecord<"tasks">> {
      for (let i = 0; i < 400; i++) {
        if (i === 399) spooledWhileReading = readdirSync(spoolDir).length > 0;
        yield {
          ...task,
          id: String(10_000 + i),
          description: `${i} ${crypto.randomUUID().repeat(20)}`,
        };
      }
    }
    try {
      const { sink, bytes } = memorySink();
      await writeProjectsArchive(
        sink,
        {
          manifest: {
            exportedAt: fixture.manifest.exportedAt,
            scope: fixture.manifest.scope,
            source: fixture.manifest.source,
            requestedBy: fixture.manifest.requestedBy,
          },
          data: { ...fixture.data, tasks: tasks() },
          includeAttachments: false,
        },
        { memoryLimit: 16 * 1024, spoolDir },
      );
      expect(spooledWhileReading).toBe(true);
      expect(readdirSync(spoolDir)).toEqual([]);
      const read = await readProjectsArchive(bytesSource(bytes()));
      expect(read.data.tasks).toHaveLength(400);
    } finally {
      rmSync(spoolDir, { recursive: true, force: true });
    }
  });

  test("an attachment whose stream fails partway goes in missing, and the export finishes", async () => {
    const fixture = syntheticArchive();
    const { zip, manifest } = await archiveOf(fixture, {
      attachment: (record) =>
        record.id === "300"
          ? (async function* () {
              yield new Uint8Array([1, 2, 3]);
              throw new Error("the bucket dropped the connection");
            })()
          : (record.path && fixture.files.get(record.path)) || null,
    });
    expect(manifest.missing).toContainEqual({
      attachmentId: "300",
      reason: "object_unreadable",
    });
    const read = await readProjectsArchive(bytesSource(zip));
    expect(read.data.attachments.find((a) => a.id === "300")?.path).toBeNull();
    expect(read.losses).toContainEqual(
      expect.objectContaining({
        kind: "attachment_missing",
        sourceRef: "attachments:300",
      }),
    );
  });

  test("a failure of the archive's own output still ends the export", async () => {
    const fixture = syntheticArchive();
    let writes = 0;
    await expect(
      writeProjectsArchive(
        {
          write: () => {
            if (++writes > 3) throw new Error("disk full");
          },
        },
        {
          manifest: {
            exportedAt: fixture.manifest.exportedAt,
            scope: fixture.manifest.scope,
            source: fixture.manifest.source,
            requestedBy: fixture.manifest.requestedBy,
          },
          data: fixture.data,
          attachmentContent: (record) =>
            (record.path && fixture.files.get(record.path)) || null,
        },
      ),
    ).rejects.toThrow("disk full");
  });

  test("refuses a record outside the format instead of writing half an archive", async () => {
    const fixture = syntheticArchive();
    const task = fixture.data.tasks[0];
    if (!task) throw new Error("fixture");
    fixture.data.tasks[0] = { ...task, priority: 9 };
    await expect(archiveOf(fixture)).rejects.toThrow(/tasks record 0/);
  });

  test("names each file in the manifest with the size and hash of its bytes", async () => {
    const { zip, manifest } = await archiveOf(syntheticArchive());
    const entries = await entriesOf(zip);
    expect(manifest.files.map((f) => f.path).sort()).toEqual(
      [...entries.keys()].filter((p) => p !== "manifest.json").sort(),
    );
    for (const file of manifest.files) {
      const bytes = entries.get(file.path) ?? new Uint8Array();
      expect(bytes.length).toBe(file.size);
      expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(
        file.sha256,
      );
    }
  });

  test("a file name is made safe for its path, and keeps its original in the record", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("____etc_passwd");
    expect(sanitizeFileName("pa..sswd...txt")).toBe("pa_sswd_txt");
    expect(sanitizeFileName("relatório.final.pdf")).toBe("relatório.final.pdf");
    expect(sanitizeFileName("..")).toBe("file");
    expect(sanitizeFileName("a\u0000b\nc.txt")).toBe("abc.txt");
    const long = `${"ção".repeat(100)}.pdf`;
    expect(
      new TextEncoder().encode(sanitizeFileName(long)).length,
    ).toBeLessThanOrEqual(200);
    expect(attachmentPath("7", "a/b.png")).toBe("attachments/7/a_b.png");
  });
});
