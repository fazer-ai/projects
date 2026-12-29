import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { holdStorageRoom } from "@/api/features/attachments/attachments.quota";
import {
  registerStorageNoticeJobs,
  STORAGE_NOTICE_KIND,
  STORAGE_REFUSED_KIND,
} from "@/api/features/attachments/storage-notices";
import { claimBatch, runJob } from "@/api/features/core/jobs/jobs.service";
import {
  EMAIL_WAIT_MS,
  NOTIFICATION_EMAIL_KIND,
} from "@/api/features/notifications/email/notification-email.service";
import { registerNotificationJobs } from "@/api/features/notifications/notifications.jobs";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import { runInOrganization } from "@/api/lib/org-context";
import tenantPrisma from "@/api/lib/prisma";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { toolData } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#843 (docs/attachments.md, "The notice before it is full"). The files enter
// through the step every way in takes (`holdStorageRoom`), and the trigger's part, the counter, is
// written by hand, so no bucket is needed. The limit is 1000 bytes: 10 bytes are one point.

const ORG = 1n;
const savedLimit = config.limits.orgStorageBytes;
const savedMail = { ...config.mail };
const savedPush = config.push;

const setUsed = (bytes: number) =>
  prisma.$executeRaw`UPDATE organizations SET storage_bytes = ${bytes} WHERE id = ${ORG}`;
const reset = () =>
  prisma.$executeRaw`UPDATE organizations SET storage_bytes = 0, storage_noticed_percent = 0`;

const enter = (bytes: number) =>
  runInOrganization(ORG, null, () =>
    tenantPrisma.$transaction(async (tx) => {
      await holdStorageRoom(tx, ORG, bytes);
      await tx.$executeRaw`UPDATE organizations SET storage_bytes = storage_bytes + ${bytes} WHERE id = ${ORG}`;
    }),
  );

async function run(kinds: string[], now = new Date(Date.now() + 1000)) {
  for (const job of await claimBatch(50, { now, kinds }))
    expect(await runJob(job, { now })).toBe("done");
}

// NOTE: what each person was told, by threshold, in the order it was told.
async function told(userId: bigint): Promise<number[]> {
  await backgroundSettled();
  await run([STORAGE_REFUSED_KIND]);
  await run([STORAGE_NOTICE_KIND]);
  const rows = await prisma.notification.findMany({
    where: { userId, kind: "storage_threshold", channel: "WEB" },
    orderBy: { id: "asc" },
  });
  return rows.map(
    (row) =>
      (row.payload as { storage: { threshold: number } }).storage.threshold,
  );
}

async function person(handle: string, orgRole: "owner" | "admin" | "member") {
  const user = await createHuman({
    email: `${handle}@example.com`,
    handle,
    orgRole,
  });
  return {
    id: user.id,
    user,
    headers: withCookie(await sessionCookieFor(user)),
  };
}

const PREFERENCES = "/api/v1/me/notification-preferences";
interface Preferences {
  channels: Record<string, { web: boolean; push: boolean; email?: boolean }>;
}
const preferencesOf = async (headers: Record<string, string>) =>
  (await okJson<Preferences>(await api(PREFERENCES, { headers }))).channels
    .storage_threshold;

describeIntegration("the storage notice", () => {
  cleanJobsBetweenTests();
  beforeEach(async () => {
    registerNotificationJobs();
    registerStorageNoticeJobs();
    clearMailOutbox();
    await reset();
    config.limits.orgStorageBytes = 1000n;
  });
  afterEach(() => {
    config.limits.orgStorageBytes = savedLimit;
    Object.assign(config.mail, savedMail);
    config.push = savedPush;
  });
  afterAll(async () => {
    await dropOtherOrganizations();
    await reset();
  });

  test("80, 95 and 100% are each told once, on the exact byte that reaches them", async () => {
    const olga = await person("olga", "owner");
    await enter(799);
    expect(await told(olga.id)).toEqual([]);
    await enter(1);
    expect(await told(olga.id)).toEqual([80]);
    await enter(149);
    expect(await told(olga.id)).toEqual([80]);
    await enter(1);
    expect(await told(olga.id)).toEqual([80, 95]);
    await enter(49);
    expect(await told(olga.id)).toEqual([80, 95]);
    await enter(1);
    expect(await told(olga.id)).toEqual([80, 95, 100]);
  });

  test("one file past two thresholds tells only the highest, and the lower one is not told later", async () => {
    const olga = await person("olga", "owner");
    await enter(700);
    await enter(260);
    expect(await told(olga.id)).toEqual([95]);
    await enter(1);
    expect(await told(olga.id)).toEqual([95]);
  });

  test("a use that swings around a threshold is not told again, one that falls more than 5 points is", async () => {
    const olga = await person("olga", "owner");
    await enter(810);
    expect(await told(olga.id)).toEqual([80]);
    await setUsed(750);
    await enter(60);
    expect(await told(olga.id)).toEqual([80]);
    await setUsed(749);
    await enter(60);
    expect(await told(olga.id)).toEqual([80, 80]);
    // NOTE: a fall under 95 less 5 points forgets the 95 and keeps the 80.
    await enter(150);
    expect(await told(olga.id)).toEqual([80, 80, 95]);
    await setUsed(890);
    await enter(5);
    expect(await told(olga.id)).toEqual([80, 80, 95]);
    await enter(60);
    expect(await told(olga.id)).toEqual([80, 80, 95, 95]);
  });

  test("a refused file is told as 100% only with the use at 95% or more, once", async () => {
    const olga = await person("olga", "owner");
    await setUsed(949);
    await expect(enter(500)).rejects.toThrow();
    expect(await told(olga.id)).toEqual([]);
    await setUsed(960);
    await expect(enter(41)).rejects.toThrow();
    await expect(enter(41)).rejects.toThrow();
    expect(await told(olga.id)).toEqual([100]);
    await expect(enter(41)).rejects.toThrow();
    await enter(40);
    expect(await told(olga.id)).toEqual([100]);
  });

  test("the refusal is looked at again when its job runs: told meanwhile, or with room again, it says nothing", async () => {
    const olga = await person("olga", "owner");
    const waiting = async () => {
      await backgroundSettled();
      return prisma.job.count({
        where: { kind: STORAGE_REFUSED_KIND, status: "PENDING" },
      });
    };
    await setUsed(960);
    await expect(enter(41)).rejects.toThrow();
    expect(await waiting()).toBe(1);
    // NOTE: a smaller file fills it before the job runs.
    await enter(40);
    expect(await told(olga.id)).toEqual([100]);
    await expect(enter(41)).rejects.toThrow();
    expect(await waiting()).toBe(0);
    await reset();
    await setUsed(949);
    await expect(enter(500)).rejects.toThrow();
    expect(await waiting()).toBe(0);
    await setUsed(950);
    await expect(enter(500)).rejects.toThrow();
    expect(await waiting()).toBe(1);
    await setUsed(900);
    expect(await told(olga.id)).toEqual([100]);
  });

  test("an organization erased before the notice is written tells nobody", async () => {
    const olga = await person("olga", "owner");
    await enter(800);
    await prisma.organization.update({
      where: { id: ORG },
      data: { deletedAt: new Date() },
    });
    try {
      expect(await told(olga.id)).toEqual([]);
    } finally {
      await prisma.organization.update({
        where: { id: ORG },
        data: { deletedAt: null },
      });
    }
  });

  test("a file that rolls back tells nothing and moves no mark", async () => {
    const olga = await person("olga", "owner");
    const failed = runInOrganization(ORG, null, () =>
      tenantPrisma.$transaction(async (tx) => {
        await holdStorageRoom(tx, ORG, 850);
        throw new Error("later step failed");
      }),
    );
    await expect(failed).rejects.toThrow("later step failed");
    expect(await told(olga.id)).toEqual([]);
    await enter(850);
    expect(await told(olga.id)).toEqual([80]);
  });

  test("with no limit nothing is told and nothing is offered", async () => {
    config.limits.orgStorageBytes = null;
    const olga = await person("olga", "owner");
    await enter(999_999);
    expect(await told(olga.id)).toEqual([]);
    expect(await preferencesOf(olga.headers)).toBeUndefined();
    expect(
      await okJson(
        await api("/api/v1/organization/storage", { headers: olga.headers }),
      ),
    ).toEqual({ usedBytes: 999_999, allowedBytes: null });
  });

  test("tells the active owners and admins, never a member or a deactivated admin", async () => {
    const olga = await person("olga", "owner");
    const ana = await person("ana", "admin");
    const mia = await person("mia", "member");
    const old = await person("old", "admin");
    await prisma.user.update({
      where: { id: old.id },
      data: { deactivatedAt: new Date() },
    });
    await enter(960);
    await told(olga.id);
    const rows = await prisma.notification.findMany({
      where: { kind: "storage_threshold" },
      select: { userId: true, channel: true },
      orderBy: { userId: "asc" },
    });
    expect(rows).toEqual([
      { userId: olga.id, channel: "WEB" },
      { userId: ana.id, channel: "WEB" },
    ]);
    expect(await preferencesOf(ana.headers)).toEqual({
      web: true,
      push: false,
      email: false,
    });
    expect(await preferencesOf(mia.headers)).toBeUndefined();
  });

  test("the Inbox carries the threshold with the use and the limit of then, and opens the usage", async () => {
    const olga = await person("olga", "owner");
    await enter(960);
    await told(olga.id);
    await setUsed(10);
    const inbox = await okJson<{ data: Record<string, unknown>[] }>(
      await api("/api/v1/notifications?kind=storage_threshold", {
        headers: olga.headers,
      }),
    );
    expect(inbox.data).toHaveLength(1);
    expect(inbox.data[0]).toMatchObject({
      kind: "storage_threshold",
      actor: null,
      task: null,
      path: "/settings/usage",
      storage: { threshold: 95, usedBytes: 960, allowedBytes: 1000 },
    });
  });

  test("the web switch turns it off, over REST and over MCP", async () => {
    const olga = await person("olga", "owner");
    await okJson(
      await json(
        PREFERENCES,
        "PATCH",
        { channels: { storage_threshold: { web: false } } },
        olga.headers,
      ),
    );
    await enter(800);
    expect(await told(olga.id)).toEqual([]);
    const { token } = await createKeyByCookie(
      await sessionCookieFor(olga.user),
      { name: "k", scopes: ["read", "write"] },
    );
    const after = await toolData<Preferences>(
      token,
      "notification_preferences_update",
      { channels: { storage_threshold: { web: true, push: true } } },
    );
    expect(after.channels.storage_threshold).toEqual({
      web: true,
      push: true,
      email: false,
    });
    await enter(150);
    expect(await told(olga.id)).toEqual([95]);
  });

  test("the email names the organization, the use, what happens at the limit and what to do; two in five minutes go as the last", async () => {
    const olga = await person("olga", "owner");
    const ana = await person("ana", "admin");
    for (const headers of [olga.headers, ana.headers])
      await okJson(
        await json(
          PREFERENCES,
          "PATCH",
          {
            channels: { storage_threshold: { email: true } },
            locale: headers === olga.headers ? "pt-BR" : "en",
          },
          headers,
        ),
      );
    await enter(800);
    await told(olga.id);
    await enter(200);
    await told(olga.id);
    // NOTE: demoted while it waited: the storage is no longer Ana's to free.
    const later = () => new Date(Date.now() + EMAIL_WAIT_MS + 5000);
    await prisma.organizationMember.updateMany({
      where: { userId: ana.id },
      data: { role: "member" },
    });
    await run([NOTIFICATION_EMAIL_KIND], later());
    expect(mailOutbox.map((mail) => mail.to)).toEqual(["olga@example.com"]);
    const mail = mailOutbox[0];
    const { name } = await prisma.organization.findUniqueOrThrow({
      where: { id: ORG },
      select: { name: true },
    });
    expect(mail?.subject).toBe(`${name}: O armazenamento está cheio`);
    expect(mail?.text).toContain("1 KB de 1 KB em uso.");
    expect(mail?.text).toContain("Novos anexos são recusados");
    expect(mail?.text).toContain("exclua arquivos e tarefas");
    expect(mail?.text).toContain("/settings/usage");
    expect(mail?.text).toContain("Armazenamento enchendo");
    // NOTE: fazer-ai/projects#1577. The switch exists only in an organization the person administers.
    const { slug } = await prisma.organization.findUniqueOrThrow({
      where: { id: ORG },
      select: { slug: true },
    });
    expect(mail?.text).toContain(`/${slug}/settings/notifications`);
  });

  // NOTE: fazer-ai/projects#1577.
  describe("two crossings within five minutes", () => {
    const later = () => new Date(Date.now() + EMAIL_WAIT_MS + 5000);
    async function hearsByEmail() {
      const olga = await person("olga", "owner");
      await okJson(
        await json(
          PREFERENCES,
          "PATCH",
          { channels: { storage_threshold: { email: true } }, locale: "en" },
          olga.headers,
        ),
      );
      return olga;
    }
    const emails = async (userId: bigint) =>
      (
        await prisma.notification.findMany({
          where: { userId, channel: "EMAIL" },
          orderBy: { id: "asc" },
        })
      ).map(({ payload, error }) => [
        (payload as { storage: { threshold: number } }).storage.threshold,
        error,
      ]);

    test("the older one is not emailed once the newer one was read", async () => {
      const olga = await hearsByEmail();
      await enter(800);
      await told(olga.id);
      await enter(200);
      await told(olga.id);
      const newest = await prisma.notification.findFirstOrThrow({
        where: { userId: olga.id, channel: "WEB" },
        orderBy: { id: "desc" },
      });
      await prisma.notification.update({
        where: { id: newest.id },
        data: { readAt: new Date() },
      });
      await run([NOTIFICATION_EMAIL_KIND], later());
      expect(mailOutbox).toEqual([]);
      expect(await emails(olga.id)).toEqual([
        [80, "superseded"],
        [100, "already_seen"],
      ]);
    });

    test("the email is about the last to be crossed, whichever was written first", async () => {
      const olga = await hearsByEmail();
      await enter(800);
      await Bun.sleep(5);
      await enter(200);
      const now = new Date(Date.now() + 1000);
      const jobs = await claimBatch(50, { now, kinds: [STORAGE_NOTICE_KIND] });
      const thresholdOf = (job: (typeof jobs)[number]) =>
        (job.payload as { threshold: number }).threshold;
      jobs.sort((a, b) => thresholdOf(b) - thresholdOf(a));
      expect(jobs.map(thresholdOf)).toEqual([100, 80]);
      for (const job of jobs) expect(await runJob(job, { now })).toBe("done");
      await run([NOTIFICATION_EMAIL_KIND], later());
      expect(mailOutbox.map((mail) => mail.subject)).toEqual([
        expect.stringContaining("Storage is full"),
      ]);
      expect(await emails(olga.id)).toEqual([
        [100, null],
        [80, "superseded"],
      ]);
    });
  });

  // NOTE: fazer-ai/projects#1577. The choice is the person's in every organization, though the switch is
  // offered only where they are an owner or admin.
  test("a browser subscribed in another organization keeps push on storage alone; one who administers none starts with the defaults", async () => {
    config.push = {
      publicKey: "",
      privateKey: "",
      subject: "mailto:ops@example.com",
      endpointHosts: ["push.example.test"],
    };
    await person("olga", "owner");
    const ana = await person("ana", "admin");
    const other = await openOrganization();
    await prisma.organizationMember.create({
      data: { orgId: other.id, userId: ana.id, role: "member" },
    });
    const subscribeThere = async (browser: string) => {
      const answer = await json(
        "/api/v1/me/push-subscription",
        "PUT",
        {
          endpoint: `https://push.example.test/sub/${browser}`,
          expirationTime: null,
          keys: { p256dh: "BPublicKeyOfTheBrowser", auth: "authsecret" },
        },
        {
          ...ana.headers,
          "X-Organization": "outra",
          "X-Organization-Id": `outra:${other.id}`,
        },
      );
      expect(answer.status).toBe(200);
      const { pushKinds, storageThresholdPush } =
        await prisma.notificationPreference.findUniqueOrThrow({
          where: { userId: ana.id },
        });
      return { pushKinds: [...pushKinds].sort(), storageThresholdPush };
    };
    // NOTE: administering an organization with a limit is no choice by itself.
    expect((await subscribeThere("zero")).pushKinds).toEqual([
      "mention",
      "reminder",
    ]);
    await okJson(
      await json(
        PREFERENCES,
        "PATCH",
        {
          channels: {
            storage_threshold: { push: true },
            mention: { push: false },
            reminder: { push: false },
          },
        },
        ana.headers,
      ),
    );
    expect(await subscribeThere("one")).toEqual({
      pushKinds: [],
      storageThresholdPush: true,
    });
    config.limits.orgStorageBytes = null;
    expect((await subscribeThere("two")).pushKinds).toEqual([
      "mention",
      "reminder",
    ]);
    await prisma.notificationPreference.update({
      where: { userId: ana.id },
      data: { pushKinds: [] },
    });
    config.limits.orgStorageBytes = 1000n;
    await prisma.organizationMember.updateMany({
      where: { userId: ana.id },
      data: { role: "member" },
    });
    // NOTE: an organization already deleted tells nobody.
    const gone = await openOrganization(3n, "terceira");
    await prisma.organizationMember.create({
      data: { orgId: gone.id, userId: ana.id, role: "admin" },
    });
    await prisma.organization.update({
      where: { id: gone.id },
      data: { deletedAt: new Date() },
    });
    expect((await subscribeThere("three")).pushKinds).toEqual([
      "mention",
      "reminder",
    ]);
    // NOTE: fazer-ai/projects#1595. A suspended one sends nothing, and counts again once reactivated.
    const paused = await openOrganization(4n, "quarta");
    await prisma.organizationMember.create({
      data: { orgId: paused.id, userId: ana.id, role: "admin" },
    });
    const kindsWhile = async (suspendedAt: Date | null, browser: string) => {
      await prisma.organization.update({
        where: { id: paused.id },
        data: { suspendedAt },
      });
      await prisma.notificationPreference.update({
        where: { userId: ana.id },
        data: { pushKinds: [] },
      });
      return (await subscribeThere(browser)).pushKinds;
    };
    expect(await kindsWhile(new Date(), "four")).toEqual([
      "mention",
      "reminder",
    ]);
    expect(await kindsWhile(null, "five")).toEqual([]);
  });
});
