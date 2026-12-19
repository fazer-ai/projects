import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import { PrismaClient } from "@/../generated/prisma/client";
import { splitPoolBudget } from "@/api/lib/pool-budget";
import { reloadSlot } from "@/api/lib/reload-slot";
import { background } from "@/api/lib/shutdown";
import config from "@/config";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.3). The system client: the owner
// role's connection (`MIGRATION_DATABASE_URL`, BYPASSRLS), for the few paths that must read across
// organizations or before one is known: resolving an API key or an OAuth token by its hash, listing
// a person's organizations, the job claim, the dispatcher's scan and the sweeps. Biome's
// `noRestrictedImports` (`biome.jsonc`) lists the modules allowed to import it, by alias or by a
// relative path, and fails on any other, so the bypass stays a short, reviewed list.
//
// NOTE: fazer-ai/projects#697. The pool is built here and handed to the adapter, so the request
// budget's charge (`request-budget.ts`), one statement on the hot path of every counted request, can
// run it as a named prepared statement on the same connections, without Prisma's query engine in
// between (measured: about half a millisecond less per request). Same connection budget as before.
export const systemPool = new pg.Pool({
  connectionString: config.migrationDatabaseUrl,
  max: splitPoolBudget(config.databasePoolMax).system,
  lock_timeout: config.databaseLockTimeoutMs,
});

// NOTE: a pool handed in is the caller's to close unless the adapter is told otherwise, and every
// script ends the system client with `$disconnect()` (Codex r8 on #807): the adapter closes it.
//
// NOTE: fazer-ai/projects#1254 (docs/hot-reload.md). Released like the app's client in `prisma.ts`, after
// the drain. The pool is ended by hand too: the adapter disposes of it only when the client connected,
// and the budget's charge (`request-budget.ts`) uses the pool directly.
const slot = reloadSlot<{ client: PrismaClient; pool: pg.Pool }>(
  "prisma.system",
  ({ client, pool }) => {
    setTimeout(
      () =>
        background(
          client
            .$disconnect()
            .catch(() => {})
            .then(() => (pool.ended ? undefined : pool.end()))
            .catch(() => {}),
        ),
      config.shutdown.drainMs,
    ).unref?.();
  },
);

const systemPrisma = slot.hold({
  client: new PrismaClient({
    adapter: new PrismaPg(systemPool, { disposeExternalPool: true }),
  }),
  pool: systemPool,
}).client;

export default systemPrisma;
