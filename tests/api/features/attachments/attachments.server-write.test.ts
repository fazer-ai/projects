import { describe, expect, test } from "bun:test";
import type { S3Client } from "bun";
import type { PrismaClient } from "@/../generated/prisma/client";
import {
  declared,
  SERVER_WRITE_WINDOW_MS,
} from "@/api/features/attachments/attachments.model";
import { stageAndWrite } from "@/api/features/attachments/attachments.server-write";

// NOTE: fazer-ai/projects#210. A write the server makes itself (the MCP's inline upload) may only
// start before its staging row's `writableUntil`, which the sweep waits out before it takes the row: a staging INSERT whose answer came late, or a process suspended past the window,
// must not put an object in the bucket after its row was swept (Codex r23 on #234). The clock is the
// function's own `now`, so the late answer is a step of that clock, not a wait.

function fakes(advanceOnCreate: number) {
  let clock = 1_000_000;
  const writes: string[] = [];
  const created: Array<{ writableUntil: Date }> = [];
  const db = {
    attachment: {
      create: async ({ data }: { data: { writableUntil: Date } }) => {
        created.push(data);
        clock += advanceOnCreate;
        return { id: 7n, storageKey: "attachments/k" };
      },
    },
  } as unknown as PrismaClient;
  const s3 = {
    write: async (key: string) => {
      writes.push(key);
      return 0;
    },
  } as unknown as S3Client;
  return { db, s3, writes, created, now: () => clock };
}

const file = declared(
  { fileName: "nota.txt", contentType: "text/plain", size: 3 },
  1024,
);
const bytes = new TextEncoder().encode("abc");
const origin = { uploadedById: 1n, via: "MCP" as const, orgId: 1n };

describe("stageAndWrite and the staging deadline", () => {
  test("a staging row answered in time is written", async () => {
    const { db, s3, writes, created, now } = fakes(1_000);
    const staged = await stageAndWrite(db, s3, 3n, file, bytes, origin, now);
    expect(staged).toEqual({ id: 7n, taskId: 3n });
    expect(writes).toEqual(["attachments/k"]);
    expect(created[0]?.writableUntil.getTime()).toBe(
      1_000_000 + SERVER_WRITE_WINDOW_MS,
    );
  });

  test("a staging row answered after its deadline is not written, and the error says so", async () => {
    const { db, s3, writes, now } = fakes(SERVER_WRITE_WINDOW_MS);
    await expect(
      stageAndWrite(db, s3, 3n, file, bytes, origin, now),
    ).rejects.toThrow("stale_write");
    expect(writes).toEqual([]);
  });
});
