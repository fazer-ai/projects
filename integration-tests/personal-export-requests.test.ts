import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { requestPersonalExports } from "@/api/features/portability/personal-export-requests";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import config from "@/config";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { waitUntilBlocked } from "@/tests/utils/pg-waits";
import { toolData, toolError } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  createAgentFor,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#979 (docs/portability.md 3.7). An owner or admin asks every other active
// person of the organization to export their own Pessoal, which the organization's zip never holds:
// each one gets an Inbox notification and an e-mail whose link opens the export with "Meu Pessoal"
// chosen, the screen counts how many of them finished one since, a second request waits 24 hours, and
// scheduling the organization's deletion sends the same request.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const REQUESTS = "/api/v1/exports/personal-requests";
const original = { organizationsMode: config.organizationsMode };

type Person = Awaited<ReturnType<typeof createGoogleUser>>;

type RequestState = {
  canRequest: boolean;
  nextRequestAt: string | null;
  recipients: number;
  last: {
    id: string;
    createdAt: string;
    reason: "manual" | "deletion";
    deletionDueAt: string | null;
    requestedBy: { handle: string } | null;
    asked: number;
    exported: number;
  } | null;
};

async function signUp(email: string, slug: string) {
  const user = await createGoogleUser({
    googleId: `google-${email}`,
    email,
    name: email.split("@")[0] as string,
  });
  const membership = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: user.id },
    select: { orgId: true },
  });
  await prisma.organization.update({
    where: { id: membership.orgId },
    data: { slug, name: `Org ${slug}` },
  });
  return { user, orgId: membership.orgId };
}

async function person(email: string) {
  return createGoogleUser({
    googleId: `google-${email}`,
    email,
    name: email.split("@")[0] as string,
  });
}

async function join(
  orgId: bigint,
  user: Person,
  role: "admin" | "member" = "member",
) {
  await prisma.organizationMember.create({
    data: { orgId, userId: user.id, role },
  });
}

async function headersFor(user: Person, slug: string) {
  return withCookie(await sessionCookieFor(user, "google"), {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });
}

async function keyOf(
  headers: Record<string, string>,
  scopes: string[],
): Promise<string> {
  const agents = await okJson<{
    data: Array<{ id: string; isDefault: boolean }>;
  }>(await api("/api/v1/agents", { headers }));
  const agentId = agents.data.find((a) => a.isDefault)?.id as string;
  const { token } = await okJson<{ token: string }>(
    await json(
      `/api/v1/agents/${agentId}/api-keys`,
      "POST",
      {
        name: scopes.join("-"),
        scopes,
        expiresAt: new Date(Date.now() + 2 * DAY).toISOString(),
      },
      headers,
    ),
    201,
  );
  return token;
}

const state = (headers: Record<string, string>) => api(REQUESTS, { headers });
const send = (headers: Record<string, string>) =>
  json(REQUESTS, "POST", {}, headers);

// NOTE: the request goes out by a job, which writes the Inbox rows and one e-mail job per person. The
// ticks go on until one claims nothing, so every e-mail is out whatever the batch size (Codex r16 on
// #982: with JOBS_BATCH=1 two ticks ran the fan-out and one e-mail only). Each tick reads the clock
// again, so the e-mail jobs a slow fan-out queued after the previous cutoff are due (Codex r17).
async function deliver() {
  await backgroundSettled();
  let drained = false;
  for (let round = 0; round < 50 && !drained; round++)
    drained =
      (await runTickOnce({ now: new Date(Date.now() + 1000) })).claimed === 0;
  expect(drained).toBe(true);
}

async function inboxOf(user: Person, orgId: bigint) {
  return prisma.notification.findMany({
    where: { userId: user.id, orgId, kind: "export_request" },
  });
}

async function finishedPersonalExport(
  orgId: bigint,
  user: Person,
  finishedAt: Date,
  scope: "personal" | "organization" = "personal",
  status: "READY" | "EXPIRED" | "FAILED" = "READY",
) {
  await prisma.export.create({
    data: {
      orgId,
      scope,
      requestedById: user.id,
      personId: user.id,
      status,
      storageKey:
        status === "FAILED"
          ? null
          : `exports/teste-${user.id}-${finishedAt.getTime()}.zip`,
      createdAt: new Date(finishedAt.getTime() - 60_000),
      finishedAt,
      expiresAt: new Date(finishedAt.getTime() + 7 * DAY),
      locale: "pt-BR",
    },
  });
}

describeIntegration("asking the members to export their Pessoal", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
    config.organizationsMode = "multi";
    await backgroundSettled();
    clearMailOutbox();
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
  });
  afterEach(async () => {
    config.organizationsMode = original.organizationsMode;
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });
  afterAll(() => {
    config.organizationsMode = original.organizationsMode;
  });

  // NOTE: the requester has a Pessoal the organization's zip leaves out too, so they are asked like
  // everyone else (team-lead's criterion on the verifier of #982, s2, s8 and s12).
  test("an admin's request reaches every active person, the requester included, by the Inbox and by e-mail, with the link to Meu Pessoal; agents and the deactivated are left out", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-c");
    const bia = await person("bia@example.com");
    const caio = await person("caio@example.com");
    const davi = await person("davi@example.com");
    await join(orgId, bia, "admin");
    await join(orgId, caio);
    await join(orgId, davi);
    await prisma.user.update({
      where: { id: davi.id },
      data: { deactivatedAt: new Date() },
    });
    const agent = await createAgentFor(bia.id, { handle: "robo-da-bia" });
    // NOTE: an agent is never a member (a trigger refuses it), so none is asked.
    const asBia = await headersFor(bia, "time-c");

    const before = await okJson<RequestState>(await state(asBia));
    expect(before.last).toBeNull();
    expect(before.canRequest).toBe(true);
    expect(before.recipients).toBe(3);

    const res = await send(asBia);
    expect(res.status).toBe(201);
    const created = (await res.json()) as RequestState;
    expect(created.last?.reason).toBe("manual");
    expect(created.last?.requestedBy?.handle).toBe(bia.handle);
    expect(created.canRequest).toBe(false);
    await deliver();

    for (const told of [ana, bia, caio]) {
      const rows = await inboxOf(told, orgId);
      expect(rows.map((row) => row.channel)).toEqual(["WEB"]);
      expect(rows[0]?.actorId).toBe(bia.id);
    }
    expect(await inboxOf(davi, orgId)).toHaveLength(0);
    expect(
      await prisma.notification.count({ where: { userId: agent.id } }),
    ).toBe(0);

    const addressed = mailOutbox.map((mail) => mail.to).sort();
    expect(addressed).toEqual([
      "ana@example.com",
      "bia@example.com",
      "caio@example.com",
    ]);
    for (const mail of mailOutbox) {
      expect(mail.html).toContain(
        `${config.publicUrl.replace(/\/$/, "")}/time-c/settings/export-import?scope=personal`,
      );
      expect(mail.subject).toContain("Org time-c");
    }

    // NOTE: the Inbox lists it with the path that opens the export on Meu Pessoal.
    const asCaio = await headersFor(caio, "time-c");
    const inbox = await okJson<{
      data: Array<{ kind: string; path: string | null }>;
    }>(await api("/api/v1/notifications", { headers: asCaio }));
    const listed = inbox.data.find((item) => item.kind === "export_request");
    expect(listed?.path).toBe("/settings/export-import?scope=personal");
  });

  test("a second request inside 24 hours is refused with when the next can go, and goes once the day has passed", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-d");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-d");

    expect((await send(asAna)).status).toBe(201);
    await deliver();
    const refused = await send(asAna);
    expect(refused.status).toBe(409);
    const body = (await refused.json()) as {
      code: string;
      nextRequestAt: string;
    };
    expect(body.code).toBe("export_request_cooldown");
    const last = await prisma.personalExportRequest.findFirstOrThrow({
      where: { orgId },
    });
    expect(new Date(body.nextRequestAt).getTime()).toBe(
      last.createdAt.getTime() + DAY,
    );
    const seen = await okJson<RequestState>(await state(asAna));
    expect(seen.canRequest).toBe(false);
    expect(seen.nextRequestAt).toBe(body.nextRequestAt);
    expect(await inboxOf(caio, orgId)).toHaveLength(1);

    await prisma.personalExportRequest.update({
      where: { id: last.id },
      data: { createdAt: new Date(Date.now() - DAY - 60_000) },
    });
    expect((await send(asAna)).status).toBe(201);
    await deliver();
    expect(await inboxOf(caio, orgId)).toHaveLength(2);
  });

  test("a member sees neither the count nor the button's route, through the session, REST with a key, or MCP", async () => {
    const { orgId } = await signUp("ana@example.com", "time-e");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asCaio = await headersFor(caio, "time-e");

    // NOTE: the 403 keeps its `code` through the routes' response schemas (Codex r18 on #982).
    for (const refused of [await state(asCaio), await send(asCaio)]) {
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { code?: string }).code).toBe(
        "not_admin",
      );
    }
    // NOTE: a member cannot mint an `admin` key at all; the widest one they hold is refused too.
    const token = await keyOf(asCaio, ["read", "write"]);
    expect(
      (
        await api(REQUESTS, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(403);
    expect((await toolError(token, "personal_export_request_get")).code).toBe(
      "forbidden",
    );
    expect((await toolError(token, "personal_export_request_send")).code).toBe(
      "forbidden",
    );
    expect(await prisma.personalExportRequest.count()).toBe(0);
  });

  test("the count is the people asked who finished an export of their own Pessoal after the request, nothing else", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-f");
    const [bia, caio, davi, eva] = await Promise.all(
      ["bia", "caio", "davi", "eva"].map((name) =>
        person(`${name}@example.com`),
      ),
    );
    for (const each of [bia, caio, davi, eva])
      await join(orgId, each as Person);
    const asAna = await headersFor(ana, "time-f");
    expect((await send(asAna)).status).toBe(201);
    const request = await prisma.personalExportRequest.findFirstOrThrow({
      where: { orgId },
    });
    const after = new Date(request.createdAt.getTime() + HOUR);
    // NOTE: counted: a ready one, and one already expired since (it was finished).
    await finishedPersonalExport(orgId, bia as Person, after);
    await finishedPersonalExport(
      orgId,
      caio as Person,
      after,
      "personal",
      "EXPIRED",
    );
    // NOTE: counted too: the requester's own, since their Pessoal is out of the zip as well.
    await finishedPersonalExport(orgId, ana, after);
    // NOTE: not counted: finished before the request and a failure.
    await finishedPersonalExport(
      orgId,
      davi as Person,
      new Date(request.createdAt.getTime() - HOUR),
    );
    await finishedPersonalExport(
      orgId,
      eva as Person,
      after,
      "personal",
      "FAILED",
    );
    // NOTE: nor the organization's export, which holds no Pessoal.
    await finishedPersonalExport(orgId, davi as Person, after, "organization");

    const seen = await okJson<RequestState>(await state(asAna));
    expect(seen.last?.asked).toBe(5);
    expect(seen.last?.exported).toBe(3);

    const token = await keyOf(asAna, ["read", "write", "admin"]);
    const tool = await toolData<RequestState>(
      token,
      "personal_export_request_get",
    );
    expect(tool.last?.exported).toBe(3);
    expect(tool.last?.asked).toBe(5);
  });

  test("MCP sends the same request, and the cooldown refuses it the same way", async () => {
    const { orgId, user: ana } = await signUp("ana@example.com", "time-g");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-g");
    const token = await keyOf(asAna, ["read", "write", "admin"]);

    // NOTE: it e-mails everyone and cannot be taken back, so it asks for `confirm` (Codex r4 on #982).
    expect(
      (
        await toolError(token, "personal_export_request_send", {
          idempotencyKey: "sem-confirmar",
        })
      ).code,
    ).toBe("confirmation_required");
    const sent = await toolData<RequestState>(
      token,
      "personal_export_request_send",
      { idempotencyKey: "pedido-1", confirm: true },
    );
    expect(sent.last?.reason).toBe("manual");
    await deliver();
    expect(await inboxOf(caio, orgId)).toHaveLength(1);
    const again = await toolError(token, "personal_export_request_send", {
      idempotencyKey: "pedido-2",
      confirm: true,
    });
    expect(again.code).toBe("conflict");
    expect((await send(asAna)).status).toBe(409);
  });

  test("scheduling the organization's deletion sends the same request, with the date, whatever the cooldown", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-h");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-h");
    expect((await send(asAna)).status).toBe(201);
    await deliver();
    clearMailOutbox();

    const scheduled = await json(
      "/api/v1/organization/deletion",
      "POST",
      { confirm: "time-h" },
      asAna,
    );
    expect(scheduled.status).toBe(201);
    const { deletion } = (await scheduled.json()) as {
      deletion: { dueAt: string };
    };
    await deliver();

    const requests = await prisma.personalExportRequest.findMany({
      where: { orgId },
      orderBy: { id: "asc" },
    });
    expect(requests.map((row) => row.reason)).toEqual(["manual", "deletion"]);
    expect(requests[1]?.deletionDueAt?.toISOString()).toBe(deletion.dueAt);
    expect(await inboxOf(caio, orgId)).toHaveLength(2);
    expect(
      mailOutbox.filter((mail) => mail.to === "caio@example.com"),
    ).toHaveLength(1);
    const seen = await okJson<RequestState>(await state(asAna));
    expect(seen.last?.reason).toBe("deletion");
    expect(seen.last?.deletionDueAt).toBe(deletion.dueAt);
  });
  // NOTE: Codex r1 on #982. A deletion cancelled before the queue reached its request would tell every
  // member that the organization and their Pessoal go on a date that no longer holds.
  test("a deletion cancelled before the request goes out sends nothing", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-i");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-i");
    expect(
      (
        await json(
          "/api/v1/organization/deletion",
          "POST",
          { confirm: "time-i" },
          asAna,
        )
      ).status,
    ).toBe(201);
    expect(
      (
        await api("/api/v1/organization/deletion", {
          method: "DELETE",
          headers: asAna,
        })
      ).status,
    ).toBe(204);
    await backgroundSettled();
    clearMailOutbox();
    await deliver();
    await deliver();
    expect(await inboxOf(caio, orgId)).toHaveLength(0);
    expect(
      mailOutbox.filter((mail) => mail.to === "caio@example.com"),
    ).toHaveLength(0);
  });

  // NOTE: Codex r1 on #982. A replay of the ledger skips the service: the admin view is checked first.
  test("a replay of the request's Idempotency-Key by someone no longer an admin is refused", async () => {
    const { orgId } = await signUp("ana@example.com", "time-j");
    const bia = await person("bia@example.com");
    await join(orgId, bia, "admin");
    const asBia = await headersFor(bia, "time-j");
    const withKey = { ...asBia, "Idempotency-Key": "pedido-unico" };
    expect((await json(REQUESTS, "POST", {}, withKey)).status).toBe(201);
    await prisma.organizationMember.update({
      where: { orgId_userId: { orgId, userId: bia.id } },
      data: { role: "member" },
    });
    expect((await json(REQUESTS, "POST", {}, withKey)).status).toBe(403);
  });

  // NOTE: Codex r1 on #982. Each e-mail is its own job: one that goes back to the queue sends that
  // person's message again and nobody else's (an SMTP relay knows no idempotency key).
  test("one person's e-mail tried again reaches that person alone", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-k");
    const caio = await person("caio@example.com");
    const davi = await person("davi@example.com");
    await join(orgId, caio);
    await join(orgId, davi);
    const asAna = await headersFor(ana, "time-k");
    expect((await send(asAna)).status).toBe(201);
    await deliver();
    await deliver();
    expect(mailOutbox.map((mail) => mail.to).sort()).toEqual([
      "ana@example.com",
      "caio@example.com",
      "davi@example.com",
    ]);
    clearMailOutbox();
    const request = await prisma.personalExportRequest.findFirstOrThrow({
      where: { orgId },
    });
    const notice = await prisma.notification.findFirstOrThrow({
      where: { userId: davi.id, kind: "export_request" },
    });
    // NOTE: the job is keyed by the notification, never the person's id, which an account's erasure
    // could not reach in a key (Codex r2 on #982).
    const rearmed = await prisma.job.updateMany({
      where: {
        dedupeKey: `personal-export-request:${request.id}:n${notice.id}`,
      },
      data: { status: "PENDING", runAt: new Date(Date.now() - 1000) },
    });
    expect(rearmed.count).toBe(1);
    await deliver();
    expect(mailOutbox.map((mail) => mail.to)).toEqual(["davi@example.com"]);
  });
  // NOTE: Codex r2 on #982. A fan-out run again after it committed (a worker that stopped before the
  // queue marked it done) reaches nobody new and keeps the count it wrote.
  test("the fan-out run again after it went out writes nothing, and a member who joined since is not reached", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-l");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-l");
    expect((await send(asAna)).status).toBe(201);
    await deliver();
    const request = await prisma.personalExportRequest.findFirstOrThrow({
      where: { orgId },
    });
    // NOTE: Caio and Ana, who asked (her Pessoal is out of the zip too).
    expect(request.recipients).toBe(2);
    const eva = await person("eva@example.com");
    await join(orgId, eva);
    clearMailOutbox();
    const rearmed = await prisma.job.updateMany({
      where: {
        kind: "personal_export_request_send",
        dedupeKey: `personal-export-request:${request.id}`,
      },
      data: { status: "PENDING", runAt: new Date(Date.now() - 1000) },
    });
    expect(rearmed.count).toBe(1);
    await deliver();
    expect(await inboxOf(eva, orgId)).toHaveLength(0);
    expect(mailOutbox).toHaveLength(0);
    expect(
      (
        await prisma.personalExportRequest.findUniqueOrThrow({
          where: { id: request.id },
        })
      ).recipients,
    ).toBe(2);
  });
  // NOTE: fazer-ai/projects#887. Nothing goes out of an organization the operator suspended before the
  // queue reached the request, read from the same row the fan-out locks (Codex r3 on #982).
  test("a request whose organization was suspended before it went out sends nothing", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-m");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-m");
    expect((await send(asAna)).status).toBe(201);
    await prisma.organization.update({
      where: { id: orgId },
      data: { suspendedAt: new Date() },
    });
    await deliver();
    expect(await inboxOf(caio, orgId)).toHaveLength(0);
    expect(mailOutbox).toHaveLength(0);
  });
  // NOTE: Codex r6 on #982. A request that reaches nobody would only start the 24 hours.
  test("an organization with nobody else to ask refuses the request and starts no wait", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-n");
    const asAna = await headersFor(ana, "time-n");
    const seen = await okJson<RequestState>(await state(asAna));
    expect(seen.canRequest).toBe(false);
    expect(seen.nextRequestAt).toBeNull();
    const refused = await send(asAna);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe(
      "export_request_nobody",
    );
    expect(await prisma.personalExportRequest.count()).toBe(0);
  });

  // NOTE: Codex r6 on #982. A deletion past its date is about to run: nothing tells anyone to export
  // before it.
  test("a deletion already past its date sends nothing", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-o");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-o");
    expect(
      (
        await json(
          "/api/v1/organization/deletion",
          "POST",
          { confirm: "time-o" },
          asAna,
        )
      ).status,
    ).toBe(201);
    await prisma.deletionRequest.updateMany({
      where: { orgId },
      data: { dueAt: new Date(Date.now() - 60_000) },
    });
    // NOTE: only the request's own job runs here: the purge, now due, would hide the organization and
    // hide the point of the test.
    await prisma.job.deleteMany({
      where: {
        kind: {
          in: ["organization_deletion", "organization_deletion_warning"],
        },
      },
    });
    await deliver();
    expect(await inboxOf(caio, orgId)).toHaveLength(0);
    expect(
      await prisma.organization.count({
        where: { id: orgId, deletedAt: null },
      }),
    ).toBe(1);
  });

  // NOTE: Codex r16 on #982. A manual request carrying a deletion date would skip the open-deletion check
  // (it is manual) and still tell every member the organization goes on that date: the table refuses
  // the deletion fields on a manual row, and a deletion row without both of them.
  test("a manual request with a deletion field, or a deletion request missing one, is refused by the table", async () => {
    const { orgId } = await signUp("ana@example.com", "time-p");
    const dueAt = new Date(Date.now() + 30 * DAY);
    const refused = [
      { reason: "manual" as const, deletionDueAt: dueAt },
      { reason: "manual" as const, deletionRequestId: 1n },
      {
        reason: "manual" as const,
        deletionDueAt: dueAt,
        deletionRequestId: 1n,
      },
      { reason: "deletion" as const, deletionDueAt: dueAt },
      { reason: "deletion" as const, deletionRequestId: 1n },
    ];
    for (const data of refused)
      await expect(
        (async () =>
          prisma.personalExportRequest.create({ data: { orgId, ...data } }))(),
      ).rejects.toThrow(/personal_export_requests_deletion_check/);
    await prisma.personalExportRequest.create({
      data: { orgId, reason: "manual" },
    });
    await prisma.personalExportRequest.create({
      data: {
        orgId,
        reason: "deletion",
        deletionDueAt: dueAt,
        deletionRequestId: 1n,
      },
    });
    expect(await prisma.personalExportRequest.count({ where: { orgId } })).toBe(
      2,
    );
  });

  // NOTE: Codex r18 on #982. A deletion scheduled at once with a manual request reads its clock before
  // the organization's lock and can be written second with the earlier time: the screen shows the last
  // write, with the deletion's date, not the request whose time happens to be later.
  test("the request shown is the last one written, even when it carries the earlier time", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-q");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-q");
    const at = new Date(Date.now() - HOUR);
    const dueAt = new Date(Date.now() + 30 * DAY);
    await prisma.personalExportRequest.create({
      data: { orgId, reason: "manual", createdAt: at },
    });
    await prisma.personalExportRequest.create({
      data: {
        orgId,
        reason: "deletion",
        deletionDueAt: dueAt,
        deletionRequestId: 1n,
        createdAt: new Date(at.getTime() - 1000),
      },
    });
    const seen = await okJson<RequestState>(await state(asAna));
    expect(seen.last?.reason).toBe("deletion");
    expect(seen.last?.deletionDueAt).toBe(dueAt.toISOString());
  });

  // NOTE: Codex r19 on #982. A request that waited for the organization's lock carries the time it was
  // written, not the time it was asked: an earlier time could predate the request written just ahead of
  // it, move the 24-hour wait backward and count an export finished while it waited.
  test("a request that waited for the organization's lock, sent or by a deletion, carries the time it was written", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-r");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const asAna = await headersFor(ana, "time-r");
    // NOTE: the lock is held on a connection of its own, outside the app's pools, so the wait below
    // never queues behind it under a small `DATABASE_POOL_MAX` (Codex r26 on #982), and the rendezvous
    // is a backend blocked by THIS holder.
    const { SQL } = await import("bun");
    const holderDb = new SQL({
      url: process.env.TEST_DATABASE_URL as string,
      max: 1,
    });
    const whileLocked = async (call: () => Promise<Response>) => {
      const holder = await holderDb.reserve();
      let releasedAt = 0;
      let pending: Promise<Response> | null = null;
      try {
        await holder`BEGIN`;
        const [{ pid }] = await holder`SELECT pg_backend_pid() AS pid`;
        await holder`SELECT id FROM organizations WHERE id = ${orgId} FOR NO KEY UPDATE`;
        pending = call();
        // NOTE: the request is parked on the lock before the clock is read for the bound (Codex r20 on
        // #982); the pause after only keeps the bound off the millisecond the waiter was seen.
        expect(await waitUntilBlocked(prisma, pid, 1)).toBeGreaterThanOrEqual(
          0,
        );
        await Bun.sleep(10);
        releasedAt = Date.now();
      } finally {
        await holder`COMMIT`;
        holder.release();
      }
      expect((await pending)?.status).toBe(201);
      return releasedAt;
    };

    const sentAfter = await whileLocked(() => send(asAna));
    const deletedAfter = await whileLocked(() =>
      json(
        "/api/v1/organization/deletion",
        "POST",
        { confirm: "time-r" },
        asAna,
      ),
    );
    const requests = await prisma.personalExportRequest.findMany({
      where: { orgId },
      orderBy: { id: "asc" },
    });
    expect(requests.map((row) => row.reason)).toEqual(["manual", "deletion"]);
    expect(requests[0]?.createdAt.getTime()).toBeGreaterThanOrEqual(sentAfter);
    expect(requests[1]?.createdAt.getTime()).toBeGreaterThanOrEqual(
      deletedAfter,
    );
    await holderDb.close();
  });

  // NOTE: Codex r29 on #982. A suspension that commits after the principal was resolved (here, a
  // principal resolved before it) refuses the send under the organization's lock: no request row, so no
  // 24-hour wait that would then send nothing.
  test("a send by a principal resolved before the organization was suspended is refused and starts no wait", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-s");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const principal = {
      user: { ...ana, ownerId: null },
      via: "SESSION",
      scopes: ["read", "write", "admin"],
      keyId: null,
      orgId,
    } as unknown as Parameters<typeof requestPersonalExports>[0];
    await prisma.$executeRaw`
      UPDATE organizations SET suspended_at = now() WHERE id = ${orgId}`;
    await expect(
      inOrganization(orgId, () => requestPersonalExports(principal)),
    ).rejects.toMatchObject({ code: "organization_suspended" });
    expect(await prisma.personalExportRequest.count({ where: { orgId } })).toBe(
      0,
    );
  });

  // NOTE: Codex r31 on #982. The purge hiding the organization (`deleted_at`, memberships still in
  // place) after the principal was resolved refuses the send the same way: no row, no wait.
  test("a send by a principal resolved before the purge hid the organization is refused and starts no wait", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-t");
    const caio = await person("caio@example.com");
    await join(orgId, caio);
    const principal = {
      user: { ...ana, ownerId: null },
      via: "SESSION",
      scopes: ["read", "write", "admin"],
      keyId: null,
      orgId,
    } as unknown as Parameters<typeof requestPersonalExports>[0];
    await prisma.$executeRaw`
      UPDATE organizations SET deleted_at = now() WHERE id = ${orgId}`;
    await expect(
      inOrganization(orgId, () => requestPersonalExports(principal)),
    ).rejects.toMatchObject({ code: "organization_not_found" });
    expect(await prisma.personalExportRequest.count({ where: { orgId } })).toBe(
      0,
    );
  });

  // NOTE: Codex r32 on #982. The purge already done (the organization's row gone) after the principal was
  // resolved refuses the send as the hidden one does, a 404, never a server error.
  test("a send by a principal whose organization's row is gone is refused as not found", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-u");
    const gone = 999_999n;
    const principal = {
      user: { ...ana, ownerId: null },
      via: "SESSION",
      scopes: ["read", "write", "admin"],
      keyId: null,
      orgId: gone,
    } as unknown as Parameters<typeof requestPersonalExports>[0];
    await expect(
      inOrganization(gone, () => requestPersonalExports(principal)),
    ).rejects.toMatchObject({ code: "organization_not_found" });
  });
});
