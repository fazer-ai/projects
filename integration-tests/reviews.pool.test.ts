import { beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  inReview,
  reviewActivities,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";

// NOTE: fazer-ai/projects#260, Codex r3 on #262. The sweep of review requests and the clean-up after
// a deactivation each run in a transaction of their own, and neither may be opened from inside
// another one: on a pool of one connection the inner transaction waits for the connection the outer
// one holds, the planner fails and the jobs the planners before it scheduled are rolled back. Run
// for real, in a process of its own with DATABASE_POOL_MAX=1.
function onOneConnection() {
  const result = Bun.spawnSync(
    ["bun", "integration-tests/helpers/planner-one-connection.ts"],
    {
      cwd: `${import.meta.dir}/..`,
      env: {
        ...process.env,
        DATABASE_URL: process.env.TEST_DATABASE_URL as string,
        DATABASE_POOL_MAX: "1",
        JOBS_ENABLED: "false",
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

describeIntegration("review requests on a pool of one connection", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("the planner goes through with the sweep registered, keeps the jobs the other planners scheduled, and the sweep and the dispatcher still end requests", async () => {
    const ctx = await scene();
    const swept = await taskOfLucas(ctx);
    await inReview(ctx, swept);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    const run = onOneConnection();
    expect(`${run.exitCode}: ${run.stderr.slice(-400)}`).toStartWith("0:");
    const report = JSON.parse(run.stdout.trim().split("\n").at(-1) as string);
    expect(report.planned.ran).toBe(true);
    expect(report.planned.planned).toBeGreaterThan(0);
    expect(report.jobs).toBeGreaterThan(0);
    expect(await reviewOf(ctx.asLucas, swept.id)).toBeNull();
    expect((await reviewActivities(swept.id)).at(-1)?.meta).toMatchObject({
      reason: "access_lost",
    });
  }, 90_000);
});
