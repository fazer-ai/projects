import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import app from "@/api/lib/prisma";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  agentWithKey,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#769. A create takes its organization's number counter (docs/organizations.md,
// section 4.1). With that row held by another session for longer than the create's transaction
// `timeout` (5 s), the create used to wait on the lock until the other session let go and then fail
// on its expired transaction, a 500, however long the hold. The interactive transaction now bounds
// its lock waits below its own timeout, and the refusal (SQLSTATE 55P03) is the 503 of a database
// that is briefly unavailable: within the budget, with nothing written and nothing numbered.
const B = 2n;

async function memberOfB() {
  await openOrganization(B, "org-b");
  const beto = await createHuman({ email: "beto@example.com", handle: "beto" });
  await prisma.organizationMember.deleteMany({ where: { userId: beto.id } });
  await prisma.organizationMember.create({
    data: { orgId: B, userId: beto.id, role: "owner" },
  });
  // NOTE: fazer-ai/projects#649. A session of someone outside organization 1 names its organization.
  const robot = await agentWithKey(
    withCookie(await sessionCookieFor(beto), {
      "X-Organization": "org-b",
      "X-Organization-Id": "org-b:",
    }),
    "beto-robo",
  );
  await prisma.apiKey.updateMany({
    where: { userId: BigInt(robot.id) },
    data: { orgId: B },
  });
  return robot;
}

// NOTE: another session holds B's counter row for `ms`, as a long transaction or a manual
// `SELECT ... FOR UPDATE` would; resolves once it has the lock, and `released` once it lets go.
async function holdCounter(ms: number) {
  let locked: () => void = () => {};
  const taken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const released = prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM organizations WHERE id = ${B} FOR UPDATE`;
      locked();
      await tx.$executeRaw`SELECT pg_sleep(${ms / 1000})`;
    },
    { timeout: ms + 30_000 },
  );
  await taken;
  return { released };
}

const counter = async () =>
  (
    await prisma.organization.findUniqueOrThrow({
      where: { id: B },
      select: { nextTaskNumber: true },
    })
  ).nextTaskNumber;

const tokenOf = (robot: { headers: unknown }) =>
  (robot.headers as unknown as { Authorization: string }).Authorization.slice(
    "Bearer ".length,
  );

const rowsTitled = (title: string) => prisma.task.count({ where: { title } });

describeIntegration(
  "a create blocked on its organization's held counter",
  () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(async () => {
      await resetTaskFixtures();
      await dropOtherOrganizations();
    });
    afterEach(async () => {
      await resetTaskFixtures();
      await dropOtherOrganizations();
    });

    test("a REST create answers 503 within its transaction's budget, before the hold ends, with nothing numbered", async () => {
      const robot = await memberOfB();
      const before = await counter();
      const hold = await holdCounter(9_000);
      const started = Date.now();
      const res = await json(
        "/api/v1/tasks",
        "POST",
        { title: "presa" },
        robot.headers,
      );
      const elapsed = Date.now() - started;
      const body = await res.text();
      await hold.released;
      expect(res.status).toBe(503);
      expect(elapsed).toBeLessThan(6_000);
      expect(body).not.toContain("55P03");
      expect(body).not.toContain("lock");
      expect(await rowsTitled("presa")).toBe(0);
      expect(await counter()).toBe(before);
    }, 60_000);

    test("an MCP task_create answers unavailable within the budget, and nothing is written", async () => {
      const robot = await memberOfB();
      const hold = await holdCounter(9_000);
      const started = Date.now();
      const result = await callTool(tokenOf(robot), "task_create", {
        title: "presa-mcp",
      });
      const elapsed = Date.now() - started;
      await hold.released;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(
        expect.objectContaining({ code: "unavailable" }),
      );
      expect(elapsed).toBeLessThan(6_000);
      expect(await rowsTitled("presa-mcp")).toBe(0);
    }, 60_000);

    test("a REST create with an Idempotency-Key answers 503 within the budget too, and the same key creates it once the hold ends", async () => {
      const robot = await memberOfB();
      const create = () =>
        json(
          "/api/v1/tasks",
          "POST",
          { title: "com-chave" },
          {
            ...(robot.headers as unknown as Record<string, string>),
            "Idempotency-Key": "chave-769",
          },
        );
      const hold = await holdCounter(9_000);
      const started = Date.now();
      const refused = await create();
      const elapsed = Date.now() - started;
      await hold.released;
      expect(refused.status).toBe(503);
      expect(elapsed).toBeLessThan(6_000);
      expect(await rowsTitled("com-chave")).toBe(0);
      const first = await create();
      expect(first.status).toBe(201);
      const again = await create();
      expect(again.status).toBe(201);
      expect(((await again.json()) as { id: string }).id).toBe(
        ((await first.json()) as { id: string }).id,
      );
      expect(await rowsTitled("com-chave")).toBe(1);
    }, 60_000);

    test("a hold well inside the budget is waited out, and the create is numbered next", async () => {
      const robot = await memberOfB();
      const before = await counter();
      const hold = await holdCounter(300);
      const res = await json(
        "/api/v1/tasks",
        "POST",
        { title: "esperou" },
        robot.headers,
      );
      await hold.released;
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      expect(BigInt(id)).toBe(before);
      expect(await counter()).toBe(before + 1n);
    }, 60_000);

    test("a transaction outside any organization bounds its lock waits by its own timeout too", async () => {
      const key = 769_001;
      let locked: () => void = () => {};
      const taken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;
          locked();
          await tx.$executeRaw`SELECT pg_sleep(4)`;
        },
        { timeout: 30_000 },
      );
      await taken;
      const started = Date.now();
      const error = await app
        .$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;
          },
          { timeout: 1_000 },
        )
        .then(
          () => null,
          (failure: unknown) => failure,
        );
      const elapsed = Date.now() - started;
      await holder;
      expect(JSON.stringify(error)).toContain("55P03");
      expect(elapsed).toBeLessThan(1_000);
    }, 60_000);
  },
);
