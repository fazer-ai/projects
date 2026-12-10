import { afterAll, beforeAll } from "bun:test";
import { readdir } from "node:fs/promises";
import { scratchSchemas } from "./scratch-schema";

const MIGRATIONS_DIR = `${import.meta.dir}/../../prisma/migrations`;

// NOTE: A migration test's scratch schema sits in the test database, with every table, index and
// constraint the migrations create, while that test runs (a concurrent run in another process
// included) and, when the run is killed, until the next run of a migration file sweeps it
// (helpers/scratch-schema.ts, #43). A catalog query that does not filter by schema
// (`pg_indexes`, `information_schema.columns`) then sees each of them twice and fails on something
// unrelated. A file that reads the catalog calls this inside its describe to run with such an orphan
// present: a scratch schema with every migration applied, exactly as a migration test leaves it,
// which the file drops when it ends.
export function withOrphanSchema(): void {
  const scratches = scratchSchemas(
    process.env.TEST_DATABASE_URL as string,
    "scratch_orphan_",
  );
  beforeAll(async () => {
    const orphan = await scratches.fresh();
    const dirs = (await readdir(MIGRATIONS_DIR, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const dir of dirs) {
      await orphan.unsafe(
        await Bun.file(`${MIGRATIONS_DIR}/${dir}/migration.sql`).text(),
      );
    }
  }, 30_000);
  afterAll(() => scratches.dropAll());
}
