import { afterEach, beforeEach, expect, test } from "bun:test";
import { claimBatch, runJob } from "@/api/features/core/jobs/jobs.service";
import {
  EMAIL_WAIT_MS,
  NOTIFICATION_EMAIL_KIND,
} from "@/api/features/notifications/email/notification-email.service";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { registerNotificationJobs } from "@/api/features/notifications/notifications.jobs";
import { createNotifications } from "@/api/features/notifications/notifications.service";
import { inOrganizationOf } from "@/api/lib/cross-org";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import tenantPrisma from "@/api/lib/prisma";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  deleteComment,
  patchComment,
  people,
  postProjectComment,
  postTaskComment,
  subscribe,
} from "./helpers/collaboration";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { toolData } from "./helpers/mcp";
import {
  api,
  createKeyByCookie,
  json,
  sessionCookieFor,
} from "./helpers/principals";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#1377. The notification emails through the real routes, dispatcher and job
// queue, read from the memory transport. The clock is the queue's: a run "five minutes later" claims
// what is due then.

type Headers = Record<string, string>;

interface PreferencesAnswer {
  locale: string;
  channels: Record<string, { web: boolean; push: boolean; email?: boolean }>;
}

const savedMail = { ...config.mail };
let cast: Awaited<ReturnType<typeof people>>;

beforeEach(() => {
  registerNotificationJobs();
  clearMailOutbox();
});
afterEach(() => {
  Object.assign(config.mail, savedMail);
});

const later = (ms = EMAIL_WAIT_MS + 5_000) => new Date(Date.now() + ms);

const choose = async (headers: Headers, body: unknown) =>
  okJson<PreferencesAnswer>(
    await json("/api/v1/me/notification-preferences", "PATCH", body, headers),
  );
const emailOn = (headers: Headers, ...kinds: string[]) =>
  choose(headers, {
    channels: Object.fromEntries(kinds.map((kind) => [kind, { email: true }])),
  });

async function runEmails(now: Date) {
  const jobs = await claimBatch(50, { now, kinds: [NOTIFICATION_EMAIL_KIND] });
  const outcomes: string[] = [];
  for (const job of jobs) outcomes.push(await runJob(job, { now }));
  return outcomes;
}

const sent = () =>
  mailOutbox.map(({ to, subject, text }) => ({ to, subject, text }));

const errorsOf = async (userId: bigint) =>
  (
    await prisma.notification.findMany({
      where: { userId, channel: "EMAIL" },
      orderBy: { id: "asc" },
      select: { error: true },
    })
  ).map((row) => row.error);

async function aTask(title = "Revisar o contrato") {
  const project = await createProject(cast.asGabriel, { title: "Time" });
  const task = await createTask(cast.asGabriel, {
    projectId: project.id,
    title,
  });
  return { project, task };
}

async function comment(headers: Headers, taskId: string, body: string) {
  const res = await postTaskComment(headers, taskId, { body });
  expect(res.status).toBe(201);
  await dispatchPending(new Date());
  return (await res.json()) as { id: string };
}

describeIntegration("notification emails", () => {
  cleanJobsBetweenTests();
  // NOTE: in here, after the reset `describeIntegration` runs before each test.
  beforeEach(async () => {
    cast = await people();
  });

  test("every kind but new bug reports takes the switch, off until turned on, over REST and MCP", async () => {
    const before = await okJson<PreferencesAnswer>(
      await api("/api/v1/me/notification-preferences", {
        headers: cast.asLucas,
      }),
    );
    expect(
      Object.entries(before.channels)
        .filter(([, each]) => each.email)
        .map(([kind]) => kind),
    ).toEqual([]);
    expect(before.channels.mention).toEqual({
      web: true,
      push: false,
      email: false,
    });
    expect(before.locale).toBe("pt-BR");

    const key = await createKeyByCookie(await sessionCookieFor(cast.lucas), {
      name: "k",
      scopes: ["read", "write"],
    });
    const after = await toolData<PreferencesAnswer>(
      key.token,
      "notification_preferences_update",
      { channels: { merged: { email: true } }, locale: "en" },
    );
    expect(after.locale).toBe("en");
    expect(after.channels.merged?.email).toBe(true);
    expect(after.channels.mention?.email).toBe(false);
  });

  test("news on one task waits five minutes and goes in one email, another task's in its own", async () => {
    const { task } = await aTask();
    const other = await createTask(cast.asGabriel, {
      projectId: task.projectId,
      title: "Outra tarefa",
    });
    await subscribe(cast.asLucas, task.id);
    await emailOn(cast.asLucas, "mention", "comment");
    const first = await comment(cast.asAna, task.id, "@lucas olha isso");
    await comment(cast.asAna, task.id, "e mais isto");
    await comment(cast.asAna, other.id, "@lucas e aqui");

    await runEmails(later(EMAIL_WAIT_MS - 30_000));
    expect(sent()).toEqual([]);
    await runEmails(later());

    expect(sent().map(({ to, subject }) => ({ to, subject }))).toEqual([
      {
        to: "lucas@example.com",
        subject: "Revisar o contrato: 2 novidades",
      },
      {
        to: "lucas@example.com",
        subject: "Outra tarefa: Ana mencionou você",
      },
    ]);
    const text = sent()[0]?.text ?? "";
    expect(text).toContain("Ana mencionou você\n\n@lucas olha isso");
    expect(text).toContain("Ana comentou\n\ne mais isto");
    expect(text).toContain(`/t/${task.id}#c-${first.id}`);
    expect(text).toContain("Menções, Comentários em tarefas que acompanho");
    expect(text).toContain(
      `${config.publicUrl.replace(/\/$/, "")}/settings/notifications`,
    );
    await runEmails(later(EMAIL_WAIT_MS * 3));
    expect(sent()).toHaveLength(2);
  });

  test("what was read or archived in the Inbox stays out, and with nothing left no email goes", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    await comment(cast.asAna, task.id, "@lucas primeira");
    await comment(cast.asAna, task.id, "@lucas segunda");
    const inbox = await okJson<{ data: { id: string; excerpt: string }[] }>(
      await api("/api/v1/notifications", { headers: cast.asLucas }),
    );
    const idOf = (excerpt: string) =>
      inbox.data.find((row) => row.excerpt === excerpt)?.id;
    await json(
      "/api/v1/notifications/read",
      "POST",
      { ids: [idOf("@lucas primeira")] },
      cast.asLucas,
    );
    await runEmails(later());
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.text).toContain("@lucas segunda");
    expect(sent()[0]?.text).not.toContain("@lucas primeira");

    clearMailOutbox();
    await comment(cast.asAna, task.id, "@lucas terceira");
    await json(
      "/api/v1/notifications/archive",
      "POST",
      {
        ids: (
          await prisma.notification.findMany({
            where: { userId: cast.lucas.id, channel: "WEB" },
          })
        ).map((row) => row.id.toString()),
      },
      cast.asLucas,
    );
    await runEmails(later());
    expect(sent()).toEqual([]);
    expect(await errorsOf(cast.lucas.id)).toEqual([
      "already_seen",
      null,
      "already_seen",
    ]);
  });

  test("what was read and marked unread again stays out too (#1408)", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    await comment(cast.asAna, task.id, "@lucas vista");
    await comment(cast.asAna, task.id, "@lucas nova");
    const inbox = await okJson<{ data: { id: string; excerpt: string }[] }>(
      await api("/api/v1/notifications", { headers: cast.asLucas }),
    );
    const ids = inbox.data
      .filter((row) => row.excerpt === "@lucas vista")
      .map((row) => row.id);
    expect(ids).toHaveLength(1);
    for (const action of ["read", "unread"])
      expect(
        (
          await json(
            `/api/v1/notifications/${action}`,
            "POST",
            { ids },
            cast.asLucas,
          )
        ).status,
      ).toBe(200);
    await runEmails(later());
    await runEmails(later(EMAIL_WAIT_MS * 3));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.text).toContain("@lucas nova");
    expect(sent()[0]?.text).not.toContain("@lucas vista");
    expect(await errorsOf(cast.lucas.id)).toEqual(["already_seen", null]);
  });

  test("with the web off for the event, the email still goes, in the language the screen gave", async () => {
    const { project } = await aTask();
    await choose(cast.asLucas, {
      channels: { mention: { web: false, email: true } },
      locale: "en",
    });
    const res = await postProjectComment(cast.asAna, project.id, {
      body: "@lucas no projeto",
    });
    expect(res.status).toBe(201);
    await dispatchPending(new Date());
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Time: Ana mentioned you",
    ]);
    expect(sent()[0]?.text).toContain("Open the project:");
  });

  test("turning the event off cancels what was waiting, even when it is turned on again", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    await comment(cast.asAna, task.id, "@lucas antiga");
    await choose(cast.asLucas, { channels: { mention: { email: false } } });
    await emailOn(cast.asLucas, "mention");
    await comment(cast.asAna, task.id, "@lucas nova");
    await runEmails(later());
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.text).toContain("@lucas nova");
    expect(sent()[0]?.text).not.toContain("@lucas antiga");
    expect(await errorsOf(cast.lucas.id)).toEqual(["opted_out", null]);
  });

  test("another change of the preferences leaves what is waiting alone", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    await comment(cast.asAna, task.id, "@lucas olha");
    await choose(cast.asLucas, {
      channels: { comment: { web: false } },
      locale: "en",
    });
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana mentioned you",
    ]);
  });

  test("a mention read, edited out and put back is not emailed", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    const { id } = await comment(cast.asAna, task.id, "@lucas olha");
    const [row] = await prisma.notification.findMany({
      where: { userId: cast.lucas.id, channel: "WEB", kind: "mention" },
    });
    await json(
      "/api/v1/notifications/read",
      "POST",
      { ids: [row?.id.toString()] },
      cast.asLucas,
    );
    await runEmails(later());
    await patchComment(cast.asAna, id, { body: "olha" });
    await patchComment(cast.asAna, id, { body: "@lucas olha" });
    await dispatchPending(new Date());
    await runEmails(later(EMAIL_WAIT_MS * 3));
    expect(sent()).toEqual([]);
  });

  test("a comment edited or deleted while it waits goes corrected or not at all, and one sent is reported", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    const edited = await comment(cast.asAna, task.id, "@lucas a senha é 123");
    await patchComment(cast.asAna, edited.id, { body: "@lucas corrigido" });
    const gone = await comment(cast.asAna, task.id, "@lucas apagado");
    await deleteComment(cast.asAna, gone.id);
    const unnamed = await comment(cast.asAna, task.id, "@lucas engano");
    await patchComment(cast.asAna, unnamed.id, { body: "ninguém" });
    await dispatchPending(new Date());
    await runEmails(later());
    expect(sent()).toHaveLength(1);
    const text = sent()[0]?.text ?? "";
    expect(text).toContain("@lucas corrigido");
    for (const old of ["123", "apagado", "engano", "ninguém"])
      expect(text).not.toContain(old);

    const answer = await okJson<{
      notifications: { handle: string; channel: string; outcome: string }[];
    }>(await deleteComment(cast.asAna, edited.id));
    expect(answer.notifications).toContainEqual({
      handle: "lucas",
      channel: "EMAIL",
      outcome: "emailed",
    });
  });

  test("a mention edited out for someone who follows the task is emailed as the comment it became", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await emailOn(cast.asLucas, "mention", "comment");
    const { id } = await comment(cast.asAna, task.id, "@lucas veja");
    await patchComment(cast.asAna, id, { body: "vejam" });
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana comentou",
    ]);
  });

  test("a mention added to a comment still waiting takes its place, one entry for one comment", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await emailOn(cast.asLucas, "mention", "comment");
    const { id } = await comment(cast.asAna, task.id, "vejam");
    await patchComment(cast.asAna, id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana mencionou você",
    ]);
  });

  test("a mention that does not go leaves the comment's own entry in the email", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await emailOn(cast.asLucas, "mention", "comment");
    const { id } = await comment(cast.asAna, task.id, "vejam");
    await patchComment(cast.asAna, id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    await choose(cast.asLucas, { channels: { mention: { email: false } } });
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana comentou",
    ]);
  });

  test("with the web off, a mention edited out is emailed as a comment to whoever follows the task, and to nobody else", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    for (const who of [cast.asLucas, cast.asAdmin])
      await choose(who, {
        channels: {
          mention: { web: false, email: true },
          comment: { web: false, email: true },
        },
      });
    const { id } = await comment(cast.asAna, task.id, "@lucas @admin veja");
    await patchComment(cast.asAna, id, { body: "vejam" });
    await runEmails(later());
    expect(sent().map(({ to, subject }) => ({ to, subject }))).toEqual([
      {
        to: "lucas@example.com",
        subject: "Revisar o contrato: Ana comentou",
      },
    ]);
  });

  test("a comment read as the mention an edit made of it is not emailed", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await emailOn(cast.asLucas, "comment");
    const { id } = await comment(cast.asAna, task.id, "vejam");
    await patchComment(cast.asAna, id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    const rows = await prisma.notification.findMany({
      where: { userId: cast.lucas.id, channel: "WEB" },
    });
    expect(rows.map((row) => row.kind)).toEqual(["mention"]);
    await json(
      "/api/v1/notifications/read",
      "POST",
      { ids: rows.map((row) => row.id.toString()) },
      cast.asLucas,
    );
    await runEmails(later());
    expect(sent()).toEqual([]);
  });

  test("a mention added to a comment already read is emailed, with the web off for mentions", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await choose(cast.asLucas, {
      channels: { mention: { web: false, email: true } },
    });
    const { id } = await comment(cast.asAna, task.id, "vejam");
    await dispatchPending(new Date());
    await json(
      "/api/v1/notifications/read",
      "POST",
      { all: true },
      cast.asLucas,
    );
    await patchComment(cast.asAna, id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana mencionou você",
    ]);
  });

  test("a mention emailed as a comment and then put back is emailed as a mention", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await choose(cast.asLucas, {
      channels: {
        mention: { web: false, email: true },
        comment: { web: false, email: true },
      },
    });
    const { id } = await comment(cast.asAna, task.id, "@lucas veja");
    await patchComment(cast.asAna, id, { body: "vejam" });
    await runEmails(later());
    await patchComment(cast.asAna, id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    await runEmails(later(EMAIL_WAIT_MS * 3));
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana comentou",
      "Revisar o contrato: Ana mencionou você",
    ]);
  });

  test("a mention someone else adds and takes out leaves one email, by the comment's author", async () => {
    const { task } = await aTask();
    await subscribe(cast.asLucas, task.id);
    await emailOn(cast.asLucas, "mention", "comment");
    const { id } = await comment(cast.asAna, task.id, "vejam");
    await dispatchPending(new Date());
    await patchComment(cast.asAdmin, id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    await patchComment(cast.asAdmin, id, { body: "vejam" });
    await dispatchPending(new Date());
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Revisar o contrato: Ana comentou",
    ]);
  });

  test("nothing goes to someone who can no longer see the task, nor about a suspended organization", async () => {
    const { project, task } = await aTask("Folha de pagamento");
    await emailOn(cast.asLucas, "mention");
    await emailOn(cast.asAna, "mention");
    await comment(cast.asGabriel, task.id, "@lucas @ana sigiloso");
    await prisma.project.updateMany({
      where: { title: project.title },
      data: { isPrivate: true },
    });
    await runEmails(later());
    expect(sent()).toEqual([]);
    expect(await errorsOf(cast.lucas.id)).toEqual(["not_visible"]);

    await prisma.project.updateMany({
      where: { title: project.title },
      data: { isPrivate: false },
    });
    await comment(cast.asGabriel, task.id, "@ana de novo");
    await prisma.organization.update({
      where: { id: 1n },
      data: { suspendedAt: new Date() },
    });
    try {
      await runEmails(later());
    } finally {
      await prisma.organization.update({
        where: { id: 1n },
        data: { suspendedAt: null },
      });
    }
    expect(sent()).toEqual([]);
    expect(await errorsOf(cast.ana.id)).toEqual([
      "not_visible",
      "organization_suspended",
    ]);
  });

  test("a reminder goes at once and alone", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention", "reminder");
    await comment(cast.asAna, task.id, "@lucas olha");
    const row = await prisma.task.findFirstOrThrow({
      where: { title: "Revisar o contrato" },
      select: { id: true },
    });
    const now = new Date();
    await inOrganizationOf(1n, () =>
      tenantPrisma.$transaction((tx) =>
        createNotifications(
          tx,
          [
            {
              userId: cast.lucas.id,
              orgId: 1n,
              kind: "reminder",
              dedupeBase: "reminder:1:1",
              actorId: null,
              activityId: null,
              entityType: "TASK",
              entityId: row.id,
              payload: { task: { id: task.id, title: "Revisar o contrato" } },
            },
          ],
          now,
        ),
      ),
    );
    await runEmails(new Date());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Lembrete: Revisar o contrato",
    ]);
    await runEmails(later());
    expect(sent().map((mail) => mail.subject)).toEqual([
      "Lembrete: Revisar o contrato",
      "Revisar o contrato: Ana mencionou você",
    ]);
  });

  test("with email off on the server, nothing is written to send later", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    config.mail.enabled = false;
    await comment(cast.asAna, task.id, "@lucas olha");
    expect(await errorsOf(cast.lucas.id)).toEqual([]);
  });

  test("a mail server that is away is tried again, by the same entries, and the last failure closes them", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    await comment(cast.asAna, task.id, "@lucas olha");
    Object.assign(config.mail, {
      provider: "smtp",
      smtp: { host: "127.0.0.1", port: 1, secure: false },
    });
    const away = await eventsOf(async () =>
      expect(await runEmails(later())).toEqual(["retrying"]),
    );
    expect(away).toEqual([]);
    const [row] = await prisma.notification.findMany({
      where: { userId: cast.lucas.id, channel: "EMAIL" },
    });
    expect(row).toMatchObject({ sentAt: null, error: `retry:${row?.id}` });

    Object.assign(config.mail, savedMail);
    expect(await runEmails(later(EMAIL_WAIT_MS * 3))).toEqual(["done"]);
    expect(sent()).toHaveLength(1);
    expect(await errorsOf(cast.lucas.id)).toEqual([null]);

    await comment(cast.asAna, task.id, "@lucas outra");
    await prisma.job.updateMany({
      where: { kind: NOTIFICATION_EMAIL_KIND, status: "PENDING" },
      data: { maxAttempts: 1 },
    });
    Object.assign(config.mail, {
      provider: "smtp",
      smtp: { host: "127.0.0.1", port: 1, secure: false },
    });
    const lost = await eventsOf(() => runEmails(later()));
    expect(lost.map((event) => event.tags)).toEqual([
      { path: "notification_email" },
    ]);
    expect(await errorsOf(cast.lucas.id)).toEqual([null, "mail_failed"]);
  });

  test("a batch whose first entry had been read is tried again like any other", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    const first = await comment(cast.asAna, task.id, "@lucas lida");
    await comment(cast.asAna, task.id, "@lucas por ler");
    await prisma.notification.updateMany({
      where: {
        userId: cast.lucas.id,
        channel: "WEB",
        payload: { path: ["commentId"], equals: first.id },
      },
      data: { readAt: new Date() },
    });
    Object.assign(config.mail, {
      provider: "smtp",
      smtp: { host: "127.0.0.1", port: 1, secure: false },
    });
    await runEmails(later());
    Object.assign(config.mail, savedMail);
    await runEmails(later(EMAIL_WAIT_MS * 3));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.text).toContain("@lucas por ler");
    expect(await errorsOf(cast.lucas.id)).toEqual(["already_seen", null]);
  });

  test("a run that died at the mail server is not repeated over SMTP, and is on a provider that drops repeats", async () => {
    const { task } = await aTask();
    await emailOn(cast.asLucas, "mention");
    const die = async () => {
      const row = await prisma.notification.findFirstOrThrow({
        where: { userId: cast.lucas.id, channel: "EMAIL", sentAt: null },
      });
      await prisma.notification.update({
        where: { id: row.id },
        data: { error: `sending:${row.id}` },
      });
    };
    await comment(cast.asAna, task.id, "@lucas um");
    await die();
    config.mail.provider = "smtp";
    await runEmails(later());
    Object.assign(config.mail, savedMail);
    expect(sent()).toEqual([]);
    expect(await errorsOf(cast.lucas.id)).toEqual(["delivery_unknown"]);

    await comment(cast.asAna, task.id, "@lucas dois");
    await die();
    await runEmails(later());
    expect(sent()).toHaveLength(1);
  });
});
