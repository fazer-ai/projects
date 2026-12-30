import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, MailDeliveryError, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { lockOrganization } from "@/shared/organizations";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { waitForLockWaiters } from "./helpers/collaboration";
import { dropOtherOrganizations } from "./helpers/organizations";
import { json, sessionCookieFor, withCookie } from "./helpers/principals";
import {
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1654 (docs/deletion.md, section 8). The warning whose send was lost, and the
// two writes that put a person in an organization while their account is erased.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const { executeAccountDeletion } = await import(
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

describeIntegration("around the erasure of an account", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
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
    const { erased, created } = await prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, orgId);
        const erased = executeAccountDeletion(id, new Date());
        erased.catch(() => undefined);
        await waitForLockWaiters(1);
        const created = json(
          "/api/v1/organizations",
          "POST",
          { name: "Nova", slug: "nova-org" },
          headers,
        );
        await waitForLockWaiters(2);
        return { erased, created };
      },
      { timeout: 30_000 },
    );
    expect((await erased).kind).toBe("executed");
    expect((await created).status).toBe(401);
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
      expect((await accepted).status).toBe(status);
      expect((await erased).kind).toBe("executed");
      const members = await prisma.organizationMember.findMany({
        where: { orgId: biaOrg },
      });
      expect(members.map((m) => m.userId)).toEqual([bia.id]);
    },
  );
});
