import { beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { people, postTaskComment } from "./helpers/collaboration";
import { api, createKeyByCookie, withBearer } from "./helpers/principals";
import {
  agentWithKey,
  createProject,
  createTask,
  patchTask,
} from "./helpers/tasks";

// NOTE: Criterion 1 of fazer-ai/projects#88: the four fan-out rules over real activities, exactly
// one notification per recipient and channel, never to the actor, and a replay of the same activity
// creates nothing.

const now = () => new Date();

async function dispatch() {
  return dispatchPending(now());
}

// NOTE: A task created without a project lands in its author's personal project, which nobody else
// sees, so a task meant for someone else goes in a shared one.
async function shared(headers: Record<string, string>) {
  return (await createProject(headers, { title: "Time" })).id;
}

async function notificationsOf(userId: bigint) {
  return prisma.notification.findMany({
    where: { userId },
    orderBy: { id: "asc" },
    select: {
      kind: true,
      channel: true,
      entityId: true,
      actorId: true,
      dedupeKey: true,
      activityId: true,
    },
  });
}

async function allNotifications() {
  return prisma.notification.findMany({
    orderBy: { id: "asc" },
    select: { userId: true, kind: true, channel: true },
  });
}

describeIntegration("notification dispatcher", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("an assignment by someone else notifies the assignee once, never the actor, and a replay creates nothing", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const task = await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Revisar contrato",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatch();
    expect(await notificationsOf(lucas.id)).toEqual([
      expect.objectContaining({
        kind: "assignment",
        channel: "WEB",
        entityId: BigInt(task.id),
        actorId: gabriel.id,
      }),
    ]);
    expect(await notificationsOf(gabriel.id)).toEqual([]);

    // NOTE: The replay: every activity back to pending, dispatched again.
    const before = await prisma.notification.count();
    await prisma.activity.updateMany({ data: { dispatchedAt: null } });
    const again = await dispatch();
    expect(again.activities).toBeGreaterThan(0);
    expect(again.notifications).toBe(0);
    expect(await prisma.notification.count()).toBe(before);
    expect(await prisma.activity.count({ where: { dispatchedAt: null } })).toBe(
      0,
    );
  });

  // NOTE: fazer-ai/projects#206. An importer replays history, so an activity it wrote is never
  // news, even when it reaches the dispatcher unstamped: the tick stamps it and fans out only the
  // live activity beside it.
  test("an imported activity left pending is stamped by a tick and notifies nobody, while a live one in the same tick still does", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const projectId = await shared(asGabriel);
    const imported = await createTask(asGabriel, {
      projectId,
      title: "Histórico importado",
      assigneeIds: [lucas.id.toString()],
    });
    await prisma.activity.updateMany({
      where: { entityType: "TASK", entityId: BigInt(imported.id) },
      data: { actorVia: "IMPORT", dispatchedAt: null, fannedOutAt: null },
    });
    const live = await createTask(asGabriel, {
      projectId,
      title: "Revisar contrato",
      assigneeIds: [lucas.id.toString()],
    });

    await dispatch();

    expect(await notificationsOf(lucas.id)).toEqual([
      expect.objectContaining({
        kind: "assignment",
        entityId: BigInt(live.id),
        actorId: gabriel.id,
      }),
    ]);
    const importedRows = await prisma.activity.findMany({
      where: { actorVia: "IMPORT" },
      select: { dispatchedAt: true, fannedOutAt: true },
    });
    expect(importedRows.length).toBeGreaterThan(0);
    for (const row of importedRows) {
      expect(row.dispatchedAt).not.toBeNull();
      expect(row.fannedOutAt).not.toBeNull();
    }
  });

  test("assigning oneself, or being assigned by one's own default agent, notifies nobody; that agent creating for someone else is agent_created", async () => {
    const { gabriel, lucas, asGabriel, asLucas } = await people();
    await createTask(asGabriel, {
      title: "Minha",
      assigneeIds: [gabriel.id.toString()],
    });
    const key = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    await createTask(withBearer(key.token), {
      title: "Pela sessão do Claude",
      assigneeIds: [gabriel.id.toString()],
    });
    // NOTE: The verifier's round on fazer-ai/projects#92: the default agent is its owner only for
    // the no-self rule. A task it creates for someone else is agent_created, like any agent's.
    const forLucas = await createTask(withBearer(key.token), {
      projectId: await shared(asGabriel),
      title: "Para o Lucas",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatch();
    expect(await notificationsOf(gabriel.id)).toEqual([]);
    expect(await notificationsOf(lucas.id)).toEqual([
      expect.objectContaining({
        kind: "agent_created",
        entityId: BigInt(forLucas.id),
      }),
    ]);
    const inbox = (await (
      await api("/api/v1/notifications", { headers: asLucas })
    ).json()) as {
      data: Array<{ actor: { owner: { handle: string } | null } | null }>;
    };
    expect(inbox.data.map((item) => item.actor?.owner?.handle)).toEqual([
      "gabriel",
    ]);
  });

  test("a task another agent of the person creates for them is agent_created, once, and a later assignment by it is an assignment", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const n8n = await agentWithKey(asGabriel, "n8n-gabriel");
    const created = await createTask(n8n.headers, {
      projectId: await shared(asGabriel),
      title: "Pagar DAS",
      dueAt: "2026-10-20",
      assigneeIds: [gabriel.id.toString()],
    });
    await dispatch();
    expect(await notificationsOf(gabriel.id)).toEqual([
      expect.objectContaining({
        kind: "agent_created",
        channel: "WEB",
        entityId: BigInt(created.id),
        actorId: BigInt(n8n.id),
      }),
    ]);
    const res = await patchTask(n8n.headers, created.id, {
      addAssigneeIds: [lucas.id.toString()],
    });
    expect(res.status).toBe(200);
    await dispatch();
    expect(await notificationsOf(lucas.id)).toEqual([
      expect.objectContaining({ kind: "assignment" }),
    ]);
    expect(await notificationsOf(gabriel.id)).toHaveLength(1);
  });

  test("a new mention in a description notifies once; an edit that keeps it notifies nobody", async () => {
    const { lucas, ana, asGabriel } = await people();
    const task = await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Proposta",
      description: "@lucas revisa por favor",
    });
    await dispatch();
    expect(await notificationsOf(lucas.id)).toEqual([
      expect.objectContaining({ kind: "mention", entityId: BigInt(task.id) }),
    ]);
    let res = await patchTask(asGabriel, task.id, {
      description: "@lucas revisa por favor, e @ana também",
    });
    expect(res.status).toBe(200);
    await dispatch();
    expect(await notificationsOf(lucas.id)).toHaveLength(1);
    expect(await notificationsOf(ana.id)).toEqual([
      expect.objectContaining({ kind: "mention" }),
    ]);
    res = await patchTask(asGabriel, task.id, {
      description: "@lucas e @ana: revisem",
    });
    expect(res.status).toBe(200);
    await dispatch();
    expect(await notificationsOf(lucas.id)).toHaveLength(1);
    expect(await notificationsOf(ana.id)).toHaveLength(1);
  });

  // NOTE: The verifier's round on fazer-ai/projects#92: a mention in a description carries the
  // text around it, like a mention in a comment does.
  test("a mention in a description carries an excerpt around the mention", async () => {
    const { lucas, ana, asGabriel } = await people();
    const padding = "Contexto longo do contrato. ".repeat(20);
    const task = await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Proposta",
      description: `${padding}@lucas revisa a cláusula 4, por favor.`,
    });
    await dispatch();
    const [created] = await prisma.notification.findMany({
      where: { userId: lucas.id, entityId: BigInt(task.id) },
      select: { payload: true },
    });
    const excerpt =
      (created?.payload as { excerpt?: string } | undefined)?.excerpt ?? "";
    expect(excerpt).toContain("@lucas revisa a cláusula 4, por favor.");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(Array.from(excerpt).length).toBeLessThanOrEqual(201);
    const res = await patchTask(asGabriel, task.id, {
      description: "@ana, olha isto",
    });
    expect(res.status).toBe(200);
    await dispatch();
    const [edited] = await prisma.notification.findMany({
      where: { userId: ana.id },
      select: { payload: true },
    });
    expect((edited?.payload as { excerpt?: string } | undefined)?.excerpt).toBe(
      "@ana, olha isto",
    );
  });

  // NOTE: The verifier's round on fazer-ai/projects#92: with `dispatched_at` reset, the replay used
  // to work out the recipients again from the subscriptions of now, and whoever subscribed since
  // heard about an old comment, even one deleted meanwhile.
  test("a replay creates nothing even for recipients who subscribed since, and a deleted comment or task notifies nobody", async () => {
    const { lucas, ana, asGabriel, asAna, asLucas } = await people();
    const task = await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Relatório",
    });
    expect(
      (await postTaskComment(asAna, task.id, { body: "primeiro" })).status,
    ).toBe(201);
    await dispatch();
    const before = await prisma.notification.count();
    const subscribed = await api(`/api/v1/tasks/${task.id}/subscription`, {
      method: "PUT",
      headers: asLucas,
    });
    expect(subscribed.status).toBe(200);
    await prisma.activity.updateMany({ data: { dispatchedAt: null } });
    const again = await dispatch();
    expect(again.activities).toBeGreaterThan(0);
    expect(again.notifications).toBe(0);
    expect(await prisma.notification.count()).toBe(before);
    expect(await notificationsOf(lucas.id)).toEqual([]);

    const posted = await postTaskComment(asAna, task.id, {
      body: "apagado já",
    });
    expect(posted.status).toBe(201);
    const { id: commentId } = (await posted.json()) as { id: string };
    const removed = await api(`/api/v1/comments/${commentId}`, {
      method: "DELETE",
      headers: asAna,
    });
    expect(removed.status).toBeLessThan(300);
    const doomed = await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Vai para a lixeira",
      assigneeIds: [ana.id.toString()],
    });
    const trashed = await api(`/api/v1/tasks/${doomed.id}`, {
      method: "DELETE",
      headers: asGabriel,
    });
    expect(trashed.status).toBeLessThan(300);
    await dispatch();
    expect(await prisma.notification.count()).toBe(before);
  });

  test("a comment reaches every subscriber but its author, and a mentioned subscriber hears the mention only", async () => {
    const { gabriel, lucas, ana, asGabriel, asAna } = await people();
    const task = await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Relatório",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatch();
    await prisma.notification.deleteMany();
    const res = await postTaskComment(asAna, task.id, {
      body: "@lucas dá uma olhada",
    });
    expect(res.status).toBe(201);
    await dispatch();
    expect(await notificationsOf(gabriel.id)).toEqual([
      expect.objectContaining({ kind: "comment", actorId: ana.id }),
    ]);
    expect(await notificationsOf(lucas.id)).toEqual([
      expect.objectContaining({ kind: "mention", actorId: ana.id }),
    ]);
    expect(await notificationsOf(ana.id)).toEqual([]);
    // NOTE: One per recipient and channel for the activity: the dedupeKey names the activity and
    // the person, not the kind.
    const keys = (await allNotifications()).map(
      (row) => `${row.userId}:${row.channel}`,
    );
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("nobody hears about a task they cannot see, and agents are never recipients", async () => {
    const { lucas, ana, asGabriel } = await people();
    const secret = await createProject(asGabriel, {
      title: "Privado",
      isPrivate: true,
    });
    const agent = await agentWithKey(asGabriel, "bot-do-gabriel");
    await createTask(asGabriel, {
      projectId: secret.id,
      title: "Segredo",
      description: "@lucas @bot-do-gabriel",
    });
    await dispatch();
    expect(await notificationsOf(lucas.id)).toEqual([]);
    expect(await notificationsOf(BigInt(agent.id))).toEqual([]);
    expect(await notificationsOf(ana.id)).toEqual([]);
    expect(await prisma.activity.count({ where: { dispatchedAt: null } })).toBe(
      0,
    );
  });

  test("an event kind the person turned off on the web writes no web notification", async () => {
    const { lucas, asGabriel } = await people();
    await prisma.notificationPreference.create({
      data: { userId: lucas.id, webKinds: ["mention"] },
    });
    await createTask(asGabriel, {
      projectId: await shared(asGabriel),
      title: "Sem aviso",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatch();
    expect(await notificationsOf(lucas.id)).toEqual([]);
  });
});
