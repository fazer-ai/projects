import { afterEach, expect, test } from "bun:test";
import {
  syntheticArchive,
  toJsonLines,
} from "@/../scripts/portability/fixtures";
import {
  type AssembleCheckpoint,
  type AssembleInput,
  assembleExport,
  PART_BYTES,
} from "@/api/features/portability/exports.assemble";
import { removePrefix } from "@/api/features/portability/exports.storage";
import { readProjectsArchive } from "@/shared/portability/archive";
import { ENTITY_NAMES, type EntityName } from "@/shared/portability/format";
import { bytesSource } from "@/shared/portability/zip";
import { bucket, describeWithBucket, sha256Hex } from "./helpers/attachments";

// NOTE: fazer-ai/projects#677 (docs/portability.md 3.3). The zip phase resumed from a checkpoint by a
// fresh call, which is what another replica's run is (a new writer, a new sink, the row's checkpoint),
// ends with the same bytes as a run that was never stopped: once stopped cleanly at a checkpoint, and
// once dying past it after more parts went up, which the resume overwrites.

const MB = 1024 * 1024;

// NOTE: Bytes that do not compress (the shared `bytesOf` is a linear congruence whose low byte repeats
// every 256, which deflates to almost nothing).
function noise(size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let at = 0; at < size; at += 65536)
    crypto.getRandomValues(out.subarray(at, Math.min(size, at + 65536)));
  return out;
}

async function stageFixture(prefix: string) {
  const fixture = syntheticArchive();
  const data = structuredClone(fixture.data);
  // NOTE: Three files of 7 MiB each that do not compress, so a part of 8 MiB goes up during the second
  // and the third, and the assembly checkpoints after each of them with the rest held as its carry.
  const base = data.attachments[0];
  if (!base) throw new Error("the fixture has an attachment");
  const files = [] as Array<{
    id: string;
    storageKey: string;
    fileName: string;
  }>;
  data.attachments = [];
  for (const index of [0, 1, 2]) {
    const bytes = noise(7 * MB);
    const id = `${900 + index}`;
    const fileName = `grande-${index}.bin`;
    const storageKey = `${prefix}objects/${id}`;
    await bucket.write(storageKey, bytes);
    files.push({ id, storageKey, fileName });
    data.attachments.push({
      ...base,
      id,
      fileName,
      contentType: "application/octet-stream",
      size: bytes.length,
      sha256: sha256Hex(bytes),
      path: `attachments/${id}/${fileName}`,
    });
  }
  for (const entity of ENTITY_NAMES)
    await bucket.write(
      `${prefix}${entity}.jsonl`,
      toJsonLines(data[entity] as unknown[]),
    );
  await bucket.write(
    `${prefix}files.json`,
    JSON.stringify({ attachments: files, icons: [] }),
  );
  const counts = Object.fromEntries(
    ENTITY_NAMES.map((e) => [e, (data[e] as unknown[]).length]),
  ) as Record<EntityName, number>;
  return { fixture, counts };
}

function input(
  prefix: string,
  zipKey: string,
  staged: Awaited<ReturnType<typeof stageFixture>>,
  checkpoint: AssembleCheckpoint | null,
  onCheckpoint: AssembleInput["onCheckpoint"],
): AssembleInput {
  const { manifest } = staged.fixture;
  return {
    backend: "bucket",
    stagingPrefix: prefix,
    zipKey,
    manifest: {
      exportedAt: manifest.exportedAt,
      scope: manifest.scope,
      source: manifest.source,
      requestedBy: manifest.requestedBy,
    },
    counts: staged.counts,
    includeAttachments: true,
    checkpoint,
    onCheckpoint,
    checkpointEveryMs: 0,
  };
}

async function zipBytes(key: string): Promise<Uint8Array> {
  return new Uint8Array(await bucket.file(key).arrayBuffer());
}

describeWithBucket("export zip phase resumed", () => {
  // NOTE: Every object a test writes (its sources, carries and zips) lives under one root of its own,
  // removed after it whatever the outcome; nothing here has an export row for the sweep to act on.
  const roots: string[] = [];
  const newRoot = () => {
    const root = `exports/test-${crypto.randomUUID()}/`;
    roots.push(root);
    return root;
  };
  afterEach(async () => {
    for (const root of roots.splice(0)) await removePrefix("bucket", root);
  });

  test("stopped at a checkpoint and resumed by a fresh run, the zip is the one an unbroken run writes", async () => {
    const root = newRoot();
    const prefix = `${root}staging/`;
    const staged = await stageFixture(prefix);
    const whole = `${root}whole.zip`;
    const done = await assembleExport(
      input(prefix, whole, staged, null, async () => true),
    );
    expect(done.done).toBe(true);

    const resumed = `${root}resumed.zip`;
    let saved: AssembleCheckpoint | null = null;
    let runs = 0;
    let checkpoints = 0;
    while (true) {
      runs++;
      // NOTE: Each run stops at the first checkpoint past the multipart start, like a run whose time
      // budget is spent.
      let seen = 0;
      const result = await assembleExport(
        input(prefix, resumed, staged, saved, async (checkpoint) => {
          saved = checkpoint;
          checkpoints++;
          seen++;
          return seen < 2 ? true : "yield";
        }),
      );
      if (result.done) break;
      expect(runs).toBeLessThan(10);
    }
    expect(runs).toBeGreaterThan(1);
    expect(checkpoints).toBeGreaterThan(2);
    // NOTE: R2 refuses a completion whose parts before the last differ in size.
    for (const part of (saved as AssembleCheckpoint | null)?.multipart?.parts ??
      [])
      expect(part.size).toBe(PART_BYTES);
    const a = await zipBytes(whole);
    const b = await zipBytes(resumed);
    expect(sha256Hex(b)).toBe(sha256Hex(a));
    const read = await readProjectsArchive(bytesSource(b));
    expect(read.model.attachments).toHaveLength(3);
  });

  test("a run that died after more parts went up resumes from the last checkpoint and overwrites them", async () => {
    const root = newRoot();
    const prefix = `${root}staging/`;
    const staged = await stageFixture(prefix);
    const whole = `${root}whole.zip`;
    await assembleExport(input(prefix, whole, staged, null, async () => true));

    const resumed = `${root}resumed.zip`;
    let saved: AssembleCheckpoint | null = null;
    let calls = 0;
    // NOTE: The first run keeps the checkpoint after the first file and then dies at the next one,
    // with the second file's parts already uploaded under numbers the checkpoint does not list.
    await expect(
      assembleExport(
        input(prefix, resumed, staged, null, async (checkpoint) => {
          calls++;
          if (calls <= 2) {
            saved = checkpoint;
            return true;
          }
          throw new Error("the process died");
        }),
      ),
    ).rejects.toThrow("the process died");
    expect(
      (saved as AssembleCheckpoint | null)?.multipart?.parts.length,
    ).toBeGreaterThan(0);
    const result = await assembleExport(
      input(prefix, resumed, staged, saved, async () => true),
    );
    expect(result.done).toBe(true);
    expect(sha256Hex(await zipBytes(resumed))).toBe(
      sha256Hex(await zipBytes(whole)),
    );
  });

  test("a run that died after completing the upload, before the row went READY, finds the zip done", async () => {
    const root = newRoot();
    const prefix = `${root}staging/`;
    const staged = await stageFixture(prefix);
    const key = `${root}export.zip`;
    let last: AssembleCheckpoint | null = null;
    const done = await assembleExport(
      input(prefix, key, staged, null, async (checkpoint) => {
        last = checkpoint;
        return true;
      }),
    );
    expect(done.done).toBe(true);
    // NOTE: Its upload id is spent; resuming the upload would fail on every retry.
    const again = await assembleExport(
      input(prefix, key, staged, last, async () => true),
    );
    expect(again).toEqual({
      done: true,
      manifest: null,
      size: (await zipBytes(key)).length,
    });
  });
});
