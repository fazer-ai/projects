import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { clearMailOutbox, MailDeliveryError, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import { api, json, sessionCookieFor, withCookie } from "./helpers/principals";
import {
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1579 (docs/deletion.md, "E-mails"). One job per owner, planned with the change
// and judged again when it runs, with the clock driven by hand.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const {
  ORGANIZATION_DELETION_WARNING_KIND,
  cancelOrganizationDeletionAsOperator,
  scheduleOrganizationDeletionAsOperator,
} = await import("@/api/features/deletion/organization-deletion.service");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DELETION_NOTICE_RETRY_MS = 15 * MINUTE;
const DELETION_CANCELED_NOTICE_MS = 3 * DAY;
const ORGANIZATION_DELETION_NOTICE_KIND = "organization_deletion_notice";
const original = {
  organizationsMode: config.organizationsMode,
  mailEnabled: config.mail.enabled,
};

type Person = Awaited<ReturnType<typeof createGoogleUser>>;
type Outcome = "ok" | "retry" | "refused";

// NOTE: what the provider answers per address, the memory transport
// pushes each message to the outbox, so that push is where a send succeeds or fails.
const answers: Record<string, Outcome> = {};
const push = mailOutbox.push.bind(mailOutbox);
const tried: string[] = [];

async function person(name: string): Promise<Person> {
  return createGoogleUser({
    googleId: `google-${name}`,
    email: `${name}@example.com`,
    name,
  });
}

// NOTE: ana, bia and caio, the three owners, in the order the warning goes through them.
async function team() {
  const ana = await person("ana");
  const { orgId } = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: ana.id },
    select: { orgId: true },
  });
  await prisma.organization.update({
    where: { id: orgId },
    data: { slug: "time-b", name: "Org B" },
  });
  const bia = await person("bia");
  const caio = await person("caio");
  await prisma.organizationMember.createMany({
    data: [bia, caio].map(({ id }) => ({ orgId, userId: id, role: "owner" })),
  });
  const headers = withCookie(await sessionCookieFor(ana, "google"), {
    "X-Organization": "time-b",
    "X-Organization-Id": "time-b:",
  });
  return { ana, bia, caio, orgId, headers };
}

const PATH = "/api/v1/organization/deletion";
const schedule = (headers: Record<string, string>) =>
  json(PATH, "POST", { confirm: "time-b" }, headers);
const cancel = (headers: Record<string, string>) =>
  api(PATH, { method: "DELETE", headers });
const lastRequest = (orgId: bigint) =>
  prisma.deletionRequest.findFirstOrThrow({
    where: { orgId },
    orderBy: { id: "desc" },
  });
const notices = () =>
  prisma.job.findMany({
    where: { kind: ORGANIZATION_DELETION_NOTICE_KIND },
    orderBy: { id: "asc" },
  });
const pending = async () =>
  (await notices()).filter((job) => job.status === "PENDING").length;

// NOTE: every job due at that time, one at a time, until none is left.
async function run(now: Date) {
  for (let round = 0; round < 30; round++)
    if ((await runTickOnce({ now, batch: 1 })).claimed === 0) return;
  throw new Error("the queue did not settle");
}
// NOTE: only the deletion's own e-mails: scheduling also asks each person to export their Pessoal.
const got = () =>
  mailOutbox
    .filter((mail) => mail.idempotencyKey?.startsWith("organization-deletion:"))
    .map(
      (mail) =>
        `${mail.to.split("@")[0]} ${mail.idempotencyKey?.split(":")[2]}`,
    )
    .sort();
const ago = (from: Date, ms: number) => new Date(from.getTime() + ms);

describeIntegration("the owners' e-mails of a scheduled deletion", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
    config.organizationsMode = "multi";
    clearMailOutbox();
    tried.length = 0;
    for (const to of Object.keys(answers)) delete answers[to];
    mailOutbox.push = ((mail: (typeof mailOutbox)[number]) => {
      if (!mail.idempotencyKey?.startsWith("organization-deletion:"))
        return push(mail);
      tried.push(mail.to);
      const answer = answers[mail.to] ?? "ok";
      if (answer !== "ok")
        throw new MailDeliveryError("no", "memory", answer === "retry");
      return push(mail);
    }) as typeof mailOutbox.push;
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
  });
  afterEach(async () => {
    config.mail.enabled = original.mailEnabled;
    mailOutbox.push = push;
    config.organizationsMode = original.organizationsMode;
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });
  afterAll(clearMailOutbox);

  test("scheduling and cancelling leave one pending e-mail per owner, and nothing is sent before the jobs run", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    expect(got()).toEqual([]);
    expect(await pending()).toBe(3);
    // NOTE: a repeat that is refused plans nothing.
    expect((await schedule(headers)).status).toBe(409);
    expect(await pending()).toBe(3);
    await run(new Date());
    expect(got()).toEqual(["ana scheduled", "bia scheduled", "caio scheduled"]);
    clearMailOutbox();
    expect((await cancel(headers)).status).toBe(204);
    expect(await pending()).toBe(3);
    await run(new Date());
    expect(got()).toEqual(["ana canceled", "bia canceled", "caio canceled"]);
    // NOTE: like the request's other jobs, out of the organization, whose own jobs the purge deletes.
    for (const job of await notices()) expect(job.orgId).toBeNull();
    expect((await lastRequest(orgId)).canceledAt).not.toBeNull();
  });

  test("the operator and an agent over MCP leave the same e-mails, signed by who acted", async () => {
    const { ana, orgId, headers } = await team();
    const { id } = await scheduleOrganizationDeletionAsOperator(
      ana.id,
      { orgId, slug: "time-b" },
      { reason: "pedido por e-mail" },
    );
    await run(new Date());
    expect(got()).toHaveLength(3);
    const texts = () =>
      mailOutbox
        .filter((mail) =>
          mail.idempotencyKey?.startsWith("organization-deletion:"),
        )
        .map((mail) => mail.html)
        .join("\n");
    const bySupport = /The support team|equipe de suporte/i;
    expect(texts()).toMatch(bySupport);
    clearMailOutbox();
    // NOTE: the operator is a member here too, and is still named as the support.
    await cancelOrganizationDeletionAsOperator(ana.id, BigInt(id));
    await run(new Date());
    expect(got()).toHaveLength(3);
    expect(texts()).toMatch(bySupport);
    clearMailOutbox();

    const agents = await okJson<{ data: { id: string; isDefault: boolean }[] }>(
      await api("/api/v1/agents", { headers }),
    );
    const agentId = agents.data.find((agent) => agent.isDefault)?.id;
    const { token } = await okJson<{ token: string }>(
      await json(
        `/api/v1/agents/${agentId}/api-keys`,
        "POST",
        {
          name: "admin",
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + DAY).toISOString(),
        },
        headers,
      ),
      201,
    );
    const scheduled = await callTool(token, "organization_deletion_schedule", {
      confirmSlug: "time-b",
      confirm: true,
    });
    expect(scheduled.isError ?? false).toBe(false);
    expect(
      (scheduled.structuredContent as { deletion: { via: string } }).deletion
        .via,
    ).toBe("mcp");
    await run(new Date());
    expect(got()).toEqual(["ana scheduled", "bia scheduled", "caio scheduled"]);
    expect(texts()).not.toMatch(bySupport);
    expect(texts()).toContain("ana");
    clearMailOutbox();
    const canceled = await callTool(token, "organization_deletion_cancel", {});
    expect(canceled.structuredContent).toEqual({ canceled: true });
    await run(new Date());
    expect(got()).toHaveLength(3);
  });

  test("one owner's refusal is tried again for that owner alone, more times than the queue's attempts, and a refusal for good is not", async () => {
    const { headers } = await team();
    answers["bia@example.com"] = "retry";
    answers["caio@example.com"] = "refused";
    expect((await schedule(headers)).status).toBe(201);
    let now = new Date();
    await run(now);
    expect(got()).toEqual(["ana scheduled"]);
    expect(await pending()).toBe(1);
    for (let time = 0; time < 7; time++) {
      now = ago(now, DELETION_NOTICE_RETRY_MS);
      await run(now);
    }
    expect(tried.filter((to) => to === "bia@example.com")).toHaveLength(8);
    expect(tried.filter((to) => to !== "bia@example.com").sort()).toEqual([
      "ana@example.com",
      "caio@example.com",
    ]);
    answers["bia@example.com"] = "ok";
    now = ago(now, DELETION_NOTICE_RETRY_MS);
    await run(now);
    expect(got()).toEqual(["ana scheduled", "bia scheduled"]);
    expect(await pending()).toBe(0);
  });

  test("an owner who is one no more, or is deactivated, gets nothing", async () => {
    const { headers, bia, caio, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await prisma.organizationMember.updateMany({
      where: { orgId, userId: bia.id },
      data: { role: "admin" },
    });
    await prisma.user.update({
      where: { id: caio.id },
      data: { deactivatedAt: new Date() },
    });
    await run(new Date());
    expect(got()).toEqual(["ana scheduled"]);
    expect(await pending()).toBe(0);
  });

  test("what stopped being true is dropped: a schedule already cancelled, a cancellation with a newer request open, and one that is old", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    expect((await cancel(headers)).status).toBe(204);
    await run(new Date());
    expect(got()).toEqual(["ana canceled", "bia canceled", "caio canceled"]);
    clearMailOutbox();

    expect((await schedule(headers)).status).toBe(201);
    expect((await cancel(headers)).status).toBe(204);
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    expect(got()).toEqual(["ana scheduled", "bia scheduled", "caio scheduled"]);
    clearMailOutbox();

    // NOTE: two rounds before the jobs run are one e-mail, about the last.
    expect((await cancel(headers)).status).toBe(204);
    expect((await schedule(headers)).status).toBe(201);
    expect((await cancel(headers)).status).toBe(204);
    await run(new Date());
    expect(got()).toEqual(["ana canceled", "bia canceled", "caio canceled"]);
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    clearMailOutbox();

    answers["ana@example.com"] = "retry";
    expect((await cancel(headers)).status).toBe(204);
    const { canceledAt } = await lastRequest(orgId);
    const stop = ago(canceledAt as Date, DELETION_CANCELED_NOTICE_MS);
    await run(ago(stop, -MINUTE));
    expect(got()).toEqual(["bia canceled", "caio canceled"]);
    expect(await pending()).toBe(1);
    answers["ana@example.com"] = "ok";
    await run(ago(stop, DELETION_NOTICE_RETRY_MS));
    expect(got()).toEqual(["bia canceled", "caio canceled"]);
    expect(await pending()).toBe(0);
  });

  test("the warning reaches the others when one is refused, then that one alone, and stamps once", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    clearMailOutbox();
    tried.length = 0;
    const { dueAt } = await lastRequest(orgId);
    const week = ago(dueAt, -7 * DAY + MINUTE);
    answers["ana@example.com"] = "retry";
    await run(week);
    expect(got()).toEqual(["bia warning", "caio warning"]);
    expect((await lastRequest(orgId)).warnedAt).toEqual(week);
    expect(await pending()).toBe(1);
    answers["ana@example.com"] = "ok";
    await run(ago(week, DELETION_NOTICE_RETRY_MS));
    expect(got()).toEqual(["ana warning", "bia warning", "caio warning"]);
    expect(tried).toHaveLength(4);
    expect((await lastRequest(orgId)).warnedAt).toEqual(week);
  });

  test("a warning nobody got is not stamped, and one under way when the organization is hidden goes to nobody", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    clearMailOutbox();
    const { dueAt } = await lastRequest(orgId);
    const week = ago(dueAt, -7 * DAY + MINUTE);
    for (const name of ["ana", "bia", "caio"])
      answers[`${name}@example.com`] = "retry";
    await run(week);
    expect((await lastRequest(orgId)).warnedAt).toBeNull();
    expect(await pending()).toBe(0);
    for (const name of ["ana", "bia", "caio"])
      answers[`${name}@example.com`] = "ok";
    await prisma.organization.update({
      where: { id: orgId },
      data: { deletedAt: new Date() },
    });
    await run(ago(week, DELETION_NOTICE_RETRY_MS));
    expect(got()).toEqual([]);
  });

  test("a warning left for one owner goes neither after a cancel nor past the due date", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    clearMailOutbox();
    const { dueAt } = await lastRequest(orgId);
    const week = ago(dueAt, -7 * DAY + MINUTE);
    answers["ana@example.com"] = "retry";
    await run(week);
    clearMailOutbox();
    answers["ana@example.com"] = "ok";
    // NOTE: past the due date with the purge itself held back.
    const [left] = (await notices()).filter((job) => job.status === "PENDING");
    await prisma.job.deleteMany({ where: { kind: "organization_deletion" } });
    await run(ago(dueAt, 1));
    expect(got()).toEqual([]);
    await prisma.job.update({
      where: { id: left?.id },
      data: { status: "PENDING", runAt: week },
    });
    expect((await cancel(headers)).status).toBe(204);
    await prisma.job.deleteMany({
      where: { dedupeKey: { contains: ":canceled:" } },
    });
    await run(ago(week, DAY));
    expect(got()).toEqual([]);
    expect(await pending()).toBe(0);
  });

  // NOTE: fazer-ai/projects#1597. The two e-mails sent while it can still be cancelled lead to the cancel
  // of their own request and to the export; the cancelled one, to the settings.
  test("the scheduled e-mail and the warning lead to the cancel of their request and to the export", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    const { id, dueAt } = await lastRequest(orgId);
    await run(ago(dueAt, -7 * DAY + MINUTE));
    expect((await cancel(headers)).status).toBe(204);
    await run(new Date());
    const base = `${config.publicUrl.replace(/\/$/, "")}/time-b/settings`;
    const linksOf = (notice: string) => {
      const mail = mailOutbox.find(
        (m) =>
          m.to === "ana@example.com" &&
          m.idempotencyKey?.split(":")[2] === notice,
      );
      return [
        ...new Set(
          [...(mail?.html ?? "").matchAll(/<a href="([^"]+)"/g)].map(
            (m) => m[1],
          ),
        ),
      ];
    };
    const open = [
      `${base}/organization?cancel-deletion=${id}`,
      `${base}/export-import`,
    ];
    expect(linksOf("scheduled")).toEqual(open);
    expect(linksOf("warning")).toEqual(open);
    expect(linksOf("canceled")).toEqual([`${base}/organization`]);
  });

  test("a cancel in the middle of the warning tells nobody else, and leaves the request unwarned", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    clearMailOutbox();
    const { id, dueAt } = await lastRequest(orgId);
    // NOTE: the first owner's send is the moment: the request is cancelled under the loop.
    const send = mailOutbox.push;
    mailOutbox.push = ((mail: (typeof mailOutbox)[number]) => {
      const length = send(mail);
      cancelling ??= prisma.deletionRequest
        .update({
          where: { id },
          data: { canceledAt: new Date(), settledAt: new Date() },
        })
        .then(() => {});
      return length;
    }) as typeof mailOutbox.push;
    let cancelling: Promise<void> | null = null;
    const { sendOwnerNotice } = await import(
      "@/api/features/deletion/organization-deletion.notices"
    );
    const week = ago(dueAt, -7 * DAY + MINUTE);
    const owners = await prisma.organizationMember.findMany({
      where: { orgId },
      orderBy: { userId: "asc" },
    });
    const outcomes: string[] = [];
    for (const { userId } of owners) {
      outcomes.push(
        await sendOwnerNotice(
          { requestId: id, orgId, notice: "warning", ownerId: userId },
          week,
        ),
      );
      await cancelling;
    }
    expect(outcomes).toEqual(["sent", "dropped", "dropped"]);
    await run(week);
    expect(got()).toEqual(["ana warning"]);
    expect((await lastRequest(orgId)).warnedAt).toBeNull();
  });

  // NOTE: fazer-ai/projects#1591. A job planned for an owner whose account is gone would keep their id.
  test("an owner gone while the warning goes out gets no job of their own", async () => {
    const { ana, bia, orgId, headers } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    clearMailOutbox();
    const { dueAt } = await lastRequest(orgId);
    answers["ana@example.com"] = "retry";
    answers["bia@example.com"] = "retry";
    // NOTE: ana was refused already when the last owner's goes out, and leaves then.
    const send = mailOutbox.push;
    let leaving: Promise<unknown> | null = null;
    mailOutbox.push = ((mail: (typeof mailOutbox)[number]) => {
      const length = send(mail);
      leaving ??= prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${orgId} FOR NO KEY UPDATE`;
        await Bun.sleep(300);
        await tx.organizationMember.delete({
          where: { orgId_userId: { orgId, userId: ana.id } },
        });
      });
      return length;
    }) as typeof mailOutbox.push;
    await run(ago(dueAt, -7 * DAY + MINUTE));
    await leaving;
    expect(got()).toEqual(["caio warning"]);
    const left = (await notices()).filter((job) =>
      job.dedupeKey?.includes(":warning:"),
    );
    expect(left.map((job) => job.dedupeKey?.split(":").at(-1))).toEqual([
      String(bia.id),
    ]);
  });

  test("a cancel that lands after the last warning went out does not stamp the request", async () => {
    const { headers, orgId } = await team();
    expect((await schedule(headers)).status).toBe(201);
    await run(new Date());
    tried.length = 0;
    const { id, dueAt } = await lastRequest(orgId);
    // NOTE: the cancel holds the row, not committed, while the three are sent, so the stamp waits for it.
    let warning: Promise<void> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.deletionRequest.update({
        where: { id },
        data: { canceledAt: new Date(), settledAt: new Date() },
      });
      warning = run(ago(dueAt, -7 * DAY + MINUTE));
      for (let wait = 0; wait < 200 && tried.length < 3; wait++)
        await Bun.sleep(20);
    });
    await warning;
    expect(tried).toHaveLength(3);
    expect((await lastRequest(orgId)).warnedAt).toBeNull();
  });

  test("a retried request with the same Idempotency-Key plans nothing more", async () => {
    const { headers } = await team();
    const withKey = { ...headers, "Idempotency-Key": "agendar-1" };
    expect((await schedule(withKey)).status).toBe(201);
    await run(new Date());
    expect(got()).toHaveLength(3);
    const again = await schedule(withKey);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    await run(new Date());
    expect(got()).toHaveLength(3);
    expect(await notices()).toHaveLength(3);
  });

  test("without mail there is no e-mail job, and the rest is the same", async () => {
    const { headers, orgId } = await team();
    config.mail.enabled = false;
    expect((await schedule(headers)).status).toBe(201);
    expect(await notices()).toHaveLength(0);
    const { dueAt } = await lastRequest(orgId);
    expect(
      await prisma.job.count({
        where: { kind: ORGANIZATION_DELETION_WARNING_KIND, status: "PENDING" },
      }),
    ).toBe(1);
    const week = ago(dueAt, -7 * DAY + MINUTE);
    await run(week);
    expect((await lastRequest(orgId)).warnedAt).toEqual(week);
    expect((await cancel(headers)).status).toBe(204);
    expect(await notices()).toHaveLength(0);
    expect(got()).toEqual([]);
  });
});
