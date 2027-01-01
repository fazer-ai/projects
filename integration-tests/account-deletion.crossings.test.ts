import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import pg from "pg";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import {
  claimBatch,
  retryJob,
  runJob,
} from "@/api/features/core/jobs/jobs.service";
import { projectIconKey } from "@/api/features/core/principals/photos.service";
import { ACCOUNT_DELETION_KIND } from "@/api/features/deletion/account-deletion.service";
import { ensureInbox } from "@/api/features/tasks/projects/projects.service";
import { backgroundSettled } from "@/api/lib/background";
import { instanceTransaction } from "@/api/lib/cross-org";
import { clearMailOutbox, MailDeliveryError, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { lockOrganization } from "@/shared/organizations";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { waitForLockWaiters } from "./helpers/collaboration";
import { callTool } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  defaultAgentOf,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1654 and fazer-ai/projects#1675 (docs/deletion.md, section 8). The warning whose
// send was lost, the writes that cross the erasure (the two that put a person in an organization, an
// operator's suspension), and the execution that fails.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const { ACCOUNT_DELETION_OBJECTS_KIND, executeAccountDeletion } = await import(
  "@/api/features/deletion/account-deletion.jobs"
);

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const mode = config.organizationsMode;
const push = mailOutbox.push;
const tried: number[] = [];
let clock = 0;
let answer: "ok" | "retry" | "lost" = "ok";

type Person = Awaited<ReturnType<typeof createGoogleUser>>;

async function signUp(name: string, slug: string) {
  const user = await createGoogleUser({
    googleId: `google-${name}`,
    email: `${name}@example.com`,
    name,
  });
  const { orgId } = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: user.id },
  });
  await prisma.organization.update({ where: { id: orgId }, data: { slug } });
  return { user, orgId };
}

const headersFor = async (user: Person, slug: string) =>
  withCookie(await sessionCookieFor(user, "google"), {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });

async function schedule(headers: Record<string, string>) {
  const { deletion } = await okJson<{ deletion: { id: string } }>(
    await json("/api/v1/me/deletion", "POST", { confirm: "ana" }, headers),
    201,
  );
  await backgroundSettled();
  return BigInt(deletion.id);
}

async function dueNow(id: bigint) {
  await prisma.deletionRequest.update({
    where: { id },
    data: {
      requestedAt: new Date(Date.now() - 31 * DAY),
      dueAt: new Date(Date.now() - DAY),
    },
  });
}

async function run(at: number) {
  clock = at;
  for (let round = 0; round < 30; round++)
    if ((await runTickOnce({ now: new Date(at), batch: 1 })).claimed === 0)
      return;
  throw new Error("the queue did not settle");
}

const refuseExecution = async (code: string) => {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_1675_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'refused by the test' USING ERRCODE = '${code}'; END $$`);
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE TRIGGER test_1675_refuse BEFORE UPDATE OF executed_at ON deletion_requests
    FOR EACH ROW EXECUTE FUNCTION test_1675_refuse()`);
};
const acceptExecution = () =>
  prisma.$executeRawUnsafe(
    "DROP FUNCTION IF EXISTS test_1675_refuse() CASCADE",
  );

// NOTE: a request waits at most 4 s for a lock and then answers 503, which on a loaded machine comes before the
// erasure ends. The person tries again, and the answer then is the one that counts.
async function afterTheErasure(
  erased: Promise<unknown>,
  asked: Promise<Response>,
  again: () => Promise<Response>,
) {
  const answer = await asked;
  if (answer.status !== 503) return answer;
  await erased;
  return again();
}

describeIntegration("around the erasure of an account", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
    // NOTE: a run stopped halfway leaves its trigger in the database.
    await acceptExecution();
    config.organizationsMode = "multi";
    await backgroundSettled();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
    await prisma.job.deleteMany();
    clearMailOutbox();
    tried.length = 0;
    answer = "ok";
    mailOutbox.push = ((mail: (typeof mailOutbox)[number]) => {
      if (!/^account-deletion:\d+:warning/.test(mail.idempotencyKey ?? ""))
        return push.call(mailOutbox, mail);
      tried.push(clock);
      if (answer !== "ok")
        throw new MailDeliveryError("no", "memory", answer === "retry");
      return push.call(mailOutbox, mail);
    }) as typeof mailOutbox.push;
  });
  afterEach(async () => {
    mailOutbox.push = push;
    config.organizationsMode = mode;
    await backgroundSettled();
    await prisma.job.deleteMany();
    await prisma.$executeRaw`TRUNCATE TABLE "deletion_requests" RESTART IDENTITY`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test.each([
    ["retry", 15 * MINUTE],
    ["lost", DAY],
  ] as const)(
    "a warning whose send fails as %p goes again %p ms later, unstamped until one is sent",
    async (failure, wait) => {
      const { user: ana } = await signUp("ana", "time-a");
      const id = await schedule(await headersFor(ana, "time-a"));
      await run(Date.now());
      const request = () =>
        prisma.deletionRequest.findUniqueOrThrow({ where: { id } });
      const opens = (await request()).dueAt.getTime() - 7 * DAY;
      answer = failure;
      await run(opens);
      await run(opens + wait - 1);
      expect(tried).toEqual([opens]);
      await run(opens + wait);
      expect(tried).toEqual([opens, opens + wait]);
      expect((await request()).warnedAt).toBeNull();
      answer = "ok";
      await run(opens + 2 * wait);
      await run(opens + 2 * DAY + wait);
      expect(tried).toHaveLength(3);
      expect((await request()).warnedAt?.getTime()).toBe(opens + 2 * wait);
    },
  );

  test("a warning lost near the date goes again before it, closer each time", async () => {
    const { user: ana } = await signUp("ana", "time-a");
    const id = await schedule(await headersFor(ana, "time-a"));
    await run(Date.now());
    const request = () =>
      prisma.deletionRequest.findUniqueOrThrow({ where: { id } });
    const due = (await request()).dueAt.getTime();
    answer = "lost";
    for (let day = 7; day >= 1; day--) await run(due - day * DAY);
    await run(due - DAY / 2 - 1);
    expect(tried.at(-1)).toBe(due - DAY);
    await run(due - DAY / 2);
    await run(due - DAY / 4);
    await run(due - 20 * MINUTE);
    await run(due - 5 * MINUTE - 1);
    expect(tried).toHaveLength(10);
    answer = "ok";
    await run(due - 5 * MINUTE);
    expect(tried).toHaveLength(11);
    expect((await request()).warnedAt?.getTime()).toBe(due - 5 * MINUTE);
  });

  test("an organization asked for while the account is erased is refused and leaves nothing", async () => {
    const { user: ana, orgId } = await signUp("ana", "time-a");
    const headers = await headersFor(ana, "time-a");
    const id = await schedule(headers);
    await dueNow(id);
    const create = () =>
      json(
        "/api/v1/organizations",
        "POST",
        { name: "Nova", slug: "nova-org" },
        headers,
      );
    const { erased, created } = await prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, orgId);
        const erased = executeAccountDeletion(id, new Date());
        erased.catch(() => undefined);
        await waitForLockWaiters(1);
        const created = create();
        await waitForLockWaiters(2);
        return { erased, created };
      },
      { timeout: 30_000 },
    );
    expect((await erased).kind).toBe("executed");
    expect((await afterTheErasure(erased, created, create)).status).toBe(401);
    expect(
      await prisma.organization.count({ where: { slug: "nova-org" } }),
    ).toBe(0);
  });

  test.each([
    ["the erasure", 401],
    ["the accept", 200],
  ])(
    "an invite accepted beside the erasure, %s first, answers %p and leaves no member",
    async (first, status) => {
      const { user: bia, orgId: biaOrg } = await signUp("bia", "time-b");
      const { user: ana, orgId: own } = await signUp("ana", "time-a");
      const token = "t".repeat(43);
      await prisma.organizationInvite.create({
        data: {
          orgId: biaOrg,
          email: "ana@example.com",
          role: "member",
          tokenHash: createHash("sha256").update(token).digest("hex"),
          invitedById: bia.id,
          expiresAt: new Date(Date.now() + DAY),
        },
      });
      const headers = await headersFor(ana, "time-a");
      const id = await schedule(headers);
      await dueNow(id);
      const erase = () => executeAccountDeletion(id, new Date());
      const accept = () =>
        json(`/api/auth/invites/${token}/accept`, "POST", {}, headers);
      const { erased, accepted } = await prisma.$transaction(
        async (tx) => {
          await lockOrganization(tx, first === "the erasure" ? own : biaOrg);
          let erased: ReturnType<typeof erase>;
          let accepted: ReturnType<typeof accept>;
          if (first === "the erasure") {
            erased = erase();
            await waitForLockWaiters(1);
            accepted = accept();
          } else {
            accepted = accept();
            await waitForLockWaiters(1);
            erased = erase();
          }
          erased.catch(() => undefined);
          await waitForLockWaiters(2);
          return { erased, accepted };
        },
        { timeout: 30_000 },
      );
      const answer =
        first === "the erasure"
          ? await afterTheErasure(erased, accepted, accept)
          : await accepted;
      expect(answer.status).toBe(status);
      expect((await erased).kind).toBe("executed");
      const members = await prisma.organizationMember.findMany({
        where: { orgId: biaOrg },
      });
      expect(members.map((m) => m.userId)).toEqual([bia.id]);
    },
  );

  // NOTE: the row held, and the waiters counted, from connections of their own: both sides here run on the
  // system client, whose pool has no room for the test's queries too.
  async function holding<T>(
    orgId: bigint,
    work: (waiters: (count: number) => Promise<void>) => Promise<T>,
  ) {
    const [holder, watcher] = [0, 1].map(
      () =>
        new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL }),
    ) as [pg.Client, pg.Client];
    await Promise.all([holder.connect(), watcher.connect()]);
    const waiters = async (count: number) => {
      for (let i = 0; i < 1000; i++) {
        const { rows } = await watcher.query(`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (rows[0].n >= count) return;
        await Bun.sleep(10);
      }
      throw new Error(`fewer than ${count} backends blocked on a lock`);
    };
    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE",
        [orgId.toString()],
      );
      return await work(waiters);
    } finally {
      await Promise.all([holder.end(), watcher.end()]);
    }
  }

  async function twoOperators() {
    const { user: bia, orgId: target } = await signUp("bia", "time-b");
    const { user: ana, orgId: own } = await signUp("ana", "time-a");
    await prisma.user.updateMany({
      where: { id: { in: [ana.id, bia.id] } },
      data: { role: "ADMIN" },
    });
    const headers = await headersFor(ana, "time-a");
    const id = await schedule(headers);
    await dueNow(id);
    return { ana, own, target, headers, id };
  }

  test.each([
    ["suspending", "the erasure"],
    ["suspending", "the operator"],
    ["reactivating", "the erasure"],
    ["reactivating", "the operator"],
  ])(
    "%s beside the operator's erasure, %s first, never records their id",
    async (what, first) => {
      const { ana, own, target, headers, id } = await twoOperators();
      const suspending = what === "suspending";
      const before = suspending ? null : new Date("2026-12-01T00:00:00.000Z");
      await prisma.organization.update({
        where: { id: target },
        data: { suspendedAt: before },
      });
      const erase = () => executeAccountDeletion(id, new Date());
      const act = () =>
        json(
          `/api/admin/organizations/${target}/suspension`,
          suspending ? "POST" : "DELETE",
          suspending ? { reason: "abuso" } : undefined,
          headers,
        );
      const { erased, acted } = await holding(
        first === "the erasure" ? own : target,
        async (waiters) => {
          let erased: ReturnType<typeof erase>;
          let acted: ReturnType<typeof act>;
          if (first === "the erasure") {
            erased = erase();
            await waiters(1);
            acted = act();
          } else {
            acted = act();
            await waiters(1);
            erased = erase();
          }
          erased.catch(() => undefined);
          await waiters(2);
          return { erased, acted };
        },
      );
      const wins = first === "the operator";
      const answer = wins
        ? await acted
        : await afterTheErasure(erased, acted, act);
      expect(answer.status).toBe(wins ? 200 : 401);
      expect((await erased).kind).toBe("executed");
      const { suspendedAt } = await prisma.organization.findUniqueOrThrow({
        where: { id: target },
      });
      if (wins) expect(suspendedAt !== null).toBe(suspending);
      else expect(suspendedAt).toEqual(before);
      const records = await prisma.operatorAudit.findMany({
        where: { orgId: target },
      });
      expect(records).toHaveLength(wins ? 1 : 0);
      expect(records.map((r) => r.operatorId)).not.toContain(ana.id);
    },
  );

  test("the operator's MCP tool is refused beside their erasure and records nothing", async () => {
    const { ana, own, target, headers, id } = await twoOperators();
    const agent = await defaultAgentOf(ana.id);
    const { token } = await okJson<{ token: string }>(
      await json(
        `/api/v1/agents/${agent.id}/api-keys`,
        "POST",
        {
          name: "operador",
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + DAY).toISOString(),
          instanceOperator: true,
        },
        headers,
      ),
      201,
    );
    const suspend = () =>
      callTool(token, "operator_organization_suspend", {
        organizationId: target.toString(),
        reason: "abuso",
        confirm: true,
      });
    const { erased, acted } = await holding(own, async (waiters) => {
      const erased = executeAccountDeletion(id, new Date());
      erased.catch(() => undefined);
      await waiters(1);
      const acted = suspend();
      await waiters(2);
      return { erased, acted };
    });
    expect((await erased).kind).toBe("executed");
    const answer = await acted;
    expect(answer.isError).toBe(true);
    // NOTE: a loaded machine cuts the wait for the lock first, and the next try finds the key gone.
    if (answer.structuredContent?.code === "unavailable")
      await expect(suspend()).rejects.toThrow("401");
    else expect(answer.structuredContent).toMatchObject({ code: "forbidden" });
    expect(await prisma.operatorAudit.count({ where: { orgId: target } })).toBe(
      0,
    );
  });

  test("an execution the database always refuses ends DEAD with its error, and a retry erases the account", async () => {
    const { user: ana } = await signUp("ana", "time-a");
    const id = await schedule(await headersFor(ana, "time-a"));
    await dueNow(id);
    const job = () =>
      prisma.job.findFirstOrThrow({ where: { kind: ACCOUNT_DELETION_KIND } });
    // NOTE: this job only: the others of the app are due at these dates too.
    const execute = async (at: number) => {
      const now = new Date(at);
      for (const claimed of await claimBatch(1, {
        now,
        kinds: [ACCOUNT_DELETION_KIND],
      }))
        await runJob(claimed, { now });
    };
    const start = Date.now() + 40 * DAY;
    try {
      await refuseExecution("40P01");
      for (let i = 0; i < 2; i++) await execute(start + i * 60 * MINUTE);
      expect(await job()).toMatchObject({ status: "PENDING", attempts: 0 });

      await refuseExecution("42501");
      for (let i = 0; i < 5; i++) await execute(start + DAY + i * 60 * MINUTE);
      const dead = await job();
      expect(dead).toMatchObject({ status: "DEAD", attempts: 5 });
      expect(dead.lastError).toContain("refused by the test");
      expect(await prisma.user.count({ where: { id: ana.id } })).toBe(1);

      await acceptExecution();
      await retryJob(
        dead.id,
        { id: null, via: "WEB", orgId: 1n },
        { now: new Date(start + 2 * DAY) },
      );
      await execute(start + 2 * DAY);
      expect((await job()).status).toBe("DONE");
      expect(await prisma.user.count({ where: { id: ana.id } })).toBe(0);
    } finally {
      await acceptExecution();
    }
  }, 90_000);

  test("an execution longer than a claim keeps its job", async () => {
    const { user: ana, orgId } = await signUp("ana", "time-a");
    const id = await schedule(await headersFor(ana, "time-a"));
    await dueNow(id);
    const ttl = config.jobs.claimTtlMs;
    config.jobs.claimTtlMs = 900;
    try {
      const [claimed] = await claimBatch(1, {
        now: new Date(Date.now() + 40 * DAY),
        kinds: [ACCOUNT_DELETION_KIND],
      });
      if (!claimed) throw new Error("not claimed");
      await prisma.job.update({
        where: { id: claimed.id },
        data: { claimedAt: new Date() },
      });
      const { running, claims } = await holding(orgId, async (waiters) => {
        const running = runJob(claimed);
        await waiters(1);
        const claims = new Set<number | undefined>();
        for (let i = 0; i < 100 && claims.size < 3; i++) {
          const job = await prisma.job.findUniqueOrThrow({
            where: { id: claimed.id },
          });
          expect(job.status).toBe("CLAIMED");
          claims.add(job.claimedAt?.getTime());
          await Bun.sleep(20);
        }
        return { running, claims };
      });
      expect(claims.size).toBe(3);
      expect(await running).toBe("done");
      expect(await prisma.user.count({ where: { id: ana.id } })).toBe(0);
    } finally {
      config.jobs.claimTtlMs = ttl;
    }
  });

  test("the icon's files of the Pessoal go on the request with its rows", async () => {
    const { user: ana, orgId } = await signUp("ana", "time-a");
    const personal = await instanceTransaction((tx) =>
      ensureInbox(ana.id, orgId, tx),
    );
    if (!personal) throw new Error("no Pessoal");
    const icon = await prisma.profilePhoto.create({
      data: {
        id: crypto.randomUUID(),
        orgId,
        projectId: personal.id,
        storage: "BUCKET",
        publishedAt: new Date(),
      },
    });
    const id = await schedule(await headersFor(ana, "time-a"));
    await dueNow(id);
    expect((await executeAccountDeletion(id, new Date())).kind).toBe(
      "executed",
    );
    const { objectKeys, objectsDeletedAt } =
      await prisma.deletionRequest.findUniqueOrThrow({ where: { id } });
    expect(objectKeys.toSorted()).toEqual(
      [
        projectIconKey(icon.id, "small"),
        projectIconKey(icon.id, "large"),
      ].sort(),
    );
    expect(objectsDeletedAt).toBeNull();
    expect(
      await prisma.job.count({
        where: { kind: ACCOUNT_DELETION_OBJECTS_KIND },
      }),
    ).toBe(1);
  });
});
