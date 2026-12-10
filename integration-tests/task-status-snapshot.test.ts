import { afterAll, beforeAll, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: fazer-ai/projects#284. A run stopped between emptying `task_statuses` and putting the seed
// back left the test database without statuses, and the next run photographed the empty table and
// kept it that way.
async function statusCount(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM "task_statuses"
  `;
  return Number(row?.n ?? 0);
}

describeIntegration("the statuses seed of the test database", () => {
  beforeAll(snapshotSeedStatuses);
  afterAll(resetTaskFixtures);

  test("a reset that fails while putting the seed back leaves the statuses as they were", async () => {
    const before = await statusCount();
    expect(before).toBeGreaterThan(0);
    // NOTE: stands in for the run stopping between the two statements: the seed's INSERT fails.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION fail_status_insert() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'stopped mid-reset'; END $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER fail_status_insert BEFORE INSERT ON "task_statuses"
      FOR EACH ROW EXECUTE FUNCTION fail_status_insert()
    `);
    try {
      await expect(resetTaskFixtures()).rejects.toThrow();
    } finally {
      await prisma.$executeRawUnsafe(
        `DROP TRIGGER IF EXISTS fail_status_insert ON "task_statuses"`,
      );
      await prisma.$executeRawUnsafe(
        `DROP FUNCTION IF EXISTS fail_status_insert()`,
      );
    }
    expect(await statusCount()).toBe(before);
  });

  test("an empty statuses table is refused, saying how to recover, not photographed", async () => {
    await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`TRUNCATE TABLE "task_statuses" CASCADE`);
        const failure = await snapshotSeedStatuses(tx).then(
          () => null,
          (error: Error) => error.message,
        );
        expect(failure).toContain("task_statuses is empty");
        expect(failure).toContain("db:test:setup");
        // NOTE: rolled back, so the table keeps its seed for the rest of the suite.
        throw new Error("rollback");
      })
      .catch((error: Error) => {
        if (error.message !== "rollback") throw error;
      });
    expect(await statusCount()).toBeGreaterThan(0);
  });
});
