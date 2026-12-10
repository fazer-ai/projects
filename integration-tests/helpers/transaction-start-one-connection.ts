// NOTE: fazer-ai/projects#742. Run as its own process with DATABASE_POOL_MAX=2, which leaves the app's
// client one connection (`splitPoolBudget`): a transaction holds it for `HOLD_SECONDS`, and a second
// interactive transaction asks for it with Prisma's default start timeout. Prints, as JSON, whether
// the second one ran, the error code when it did not, and how many times its callback was entered.
// With `INNER_SLEEP_SECONDS`, the second one sleeps that long inside a `timeout` of `INNER_TIMEOUT_MS`,
// so its own timeout, not the start, is what ends it.
import prisma from "@/api/lib/prisma";

const holdSeconds = Number(process.env.HOLD_SECONDS);
const innerSleep = Number(process.env.INNER_SLEEP_SECONDS ?? 0);
const innerTimeout = Number(process.env.INNER_TIMEOUT_MS ?? 5000);
const holder = prisma.$transaction(
  async (tx) => {
    await tx.$executeRaw`SELECT pg_sleep(${holdSeconds})`;
  },
  { timeout: 120_000 },
);
await Bun.sleep(300);
let entered = 0;
const started = Date.now();
let report: Record<string, unknown>;
try {
  await prisma.$transaction(
    async (tx) => {
      entered += 1;
      if (innerSleep > 0) await tx.$executeRaw`SELECT pg_sleep(${innerSleep})`;
      await tx.$queryRaw`SELECT 1`;
    },
    { timeout: innerTimeout },
  );
  report = { ok: true, entered, ms: Date.now() - started };
} catch (error) {
  report = {
    ok: false,
    code: (error as { code?: string }).code ?? null,
    entered,
    ms: Date.now() - started,
  };
}
await holder;
console.log(JSON.stringify(report));
await prisma.$disconnect();
process.exit(0);
