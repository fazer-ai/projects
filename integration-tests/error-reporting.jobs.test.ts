import { afterEach, expect, test } from "bun:test";
import { unlink } from "node:fs/promises";
import { runLanes, runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  claimBatch,
  type JobHandler,
  type JobResult,
  reapStaleJobs,
  registerJobHandler,
  registerPlanner,
  runJob,
  runPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { registerImportJobs } from "@/api/features/portability/imports.service";
import { ServiceUnavailableError } from "@/api/lib/errors";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { withNativeResponse } from "@/tests/utils/native-response";
import {
  at,
  cleanJobsBetweenTests,
  jobRow,
  plusMs,
  seedJob,
} from "./helpers/jobs";
import { createHuman } from "./helpers/principals";

// NOTE: docs/error-reporting.md. A job the queue gives up on is one event, and only then.
const KIND = "test.reporting";
const NOW = at("2026-12-31T12:00:00.000Z");

const restores: Array<() => void> = [];
const handle = (handler: JobHandler) =>
  restores.push(registerJobHandler(KIND, handler));

const seed = (attempts: number, maxAttempts = 5) =>
  seedJob({
    kind: KIND,
    dedupeKey: "one",
    runAt: plusMs(NOW, -1000),
    attempts,
    maxAttempts,
  });

describeIntegration("error reporting: jobs", () => {
  cleanJobsBetweenTests();
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  test("an attempt that will be repeated is no event, and the last one is exactly one", async () => {
    handle(async () => {
      throw new Error("sync failed: private-row");
    });
    const job = await seed(3);
    expect(await eventsOf(() => runTickOnce({ now: NOW }))).toEqual([]);
    expect((await jobRow(KIND, "one"))?.status).toBe("PENDING");

    const events = await eventsOf(() =>
      runTickOnce({ now: plusMs(NOW, 3_600_000) }),
    );
    expect((await jobRow(KIND, "one"))?.status).toBe("DEAD");
    expect(events).toHaveLength(1);
    expect(events[0]?.tags).toEqual({ job: KIND, jobId: job.id.toString() });
    expect(events[0]?.exception?.values?.[0]?.value).toBe(
      "sync failed: (withheld)",
    );
  });

  test("a job that failed with a text, or whose database was away on every attempt, is one event too", async () => {
    const results: Array<() => Promise<JobResult>> = [
      async () => ({ result: "fail", error: "private text" }),
      async () => {
        throw Object.assign(new Error("away"), {
          name: "PrismaClientKnownRequestError",
          code: "P1001",
        });
      },
      // NOTE: what a request answers with a 503, and nobody waits for a job's answer.
      async () => {
        throw new ServiceUnavailableError();
      },
    ];
    const values: unknown[] = [];
    for (const result of results) {
      handle(result);
      await prisma.job.deleteMany({ where: { kind: KIND } });
      await seed(4);
      const events = await eventsOf(() => runTickOnce({ now: NOW }));
      expect(events).toHaveLength(1);
      values.push(events[0]?.exception?.values?.[0]?.value);
      if (result === results[0])
        // NOTE: the calls would be the ones of the reporting, and group every kind as one failure.
        expect(events[0]?.exception?.values?.[0]?.stacktrace).toBeUndefined();
    }
    expect(values).toEqual([
      `job ${KIND} failed`,
      "Prisma error P1001 (message withheld)",
      "Service temporarily unavailable",
    ]);
  });

  test("a job with no handler, and one whose process died on its last attempt, are one event each", async () => {
    await seed(0);
    const [claimed] = await claimBatch(1, { now: NOW, kinds: [KIND] });
    if (!claimed) throw new Error("nothing claimed");
    const orphan = await eventsOf(() => runJob(claimed, { now: NOW }));
    expect(orphan).toHaveLength(1);
    expect(orphan[0]?.tags?.job).toBe(KIND);

    const stale = { status: "CLAIMED", claimedAt: at("2026-12-31T01:00:00Z") };
    for (const [dedupeKey, attempts] of [
      ["again", 1],
      ["over", 5],
    ] as const)
      await seedJob({
        kind: KIND,
        dedupeKey,
        runAt: NOW,
        attempts,
        ...(stale as { status: "CLAIMED"; claimedAt: Date }),
      });
    const reaped = await eventsOf(() => reapStaleJobs({ now: NOW }));
    const over = await jobRow(KIND, "over");
    expect(over?.status).toBe("DEAD");
    expect((await jobRow(KIND, "again"))?.status).toBe("PENDING");
    expect(reaped.map((e) => e.tags)).toEqual([
      { job: KIND, jobId: String(over?.id) },
    ]);
  });

  test("a run that lost its job to a later claim reports nothing", async () => {
    await seed(4);
    handle(async (job) => {
      await prisma.job.update({
        where: { id: job.id },
        data: { claimSeq: { increment: 1 } },
      });
      throw new Error("too late");
    });
    expect(await eventsOf(() => runTickOnce({ now: NOW }))).toEqual([]);
  });

  test("the queue's own failures are one event each, and a database briefly away is none", async () => {
    const events = await eventsOf(async () => {
      restores.push(
        registerPlanner(async ({ afterCommit }) => {
          afterCommit(async () => {
            throw new Error("follow-up failed");
          });
          return 0;
        }),
      );
      await runPlanner({ now: NOW });
      for (const error of [
        new Error("claim failed"),
        new ServiceUnavailableError(),
        Object.assign(new Error("away"), {
          name: "PrismaClientKnownRequestError",
          code: "P1001",
        }),
      ])
        await runLanes(
          1,
          async () => {
            throw error;
          },
          async () => {},
        );
    });
    expect(events.map((e) => e.tags?.path)).toEqual([
      "jobs planner follow-up",
      "jobs claim",
    ]);
  });

  test("an import that breaks on the server is one event, and a refused archive is none", async () => {
    registerImportJobs();
    const person = await createHuman({
      email: "importer@example.com",
      handle: "importer",
      role: "ADMIN",
    });
    const path = `${process.env.TMPDIR ?? "/tmp"}/error-reporting-${process.pid}.zip`;
    await Bun.write(path, "not an archive");
    const parse = async (archivePath: string) => {
      const run = await prisma.import.create({
        data: {
          orgId: 1n,
          source: "projects",
          status: "PARSING",
          requestedById: person.id,
          archivePath,
        },
      });
      await prisma.job.create({
        data: {
          kind: "import_parse",
          dedupeKey: `import:${run.id}`,
          orgId: 1n,
          payload: { importId: run.id.toString() },
          runAt: plusMs(NOW, -1000),
        },
      });
      const events = await eventsOf(() => runTickOnce({ now: NOW }));
      const after = await prisma.import.findUnique({ where: { id: run.id } });
      expect(after?.status).toBe("FAILED");
      return events;
    };
    expect(await parse(path)).toEqual([]);
    await unlink(path);
    // NOTE: a folder where the file should be: the read breaks, and nothing about the archive is wrong.
    const events = await parse(import.meta.dir);
    expect(events).toHaveLength(1);
    expect(events[0]?.tags).toEqual({ path: "import_parse" });
    expect(JSON.stringify(events)).not.toContain(import.meta.dir);
  });

  test("`bun jobs tick`, a process of its own, delivers before it exits", async () => {
    const bodies: string[] = [];
    let answered = false;
    const collector = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        bodies.push(await req.text());
        // NOTE: longer than the rest of the command takes to end, so only a wait gets to the answer.
        await Bun.sleep(1000);
        answered = true;
        return new BunResponse("{}");
      },
    });
    await seedJob({
      kind: "import_parse",
      dedupeKey: "broken",
      runAt: new Date(Date.now() - 1000),
      attempts: 4,
      maxAttempts: 5,
    });
    const tick = Bun.spawn(["bun", "scripts/jobs.ts", "tick"], {
      cwd: `${import.meta.dir}/..`,
      env: {
        ...process.env,
        DATABASE_URL: process.env.TEST_DATABASE_URL as string,
        SENTRY_DSN: `http://pubkey@127.0.0.1:${collector.port}/1`,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const { out, exitCode } = await withNativeResponse(async () => ({
      out: await new Response(tick.stdout).text(),
      exitCode: await tick.exited,
    }));
    expect(exitCode).toBe(0);
    expect(answered).toBe(true);
    await collector.stop(true);
    expect(out).toContain("dead 1");
    const sent = bodies.filter((body) => body.includes('"type":"event"'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("job import_parse failed");
  });
});
