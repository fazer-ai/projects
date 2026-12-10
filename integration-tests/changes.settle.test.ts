import { expect, test } from "bun:test";
import {
  listChanges,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { settleChanges } from "./helpers/changes";
import {
  api,
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#126. `settleChanges()` is what every feed test waits on before reading its
// own activity, so it has to wait for what the feed itself decides with: the database's clock. The
// fixed sleep it replaced (window + 200 ms on the test process's clock) read the feed too early
// whenever the two disagreed by more than those 200 ms, which is what an `activities` row written
// 600 ms "ahead" stands in for here: the database says it is younger than the process thinks.

async function feedActions(cookie: string): Promise<string[]> {
  const res = await api("/api/v1/changes?since=0", {
    headers: withCookie(cookie),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: Array<{ action: string }> };
  return body.data.map((c) => c.action);
}

async function writeOwnActivity(
  userId: bigint,
  action: string,
  aheadMs: number,
) {
  await prisma.$transaction(async (tx) => {
    await recordActivity(tx, {
      entityType: "USER",
      entityId: userId,
      actorId: userId,
      actorVia: "SYSTEM",
      // NOTE: a marker, not an action the API records; the column takes any string.
      action: action as never,
    });
  });
  if (aheadMs > 0) {
    await prisma.$executeRaw`
      UPDATE activities SET created_at = created_at + make_interval(secs => ${aheadMs / 1000}::float8)
      WHERE action = ${action}
    `;
  }
}

describeIntegration("settleChanges waits on the feed's own clock", () => {
  test("a row the database dates later than the test process thinks is visible once it returns", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    await writeOwnActivity(admin.id, "test.ahead", 600);

    await settleChanges();
    expect(await feedActions(cookie)).toContain("test.ahead");
  });

  test("it returns as soon as the feed would show every row, not a fixed time later", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = await sessionCookieFor(admin);
    await writeOwnActivity(admin.id, "test.now", 0);
    expect(await feedActions(cookie)).not.toContain("test.now");

    await settleChanges();
    expect(await feedActions(cookie)).toContain("test.now");
  });

  test("a row that never leaves the window fails by name instead of hanging", async () => {
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    await writeOwnActivity(admin.id, "test.stuck", 60_000);
    await expect(settleChanges(300)).rejects.toThrow(
      /1 activities still inside the 2000 ms visibility window after 300 ms/,
    );
  });

  // NOTE: fazer-ai/projects#167. The contract itself, with no clock involved: settled means every row
  // is older than the cutoff the feed reads, compared exactly as the feed compares (`created_at <
  // cutoff`, the cutoff a millisecond `Date`). The row here is five seconds old by the database clock,
  // so a helper that recomputed `now() - window` in SQL called it settled at once; with the cutoff on
  // the row's own millisecond the feed still hides it, and the helper must keep waiting. One
  // millisecond later the feed shows it, and the helper must return.
  test("it waits while the feed's cutoff is still at a row's own millisecond, and returns once past it", async () => {
    const [row] = await prisma.$queryRaw<Array<{ createdAt: Date }>>`
      INSERT INTO activities (entity_type, entity_id, actor_via, action, created_at)
      VALUES ('USER', 1, 'SYSTEM', 'test.pinned', clock_timestamp() - interval '5 seconds')
      RETURNING created_at AS "createdAt"`;
    const createdAt = row?.createdAt as Date;
    await expect(
      settleChanges(300, async () => new Date(createdAt.getTime())),
    ).rejects.toThrow(/1 activities still inside/);
    await settleChanges(300, async () => new Date(createdAt.getTime() + 1));
  });

  // NOTE: fazer-ai/projects#167. "Settled" has to mean the feed shows the rows, to the millisecond:
  // the feed's cutoff is a JS `Date` (milliseconds) and `created_at` is stored to the millisecond, so
  // a helper that recomputed `now() - window` in SQL, with microseconds, said "settled" while the
  // feed's cutoff still equalled a row's `created_at`. Each round puts one activity right at the edge
  // of the window (`created_at` two seconds behind the database clock), settles and reads the feed
  // from just before it: measured, that helper left the row out in 437 of 1,000 rounds.
  test("once it returns, a row at the very edge of the window is in the feed", async () => {
    const reader = await createHuman({
      email: "leitor@example.com",
      handle: "leitor",
    });
    const viewer = {
      user: reader,
      via: "WEB",
      orgId: 1n,
      scopes: ["read", "admin"],
      keyId: null,
    } as never;
    const missing: string[] = [];
    for (let round = 0; round < 40; round++) {
      const [row] = await prisma.$queryRaw<Array<{ id: bigint }>>`
        INSERT INTO activities (entity_type, entity_id, actor_id, actor_via, action, created_at)
        VALUES ('USER', ${reader.id}, ${reader.id}, 'SYSTEM', 'test.edge', clock_timestamp() - interval '2 seconds')
        RETURNING id`;
      const id = row?.id as bigint;
      await settleChanges();
      const page = await inOrganization(1n, () =>
        listChanges({ since: id - 1n, limit: 10, viewer }),
      );
      if (!page.data.some((d) => d.id === String(id))) missing.push(String(id));
    }
    expect(missing).toEqual([]);
  });
});
