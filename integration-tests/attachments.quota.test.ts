import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { backgroundSettled } from "@/api/lib/background";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  attachmentContent,
  beginUpload,
  bytesOf,
  completeUpload,
  deleteAttachment,
  describeWithBucket,
  failingBucket,
  listAttachments,
  putTo,
  restoreAttachment,
  sha256Hex,
  type Upload,
  uploadFile,
} from "./helpers/attachments";
import { people } from "./helpers/collaboration";
import { callTool } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

const { sweepAttachments, recountStorage } = await import(
  "@/api/features/attachments/attachments.jobs"
);

// NOTE: fazer-ai/projects#694 (docs/saas.md, section 3.3). `ATTACHMENTS_ORG_MAX_BYTES` caps what an
// organization's files take in the bucket; usage is `organizations.storage_bytes`. An upload that
// would pass it is a 413 `storage_quota`; nothing is removed for being over it.

const DAY = 24 * 60 * 60_000;
const later = (ms: number) => new Date(Date.now() + ms);

async function used(): Promise<bigint> {
  const [row] = await prisma.$queryRaw<Array<{ n: bigint }>>`
    SELECT storage_bytes AS n FROM organizations WHERE id = 1
  `;
  return row?.n ?? -1n;
}

async function rows(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM attachments
  `;
  return row?.n ?? 0;
}

const file = (size: number, seed = 3) => ({
  fileName: `f${seed}.bin`,
  contentType: "application/octet-stream",
  bytes: bytesOf(size, seed),
});

async function setting() {
  const { asGabriel, gabriel } = await people();
  const project = await createProject(asGabriel, { title: "P" });
  const task = await createTask(asGabriel, {
    title: "t",
    projectId: project.id,
  });
  return { asGabriel, gabriel, task };
}

describeWithBucket("organization storage quota", () => {
  describeIntegration("ATTACHMENTS_ORG_MAX_BYTES", () => {
    const saved = config.limits.orgStorageBytes;
    beforeAll(snapshotSeedStatuses);
    // NOTE: the fixtures empty `attachments` with a TRUNCATE, which fires no row trigger. After the
    // last test too: the suite runs its files in one process and in a random order, and the 9 TB one
    // of these leaves refused the uploads of the next file (fazer-ai/projects#669).
    const empty = async () => {
      await resetTaskFixtures();
      await prisma.$executeRaw`UPDATE organizations SET storage_bytes = 0`;
    };
    beforeEach(async () => {
      await empty();
      config.limits.orgStorageBytes = 1000n;
    });
    afterEach(() => {
      config.limits.orgStorageBytes = saved;
    });
    afterAll(empty);

    test("a begin that would pass the quota is a 413 storage_quota with the numbers, and leaves no row", async () => {
      const { asGabriel, task } = await setting();
      await uploadFile(asGabriel, task.id, file(600));
      expect(await used()).toBe(600n);
      const bytes = bytesOf(401, 9);
      const refused = await beginUpload(asGabriel, task.id, {
        fileName: "big.bin",
        contentType: "application/octet-stream",
        size: 401,
        sha256: sha256Hex(bytes),
      });
      expect(refused.status).toBe(413);
      expect(await refused.json()).toEqual(
        expect.objectContaining({
          code: "storage_quota",
          usedBytes: 600,
          allowedBytes: 1000,
          // NOTE: in powers of 1000, like the Admin card: the 1000 bytes of the variable read "1 KB".
          error: expect.stringContaining("600 B of the 1 KB"),
        }),
      );
      expect(await rows()).toBe(1);
      // NOTE: the exact fit goes in.
      await uploadFile(asGabriel, task.id, file(400, 4));
      expect(await used()).toBe(1000n);
    });

    // NOTE: fazer-ai/projects#843. The rest of the notice is in `storage-notices.test.ts`, with no bucket.
    test("a real upload that crosses 80% leaves one notice of it, and a refused one tells the storage is full", async () => {
      const { asGabriel, task } = await setting();
      const told = async () => {
        await backgroundSettled();
        return prisma.job.count({
          where: { kind: { in: ["storage_notice", "storage_refused"] } },
        });
      };
      const before = await told();
      await uploadFile(asGabriel, task.id, file(799));
      expect(await told()).toBe(before);
      await uploadFile(asGabriel, task.id, file(161, 4));
      expect(await told()).toBe(before + 1);
      const bytes = bytesOf(100, 9);
      const refused = await beginUpload(asGabriel, task.id, {
        fileName: "big.bin",
        contentType: "application/octet-stream",
        size: 100,
        sha256: sha256Hex(bytes),
      });
      expect(refused.status).toBe(413);
      expect(await told()).toBe(before + 2);
    });

    test("two uploads that each fit alone but not together: the second complete is refused and the counter holds only the first", async () => {
      const { asGabriel, task } = await setting();
      const begin = async (size: number, seed: number) => {
        const bytes = bytesOf(size, seed);
        const res = await beginUpload(asGabriel, task.id, {
          fileName: `x${seed}.bin`,
          contentType: "application/octet-stream",
          size,
          sha256: sha256Hex(bytes),
        });
        expect(res.status).toBe(201);
        const body = (await res.json()) as {
          attachment: { id: string };
          upload: Upload;
        };
        expect((await putTo(body.upload, bytes)).status).toBe(200);
        return body.attachment.id;
      };
      const first = await begin(700, 1);
      const second = await begin(700, 2);
      expect((await completeUpload(asGabriel, first)).status).toBe(200);
      const refused = await completeUpload(asGabriel, second);
      expect(refused.status).toBe(413);
      expect(await refused.json()).toEqual(
        expect.objectContaining({ code: "storage_quota", usedBytes: 700 }),
      );
      expect(await used()).toBe(700n);
    });

    test("a complete that races another for the room waits for its lock and counts its bytes", async () => {
      const { asGabriel, task } = await setting();
      const bytes = bytesOf(700, 5);
      const begun = (await (
        await beginUpload(asGabriel, task.id, {
          fileName: "late.bin",
          contentType: "application/octet-stream",
          size: 700,
          sha256: sha256Hex(bytes),
        })
      ).json()) as { attachment: { id: string }; upload: Upload };
      expect((await putTo(begun.upload, bytes)).status).toBe(200);
      // NOTE: another complete, held open with the organization's row locked and its 700 bytes
      // counted by the trigger but not committed. Without its own lock this complete reads 0 and lands.
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => {};
      const lockTaken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const other = prisma.$transaction(
        async (tx) => {
          // NOTE: the row lock a trigger's UPDATE takes (no key update), as a complete's would. An
          // explicit FOR UPDATE here would also block the ledger's foreign-key check on the
          // organization and hide whether the complete itself locks before it reads.
          await tx.$executeRaw`UPDATE organizations SET storage_bytes = storage_bytes + 700 WHERE id = 1`;
          locked();
          await held;
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      const racing = completeUpload(asGabriel, begun.attachment.id);
      const early = await Promise.race([
        racing.then(() => "answered"),
        Bun.sleep(500).then(() => "waiting"),
      ]);
      release();
      await other;
      expect(early).toBe("waiting");
      const refused = await racing;
      expect(refused.status).toBe(413);
      expect(await used()).toBe(700n);
    });

    test("an organization over its quota keeps and serves every file; it only cannot add", async () => {
      const { asGabriel, task } = await setting();
      const a = await uploadFile(asGabriel, task.id, file(500, 1));
      const b = await uploadFile(asGabriel, task.id, file(500, 2));
      config.limits.orgStorageBytes = 100n;
      const listed = (await (
        await listAttachments(asGabriel, task.id)
      ).json()) as {
        data: Array<{ id: string }>;
      };
      expect(listed.data.map((row) => row.id).sort()).toEqual(
        [a.id, b.id].sort(),
      );
      expect((await attachmentContent(asGabriel, a.id)).status).toBeLessThan(
        400,
      );
      expect(
        (
          await beginUpload(asGabriel, task.id, {
            fileName: "one.bin",
            contentType: "application/octet-stream",
            size: 1,
          })
        ).status,
      ).toBe(413);
      expect(await used()).toBe(1000n);
    });

    test("with no ceiling set, a counter of any size does not hold an upload back", async () => {
      config.limits.orgStorageBytes = null;
      const { asGabriel, task } = await setting();
      await prisma.$executeRaw`UPDATE organizations SET storage_bytes = 9000000000000 WHERE id = 1`;
      await uploadFile(asGabriel, task.id, file(300));
      expect(await used()).toBe(9000000000300n);
    });

    test("the counter follows a file: in on complete, kept in the trash and on restore, out when the sweep purges it", async () => {
      const { asGabriel, task } = await setting();
      const kept = await uploadFile(asGabriel, task.id, file(200, 1));
      const gone = await uploadFile(asGabriel, task.id, file(300, 2));
      expect(await used()).toBe(500n);
      expect((await deleteAttachment(asGabriel, gone.id)).status).toBe(200);
      expect(await used()).toBe(500n);
      expect((await restoreAttachment(asGabriel, gone.id)).status).toBe(200);
      expect((await deleteAttachment(asGabriel, gone.id)).status).toBe(200);
      await sweepAttachments({ now: later(7 * DAY + 60 * 60_000) });
      expect(await used()).toBe(200n);
      expect(kept.size).toBe(200);
    });

    test("a purge the bucket refused keeps its bytes counted until a later pass deletes them", async () => {
      const { asGabriel, task } = await setting();
      const gone = await uploadFile(asGabriel, task.id, file(300, 2));
      expect((await deleteAttachment(asGabriel, gone.id)).status).toBe(200);
      const down = await failingBucket();
      try {
        const pass = await sweepAttachments({
          now: later(7 * DAY + 60 * 60_000),
        });
        expect(pass.failed).toBeGreaterThanOrEqual(1);
      } finally {
        await down.stop();
      }
      expect(await used()).toBe(300n);
      // NOTE: the recount agrees: the bytes are still in the bucket.
      await recountStorage();
      expect(await used()).toBe(300n);
      await sweepAttachments({ now: later(7 * DAY + 2 * 60 * 60_000) });
      expect(await used()).toBe(0n);
    });

    test("the nightly recount repairs a counter that drifted", async () => {
      const { asGabriel, task } = await setting();
      await uploadFile(asGabriel, task.id, file(250));
      await prisma.$executeRaw`UPDATE organizations SET storage_bytes = 999999 WHERE id = 1`;
      const pass = await recountStorage();
      expect(pass.corrected).toBeGreaterThanOrEqual(1);
      expect(await used()).toBe(250n);
    });

    test("attachment_upload over the quota is refused with storage_quota and writes nothing", async () => {
      const { asGabriel, gabriel, task } = await setting();
      await uploadFile(asGabriel, task.id, file(900));
      const token = (
        await createKeyByCookie(await sessionCookieFor(gabriel), {
          name: "claude",
          scopes: ["read", "write"],
        })
      ).token;
      const refused = await callTool(token, "attachment_upload", {
        taskId: task.id,
        fileName: "inline.bin",
        contentType: "application/octet-stream",
        contentBase64: Buffer.from(bytesOf(200, 8)).toString("base64"),
      });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toEqual(
        expect.objectContaining({
          code: "storage_quota",
          usedBytes: 900,
          allowedBytes: 1000,
        }),
      );
      expect(await rows()).toBe(1);
      expect(await used()).toBe(900n);
    });

    test("attachment_upload checks again under the lock when it turns the file READY, after its unlocked look", async () => {
      const { asGabriel, gabriel, task } = await setting();
      await uploadFile(asGabriel, task.id, file(700));
      const token = (
        await createKeyByCookie(await sessionCookieFor(gabriel), {
          name: "claude",
          scopes: ["read", "write"],
        })
      ).token;
      // NOTE: another write holds the organization's row with 200 more bytes, not committed: the
      // tool's first look (no lock) still sees 700 and lets the 200 bytes go up; the check that turns
      // them READY waits for the lock and then sees 900.
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked: () => void = () => {};
      const lockTaken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const other = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`UPDATE organizations SET storage_bytes = storage_bytes + 200 WHERE id = 1`;
          locked();
          await held;
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      const call = callTool(token, "attachment_upload", {
        taskId: task.id,
        fileName: "inline.bin",
        contentType: "application/octet-stream",
        contentBase64: Buffer.from(bytesOf(200, 8)).toString("base64"),
      });
      await Bun.sleep(500);
      release();
      await other;
      const refused = await call;
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toEqual(
        expect.objectContaining({ code: "storage_quota", usedBytes: 900 }),
      );
      expect(await used()).toBe(900n);
    });

    test("each organization is held to its own counter, and the operator's Admin limits show the instance's total", async () => {
      try {
        await openOrganization(2n, "outra");
        // NOTE: the other organization is past the ceiling; this one's upload is not held by it.
        await prisma.$executeRaw`UPDATE organizations SET storage_bytes = 5000 WHERE id = 2`;
        const { asGabriel, task } = await setting();
        await uploadFile(asGabriel, task.id, file(600));
        const operator = await createHuman({
          email: "oscar@example.com",
          handle: "oscar",
          role: "ADMIN",
        });
        const asOperator = withCookie(await sessionCookieFor(operator));
        const res = await api("/api/admin/limits", { headers: asOperator });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          attachmentsConfigured: true,
          agentsPerPerson: {
            variable: "AGENTS_PER_PERSON_MAX",
            value: config.limits.agentsPerPerson,
          },
          legal: {
            terms: { variable: "TERMS_URL", url: config.legal.termsUrl },
            privacy: { variable: "PRIVACY_URL", url: config.legal.privacyUrl },
          },
          requestBudget: {
            variable: "AGENT_REQUESTS_PER_MIN_PER_PERSON",
            perMinute: config.limits.agentRequestsPerMinPerPerson,
          },
          storage: {
            variable: "ATTACHMENTS_ORG_MAX_BYTES",
            allowedBytes: 1000,
            storedBytes: 5600,
          },
        });
        // NOTE: the operator's alone: an organization's member is refused.
        expect(
          (await api("/api/admin/limits", { headers: asGabriel })).status,
        ).toBe(403);
      } finally {
        await dropOtherOrganizations();
      }
    });

    // NOTE: fazer-ai/projects#818. The card listed every organization in one answer; with 200 of them
    // the answer is still three numbers and a total, and the total counts every one of them.
    test("with 200 organizations the Admin limits answer no list, and a total of them all", async () => {
      try {
        await prisma.$executeRaw`
          INSERT INTO organizations (id, slug, name, storage_bytes)
          SELECT n, 'semeada-' || n, 'Semeada ' || n, 1000
          FROM generate_series(2, 201) AS n`;
        // NOTE: a deleted organization's files stay in the bucket for the export window, so they
        // still count in what the instance holds.
        await prisma.$executeRaw`UPDATE organizations SET deleted_at = now() WHERE id = 2`;
        const operator = await createHuman({
          email: "oscar@example.com",
          handle: "oscar",
          role: "ADMIN",
        });
        const res = await api("/api/admin/limits", {
          headers: withCookie(await sessionCookieFor(operator)),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown> & {
          storage: { storedBytes: number };
        };
        // NOTE: `community` is the Cloud edition's read-only page (#695), not a list; `requestBudget`
        // is the budget per person (#804), one value; `legal` the two links of #861.
        expect(
          Object.keys(body)
            .filter((key) => key !== "community")
            .sort(),
        ).toEqual([
          "agentsPerPerson",
          "attachmentsConfigured",
          "legal",
          "requestBudget",
          "storage",
        ]);
        expect(JSON.stringify(body)).not.toContain("Semeada");
        const one = await prisma.organization.findUniqueOrThrow({
          where: { id: 1n },
          select: { storageBytes: true },
        });
        expect(body.storage.storedBytes).toBe(
          200 * 1000 + Number(one.storageBytes),
        );
      } finally {
        await dropOtherOrganizations();
      }
    });
  });
});
