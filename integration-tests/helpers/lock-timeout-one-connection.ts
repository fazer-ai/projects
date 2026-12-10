// NOTE: fazer-ai/projects#779. Run as its own process, so its clients connect with the
// DATABASE_LOCK_TIMEOUT_MS the test gives it. Another session holds the advisory lock `LOCK_KEY`; each
// probe asks for it through one path that is not an interactive transaction (a lone operation of the
// app client inside an organization, a bare statement of the app client outside one, a lone statement
// of the system client) and reports, as JSON, the SQLSTATE it failed with and how long it waited.

import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";

const key = BigInt(process.env.LOCK_KEY as string);

function sqlState(error: unknown): string | null {
  const text = JSON.stringify(error) ?? "";
  return text.match(/\b(55P03|57014)\b/)?.[1] ?? null;
}

async function probe(run: () => PromiseLike<unknown>) {
  const started = Date.now();
  try {
    await run();
    return { ok: true, state: null, ms: Date.now() - started };
  } catch (error) {
    return { ok: false, state: sqlState(error), ms: Date.now() - started };
  }
}

const report = {
  lone: await probe(() =>
    runInOrganization(
      1n,
      null,
      () => prisma.$executeRaw`SELECT pg_advisory_xact_lock(${key})`,
    ),
  ),
  bare: await probe(
    () => prisma.$executeRaw`SELECT pg_advisory_xact_lock(${key})`,
  ),
  system: await probe(
    () => systemPrisma.$executeRaw`SELECT pg_advisory_xact_lock(${key})`,
  ),
};
console.log(JSON.stringify(report));
await prisma.$disconnect();
await systemPrisma.$disconnect();
process.exit(0);
