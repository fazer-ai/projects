import { afterEach, expect, test } from "bun:test";
import {
  IDEMPOTENCY_PURGE_KIND,
  purgeDedupeKey,
  registerCoreJobs,
} from "@/api/features/core/jobs/core-jobs";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  registerJobHandler,
  runPlanner,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { MAX_BIGINT_ID } from "@/shared/ids";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { signal, waitForLockWaiter } from "./helpers/concurrency";
import {
  at,
  cleanJobsBetweenTests,
  countingHandler,
  jobRow,
  plusMs,
  seedJob,
} from "./helpers/jobs";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";

interface JobDto {
  id: string;
  kind: string;
  dedupeKey: string;
  payload: unknown;
  runAt: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  claimedAt: string | null;
  claimSeq: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

const KIND = "test.api";
const NOW = at("2026-09-23T12:00:00.000Z");

const restores: Array<() => void> = [];

async function adminCookie() {
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  return { admin, cookie: await sessionCookieFor(admin) };
}

async function list(query: string, headers: Record<string, string>) {
  const res = await api(`/api/v1/admin/jobs${query}`, { headers });
  return {
    status: res.status,
    body: (await res.json()) as {
      data: JobDto[];
      total: number;
      limit: number;
      offset: number;
    },
  };
}

describeIntegration("jobs: admin API and CLI", () => {
  cleanJobsBetweenTests();
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  test("GET /api/v1/admin/jobs?kind=idempotency_purge shows the job the planner created, with the current hour's dedupeKey", async () => {
    const { cookie } = await adminCookie();
    registerCoreJobs();
    const now = new Date();
    await runPlanner({ now });
    const { status, body } = await list(
      `?kind=${IDEMPOTENCY_PURGE_KIND}`,
      withCookie(cookie),
    );
    expect(status).toBe(200);
    expect(body.total).toBe(1);
    expect(body.data[0]?.kind).toBe(IDEMPOTENCY_PURGE_KIND);
    expect(body.data[0]?.dedupeKey).toBe(purgeDedupeKey(now));
    expect(body.data[0]?.dedupeKey).toBe(
      `purge:${now.toISOString().slice(0, 13)}`,
    );
    expect(body.data[0]?.status).toBe("PENDING");
    expect(typeof body.data[0]?.id).toBe("string");
  });

  test("the list filters by status and kind, pages with total, and newest first", async () => {
    const { cookie } = await adminCookie();
    for (let i = 0; i < 3; i++) {
      await seedJob({ kind: KIND, dedupeKey: `p${i}`, runAt: NOW });
    }
    await seedJob({
      kind: KIND,
      dedupeKey: "dead",
      runAt: NOW,
      status: "DEAD",
      attempts: 5,
      lastError: "boom",
    });
    await seedJob({ kind: "other", dedupeKey: "o", runAt: NOW });

    const dead = await list("?status=DEAD", withCookie(cookie));
    expect(dead.body.data.map((j) => j.dedupeKey)).toEqual(["dead"]);
    expect(dead.body.data[0]).toMatchObject({
      status: "DEAD",
      attempts: 5,
      maxAttempts: 5,
      lastError: "boom",
      runAt: NOW.toISOString(),
    });

    const page = await list(
      `?kind=${KIND}&status=PENDING&limit=2&offset=1`,
      withCookie(cookie),
    );
    expect(page.body.total).toBe(3);
    expect(page.body.limit).toBe(2);
    expect(page.body.offset).toBe(1);
    expect(page.body.data.map((j) => j.dedupeKey)).toEqual(["p1", "p0"]);

    const all = await list("", withCookie(cookie));
    expect(all.body.total).toBe(5);
    expect(all.body.limit).toBe(50);

    for (const bad of [
      "?limit=201",
      "?limit=1.5",
      "?limit=0",
      "?offset=-1",
      "?status=RUNNING",
    ]) {
      const res = await api(`/api/v1/admin/jobs${bad}`, {
        headers: withCookie(cookie),
      });
      expect(`${bad}: ${res.status}`).toBe(`${bad}: 422`);
    }
  });

  test("POST /api/v1/admin/jobs/:id/retry returns a DEAD job to PENDING, it runs on the next round, and the retry is audited", async () => {
    const { admin, cookie } = await adminCookie();
    const counter = countingHandler();
    restores.push(registerJobHandler(KIND, counter.handler));
    const dead = await seedJob({
      kind: KIND,
      dedupeKey: "dead",
      runAt: plusMs(NOW, -3_600_000),
      status: "DEAD",
      attempts: 5,
      lastError: "boom",
    });

    const before = Date.now();
    const res = await json(
      `/api/v1/admin/jobs/${dead.id}/retry`,
      "POST",
      {},
      withCookie(cookie),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as JobDto;
    expect(body).toMatchObject({
      id: dead.id.toString(),
      status: "PENDING",
      attempts: 0,
      lastError: null,
    });
    expect(Date.parse(body.runAt)).toBeGreaterThanOrEqual(before - 1000);

    const summary = await runTickOnce({ now: plusMs(new Date(), 1000) });
    expect(summary.done).toBe(1);
    expect(counter.total()).toBe(1);
    expect((await jobRow(KIND, "dead"))?.status).toBe("DONE");

    const activities = await prisma.activity.findMany({
      where: { action: "job.retried" },
    });
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      entityType: "JOB",
      entityId: dead.id,
      actorId: admin.id,
      actorVia: "WEB",
      before: { status: "DEAD", attempts: 5, lastError: "boom" },
      meta: { kind: KIND, dedupeKey: "dead" },
    });
    expect(activities[0]?.after).toMatchObject({
      status: "PENDING",
      attempts: 0,
      lastError: null,
    });
    // NOTE: the feed accepts the new entity type as a filter (it is a closed list in the schema).
    const feed = await api("/api/v1/changes?entityType=JOB", {
      headers: withCookie(cookie),
    });
    expect(feed.status).toBe(200);
  });

  test("FAILED is retryable too; PENDING, CLAIMED and DONE are 409 and change nothing; an unknown id is 404", async () => {
    const { cookie } = await adminCookie();
    const failed = await seedJob({
      kind: KIND,
      dedupeKey: "failed",
      runAt: NOW,
      status: "FAILED",
      attempts: 1,
    });
    const retry = (id: string) =>
      json(`/api/v1/admin/jobs/${id}/retry`, "POST", {}, withCookie(cookie));
    expect((await retry(failed.id.toString())).status).toBe(200);
    expect((await jobRow(KIND, "failed"))?.status).toBe("PENDING");

    for (const status of ["PENDING", "CLAIMED", "DONE"] as const) {
      const row = await seedJob({
        kind: KIND,
        dedupeKey: `s-${status}`,
        runAt: NOW,
        status,
        attempts: 2,
        claimedAt: status === "CLAIMED" ? NOW : null,
      });
      const res = await retry(row.id.toString());
      expect(`${status}: ${res.status}`).toBe(`${status}: 409`);
      const after = await jobRow(KIND, `s-${status}`);
      expect(after?.status).toBe(status);
      expect(after?.attempts).toBe(2);
    }
    expect(
      await prisma.activity.count({ where: { action: "job.retried" } }),
    ).toBe(1);

    expect((await retry("999999")).status).toBe(404);
    expect((await retry((MAX_BIGINT_ID + 1n).toString())).status).toBe(404);
  });

  test("a retry waits for a concurrent writer of the row and answers from what that writer committed", async () => {
    const { cookie } = await adminCookie();
    const dead = await seedJob({
      kind: KIND,
      dedupeKey: "contended",
      runAt: NOW,
      status: "DEAD",
      attempts: 5,
    });
    // NOTE: the code that owns the kind revives the job (upsertJob) in a transaction that holds the
    // row while the operator's retry arrives. Read without the lock, the retry would see DEAD, wait
    // only at its UPDATE, then overwrite a PENDING row and audit a DEAD -> PENDING that never was.
    const locked = signal();
    const release = signal();
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM jobs WHERE id = ${dead.id} FOR UPDATE`;
      locked.resolve();
      await release.promise;
      await upsertJob(tx, {
        kind: KIND,
        dedupeKey: "contended",
        payload: {},
        runAt: NOW,
      });
    });
    await locked.promise;
    const retry = json(
      `/api/v1/admin/jobs/${dead.id}/retry`,
      "POST",
      {},
      withCookie(cookie),
    );
    retry.catch(() => undefined);
    await waitForLockWaiter();
    release.resolve();
    await holder;
    expect((await retry).status).toBe(409);
    expect(
      await prisma.activity.count({ where: { action: "job.retried" } }),
    ).toBe(0);
  });

  test("a retry with an Idempotency-Key replays the recorded answer instead of a 409", async () => {
    const { cookie } = await adminCookie();
    const dead = await seedJob({
      kind: KIND,
      dedupeKey: "dead",
      runAt: NOW,
      status: "DEAD",
      attempts: 5,
    });
    const send = () =>
      json(
        `/api/v1/admin/jobs/${dead.id}/retry`,
        "POST",
        {},
        withCookie(cookie, { "Idempotency-Key": "retry-1" }),
      );
    const first = await send();
    const second = await send();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(await first.json());
    expect(
      await prisma.activity.count({ where: { action: "job.retried" } }),
    ).toBe(1);
  });

  test("a non-admin gets 403 on both routes, anonymous gets 401, and an admin's key without the admin scope gets 403", async () => {
    const { cookie: adminSession } = await adminCookie();
    const user = await createHuman({
      email: "user@example.com",
      handle: "user",
    });
    const userCookie = await sessionCookieFor(user);
    const dead = await seedJob({
      kind: KIND,
      dedupeKey: "dead",
      runAt: NOW,
      status: "DEAD",
      attempts: 5,
    });
    const retryPath = `/api/v1/admin/jobs/${dead.id}/retry`;

    expect((await list("", withCookie(userCookie))).status).toBe(403);
    expect(
      (await json(retryPath, "POST", {}, withCookie(userCookie))).status,
    ).toBe(403);
    expect((await api("/api/v1/admin/jobs")).status).toBe(401);
    expect((await json(retryPath, "POST", {})).status).toBe(401);

    const key = await createKeyByCookie(adminSession, {
      name: "rw",
      scopes: ["read", "write"],
    });
    expect((await list("", withBearer(key.token))).status).toBe(403);
    expect(
      (await json(retryPath, "POST", {}, withBearer(key.token))).status,
    ).toBe(403);
    expect((await jobRow(KIND, "dead"))?.status).toBe("DEAD");

    // NOTE: not even a key holding `admin` (which always expires, at most 7 days out,
    // fazer-ai/projects#80): the queue holds every organization's jobs, so it is the instance
    // operator's, a browser session of an ADMIN (fazer-ai/projects#646).
    const adminKey = await createKeyByCookie(adminSession, {
      name: "admin",
      scopes: ["admin"],
      expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    });
    expect((await list("", withBearer(adminKey.token))).status).toBe(403);
    expect((await list("", withCookie(adminSession))).status).toBe(200);
  });

  test("`bun scripts/jobs.ts tick` runs the due jobs it has handlers for, names the ones it left, and list and retry work from the CLI", async () => {
    const past = plusMs(new Date(), -60_000);
    await seedJob({
      kind: IDEMPOTENCY_PURGE_KIND,
      dedupeKey: "purge:cli",
      runAt: past,
    });
    await seedJob({ kind: "test.cli-unhandled", dedupeKey: "u", runAt: past });
    await seedJob({ kind: "test.cli-unhandled", dedupeKey: "v", runAt: past });
    // NOTE: only PENDING rows are waiting for someone; a finished one of the same kind is not.
    await seedJob({
      kind: "test.cli-unhandled",
      dedupeKey: "finished",
      runAt: past,
      status: "DONE",
    });
    await seedJob({
      kind: IDEMPOTENCY_PURGE_KIND,
      dedupeKey: "purge:future",
      runAt: plusMs(new Date(), 3_600_000),
    });
    // NOTE: what a deploy before fazer-ai/projects#93 left behind: a job killed by a replica that
    // did not know its kind. The rollout note's remedy is `bun jobs retry` on these rows.
    const killed = await seedJob({
      kind: IDEMPOTENCY_PURGE_KIND,
      dedupeKey: "purge:killed",
      runAt: past,
      status: "DEAD",
      attempts: 1,
      lastError: "no handler",
    });

    const tick = cli(["tick"]);
    expect(`${tick.exitCode}: ${tick.stderr}`).toBe("0: ");
    expect(tick.stdout).toMatch(/\bran 1 job\(s\) \(done 1,.*dead 0,/);
    expect(tick.stdout).toContain(
      "left 2 due job(s) of kinds this process has no handler for: test.cli-unhandled (2)",
    );
    expect((await jobRow(IDEMPOTENCY_PURGE_KIND, "purge:cli"))?.status).toBe(
      "DONE",
    );
    const unhandled = await jobRow("test.cli-unhandled", "u");
    expect(unhandled?.status).toBe("PENDING");
    expect(unhandled?.attempts).toBe(0);
    expect((await jobRow(IDEMPOTENCY_PURGE_KIND, "purge:future"))?.status).toBe(
      "PENDING",
    );

    const again = cli(["tick"]);
    expect(again.stdout).toMatch(/\bran 0 job\(s\)/);
    expect(again.stdout).toContain("test.cli-unhandled (2)");

    const listed = cli(["list", "--status", "DEAD"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain("purge:killed");
    expect(listed.stdout).toContain("no handler");
    expect(listed.stdout).not.toContain("test.cli-unhandled");

    const retried = cli(["retry", String(killed.id)]);
    expect(`${retried.exitCode}: ${retried.stderr}`).toBe("0: ");
    expect((await jobRow(IDEMPOTENCY_PURGE_KIND, "purge:killed"))?.status).toBe(
      "PENDING",
    );
    const audit = await prisma.activity.findFirst({
      where: { action: "job.retried" },
    });
    expect(audit?.actorId).toBeNull();
    expect(audit?.actorVia).toBe("SYSTEM");
    const drained = cli(["tick"]);
    expect(drained.stdout).toMatch(/\bran 1 job\(s\) \(done 1,/);
    expect((await jobRow(IDEMPOTENCY_PURGE_KIND, "purge:killed"))?.status).toBe(
      "DONE",
    );

    const refused = cli(["retry", String(unhandled?.id)]);
    expect(refused.exitCode).toBe(1);
    const usage = cli([]);
    expect(usage.exitCode).toBe(1);
    expect(usage.stderr).toContain("Usage:");
  });
});

function cli(args: string[]) {
  const result = Bun.spawnSync(["bun", "scripts/jobs.ts", ...args], {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...process.env,
      DATABASE_URL: process.env.TEST_DATABASE_URL as string,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}
