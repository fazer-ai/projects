import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#779. A statement outside an interactive transaction (a lone operation, a
// bare statement with no organization, the system client) used to wait for a lock for as long as
// another session held it: a lone write whose foreign key waits on an organization's row held
// `FOR UPDATE` hung past the server's idle timeout. Every connection now starts with
// DATABASE_LOCK_TIMEOUT_MS as its `lock_timeout`, so each of them fails with 55P03 (a 503) instead.
// Run in a process of its own with a 1 s bound, against an advisory lock held here for 6 s.
const LOCK_KEY = 779_001n;

type Probe = { ok: boolean; state: string | null; ms: number };

async function probesBehindAHeldLock(env: Record<string, string>) {
  let locked: () => void = () => {};
  const taken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
      locked();
      await tx.$executeRaw`SELECT pg_sleep(6)`;
    },
    { timeout: 60_000 },
  );
  await taken;
  const child = Bun.spawn(
    ["bun", "integration-tests/helpers/lock-timeout-one-connection.ts"],
    {
      cwd: `${import.meta.dir}/..`,
      env: {
        ...process.env,
        JOBS_ENABLED: "false",
        LOCK_KEY: String(LOCK_KEY),
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await holder;
  expect(`${code}: ${err.slice(-400)}`).toStartWith("0:");
  return JSON.parse(out.trim().split("\n").at(-1) as string) as Record<
    "lone" | "bare" | "system",
    Probe
  >;
}

describeIntegration("a lock wait outside an interactive transaction", () => {
  test("a lone operation, a bare statement and the system client each give up at DATABASE_LOCK_TIMEOUT_MS with 55P03", async () => {
    const probes = await probesBehindAHeldLock({
      DATABASE_LOCK_TIMEOUT_MS: "1000",
    });
    for (const name of ["lone", "bare", "system"] as const) {
      expect({ name, ...probes[name], ms: probes[name].ms < 3_000 }).toEqual({
        name,
        ok: false,
        state: "55P03",
        ms: true,
      });
    }
  }, 60_000);
});
