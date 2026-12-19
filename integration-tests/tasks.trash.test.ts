import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import {
  changesFor,
  deleteLink,
  holdTransaction,
  linkList,
  people,
  postLink,
  postTaskComment,
  subscribe,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  createLabel,
  createProject,
  createTask,
  deleteTask,
  getTask,
  inboxOf,
  moveTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
  type Task,
  taskActivities,
} from "./helpers/tasks";

const { PROJECT_TREE_LOCK_KEY } = await import(
  "@/api/features/tasks/projects/projects.lock"
);
const { purgeExpiredTasks, TRASH_RETENTION_DAYS } = await import(
  "@/api/features/tasks/tasks/tasks.service"
);

// NOTE: fazer-ai/projects#387. A deleted task waits in the trash for 30 days: it can be restored whole
// (REST and MCP), purged right away, and is purged by the planner once its time runs out.

const DAY = 24 * 60 * 60_000;

interface Trashed {
  id: string;
  title: string;
  project: { id: string; title: string; deleted: boolean; archived: boolean };
  deletedAt: string;
  deletedBy: { handle: string } | null;
  purgeAt: string;
}

const trash = async (headers: Record<string, string>) =>
  okJson<{ data: Trashed[]; total: number }>(
    await api("/api/v1/tasks/trash", { headers }),
  );

const restore = (headers: Record<string, string>, id: string) =>
  json(`/api/v1/tasks/${id}/restore`, "POST", {}, headers);

const purge = (headers: Record<string, string>, id: string) =>
  json(`/api/v1/tasks/${id}/purge`, "POST", {}, headers);

async function inbox(headers: Record<string, string>) {
  return (
    await okJson<{ data: Array<{ id: string; taskId?: string | null }> }>(
      await api("/api/v1/notifications", { headers }),
    )
  ).data;
}

describeIntegration("the task trash", () => {
  beforeAll(snapshotSeedStatuses);
  afterEach(resetTaskFixtures);
  beforeEach(async () => {
    await resetTaskFixtures();
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  async function scene() {
    const who = await people();
    const project = await createProject(who.asGabriel, { title: "Time" });
    const label = await createLabel(who.asGabriel, { title: "urgente" });
    const task = await createTask(who.asGabriel, {
      projectId: project.id,
      title: "Revisar contrato",
      dueAt: "2026-11-20",
      assigneeIds: [who.lucas.id.toString()],
      labelIds: [label.id],
    });
    return { ...who, project, label, task };
  }

  test("a deleted task is in the trash with who deleted it and when it goes, and Restore brings it back whole", async () => {
    const { asGabriel, task, project, label } = await scene();
    expect(
      (await postTaskComment(asGabriel, task.id, { body: "veja" })).status,
    ).toBe(201);
    expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
    expect((await getTask(asGabriel, task.id)).status).toBe(404);

    const listed = await trash(asGabriel);
    expect(listed.total).toBe(1);
    const row = listed.data[0] as Trashed;
    expect(row).toEqual(
      expect.objectContaining({
        id: task.id,
        title: "Revisar contrato",
        project: expect.objectContaining({ id: project.id, deleted: false }),
        deletedBy: expect.objectContaining({ handle: "gabriel" }),
      }),
    );
    expect(
      new Date(row.purgeAt).getTime() - new Date(row.deletedAt).getTime(),
    ).toBe(TRASH_RETENTION_DAYS * DAY);

    const back = await okJson<Task>(await restore(asGabriel, task.id));
    expect(back.id).toBe(task.id);
    const fresh = await okJson<
      Task & { commentsCount: number; labels: Array<{ id: string }> }
    >(await getTask(asGabriel, task.id));
    expect(fresh.projectId).toBe(project.id);
    expect(fresh.commentsCount).toBe(1);
    expect(fresh.labels.map((l) => l.id)).toEqual([label.id]);
    expect(fresh.assignees.map((a) => a.handle)).toEqual(["lucas"]);
    expect(fresh.dueAt).toBe(task.dueAt);
    expect((await trash(asGabriel)).total).toBe(0);
    expect(await taskActivities(task.id, "task.restored")).toHaveLength(1);
  });

  test("someone who cannot see the project neither sees the task in the trash nor restores or purges it; an admin does", async () => {
    const { asGabriel, asLucas, asAdmin, lucas } = await scene();
    const secret = await createProject(asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    const task = await createTask(asGabriel, {
      projectId: secret.id,
      title: "Só meu",
    });
    await deleteTask(asGabriel, task.id);
    expect((await trash(asLucas)).data.map((r) => r.id)).not.toContain(task.id);
    expect((await restore(asLucas, task.id)).status).toBe(404);
    expect((await purge(asLucas, task.id)).status).toBe(404);
    expect(lucas.id).toBeDefined();
    const key = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "faxina",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    const asAdminKey = { Authorization: `Bearer ${key.token}` };
    expect((await trash(asAdminKey)).data.map((r) => r.id)).toContain(task.id);
    expect((await restore(asAdminKey, task.id)).status).toBe(200);
  });

  test("the unread notifications of a deleted task come back with it", async () => {
    const { asLucas, asGabriel, task } = await scene();
    await dispatchPending(new Date());
    const before = await inbox(asLucas);
    expect(before.length).toBeGreaterThan(0);
    await deleteTask(asGabriel, task.id);
    expect(await inbox(asLucas)).toHaveLength(0);
    await restore(asGabriel, task.id);
    expect((await inbox(asLucas)).map((n) => n.id)).toEqual(
      before.map((n) => n.id),
    );
  });

  test("a task of a deleted project comes back in the personal project of whoever restores it", async () => {
    const { asGabriel } = await scene();
    const doomed = await createProject(asGabriel, { title: "Some" });
    const task = await createTask(asGabriel, {
      projectId: doomed.id,
      title: "Sobrevive",
    });
    expect(
      (
        await api(`/api/v1/projects/${doomed.id}`, {
          method: "DELETE",
          headers: asGabriel,
        })
      ).status,
    ).toBe(200);
    const row = (await trash(asGabriel)).data.find((r) => r.id === task.id);
    expect(row?.project).toEqual(
      expect.objectContaining({ title: "Some", deleted: true }),
    );
    expect(row?.deletedBy?.handle).toBe("gabriel");
    const back = await okJson<Task>(await restore(asGabriel, task.id));
    expect(back.projectId).toBe(await inboxOf(asGabriel));
  });

  test("a task left behind by a merge comes back in the project it was merged into; one of a plain archived project in the personal one", async () => {
    const { asGabriel } = await scene();
    const source = await createProject(asGabriel, { title: "Origem" });
    const into = await createProject(asGabriel, { title: "Destino" });
    const merged = await createTask(asGabriel, {
      projectId: source.id,
      title: "Ficou na origem",
    });
    await deleteTask(asGabriel, merged.id);
    expect(
      (
        await json(
          `/api/v1/projects/${source.id}/merge`,
          "POST",
          { intoId: into.id },
          asGabriel,
        )
      ).status,
    ).toBe(200);
    expect(
      (await okJson<Task>(await restore(asGabriel, merged.id))).projectId,
    ).toBe(into.id);

    const shelf = await createProject(asGabriel, { title: "Estante" });
    const archived = await createTask(asGabriel, {
      projectId: shelf.id,
      title: "Arquivada",
    });
    await deleteTask(asGabriel, archived.id);
    await json(`/api/v1/projects/${shelf.id}/archive`, "POST", {}, asGabriel);
    expect(
      (await okJson<Task>(await restore(asGabriel, archived.id))).projectId,
    ).toBe(await inboxOf(asGabriel));
  });

  test("a subtask whose parent is still in the trash comes back on its own, and is a subtask again when the parent comes back", async () => {
    const { asGabriel, project } = await scene();
    const parent = await createTask(asGabriel, {
      projectId: project.id,
      title: "Mãe",
    });
    const child = await createTask(asGabriel, {
      projectId: project.id,
      title: "Filha",
    });
    expect(
      (
        await postLink(asGabriel, child.id, {
          kind: "SUBTASK_OF",
          toTaskId: parent.id,
        })
      ).status,
    ).toBe(201);
    await deleteTask(asGabriel, parent.id);
    await deleteTask(asGabriel, child.id);
    expect((await restore(asGabriel, child.id)).status).toBe(200);
    expect(await linkList(asGabriel, child.id)).toEqual([]);
    expect((await restore(asGabriel, parent.id)).status).toBe(200);
    expect(
      (await linkList(asGabriel, child.id)).map((link) => link.kind),
    ).toEqual(["SUBTASK_OF"]);
  });

  // NOTE: Codex r7 on #431. A fan-out of the task's activity still in flight holds the activity row
  // until its notifications commit; the purge waits for it and removes what it wrote, instead of
  // deleting nothing and leaving a notification about a task that no longer exists.
  test("a purge waits for a notification fan-out already in flight and removes what it wrote", async () => {
    const { asGabriel, gabriel, task } = await scene();
    await deleteTask(asGabriel, task.id);
    const id = BigInt(task.id);
    const activity = await prisma.activity.findFirstOrThrow({
      where: { entityType: "TASK", entityId: id },
      orderBy: { id: "desc" },
      select: { id: true },
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const fanOut = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM activities WHERE id = ${activity.id} FOR UPDATE SKIP LOCKED`;
        locked();
        await held;
        await tx.notification.create({
          data: {
            orgId: 1n,
            userId: gabriel.id,
            channel: "WEB",
            kind: "assignment",
            dedupeKey: `r7-in-flight-${task.id}`,
            activityId: activity.id,
            entityType: "TASK",
            entityId: id,
          },
        });
      },
      { timeout: 60_000 },
    );
    await isLocked;
    const purged = purge(asGabriel, task.id);
    for (;;) {
      const [row] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database()
      `;
      if ((row?.waiting ?? 0) > 0) break;
      await Bun.sleep(5);
    }
    release();
    await fanOut;
    expect((await purged).status).toBe(200);
    expect(
      await prisma.notification.count({
        where: { OR: [{ activityId: activity.id }, { entityId: id }] },
      }),
    ).toBe(0);
  });

  test("Apagar de vez removes the task with its comments, links, activity, notifications and subscriptions, and records task.purged", async () => {
    const { asGabriel, asAna, project, task } = await scene();
    const other = await createTask(asGabriel, {
      projectId: project.id,
      title: "Outra",
    });
    await postTaskComment(asGabriel, task.id, { body: "@ana veja" });
    await postLink(asGabriel, task.id, { kind: "RELATED", toTaskId: other.id });
    await subscribe(asAna, task.id);
    await dispatchPending(new Date());
    const id = BigInt(task.id);
    expect(
      await prisma.notification.count({ where: { entityId: id } }),
    ).toBeGreaterThan(0);

    expect((await purge(asGabriel, task.id)).status).toBe(404);
    await deleteTask(asGabriel, task.id);
    expect((await purge(asGabriel, task.id)).status).toBe(200);

    expect(await prisma.task.count({ where: { id } })).toBe(0);
    expect(
      await prisma.comment.count({
        where: { entityType: "TASK", entityId: id },
      }),
    ).toBe(0);
    expect(
      await prisma.entityLink.count({
        where: { OR: [{ fromId: id }, { toId: id }] },
      }),
    ).toBe(0);
    expect(
      await prisma.entitySubscription.count({
        where: { entityType: "TASK", entityId: id },
      }),
    ).toBe(0);
    expect(
      await prisma.notification.count({
        where: { entityType: "TASK", entityId: id },
      }),
    ).toBe(0);
    expect(await prisma.reminder.count({ where: { taskId: id } })).toBe(0);
    const left = await prisma.activity.findMany({
      where: { entityType: "TASK", entityId: id },
      select: { action: true },
    });
    expect(left.map((row) => row.action)).toEqual(["task.purged"]);
    expect((await restore(asGabriel, task.id)).status).toBe(404);
    expect((await getTask(asGabriel, other.id)).status).toBe(200);
  });

  test("MCP lists the trash as REST does, restores, and purges only with confirm", async () => {
    const { asGabriel, task } = await scene();
    await deleteTask(asGabriel, task.id);
    const key = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "agente",
      scopes: ["read", "write"],
    });
    const listed = await toolData<{ data: Trashed[] }>(
      key.token,
      "tasks_trash",
      {},
    );
    expect(listed.data).toEqual((await trash(asGabriel)).data);
    const restored = await toolData<{ task: { id: string }; restored: true }>(
      key.token,
      "task_restore",
      { taskId: task.id },
    );
    expect(restored.task.id).toBe(task.id);
    expect(restored.restored).toBe(true);
    await deleteTask(asGabriel, task.id);
    expect(
      (await toolError(key.token, "task_purge", { taskId: task.id })).code,
    ).toBe("confirmation_required");
    await toolData(key.token, "task_purge", { taskId: task.id, confirm: true });
    expect(await prisma.task.count({ where: { id: BigInt(task.id) } })).toBe(0);
  });

  test("the planner's pass purges what was deleted more than 30 days ago and keeps what was deleted 29 days ago", async () => {
    const { asGabriel, project } = await scene();
    const old = await createTask(asGabriel, {
      projectId: project.id,
      title: "31 dias",
    });
    const recent = await createTask(asGabriel, {
      projectId: project.id,
      title: "29 dias",
    });
    await deleteTask(asGabriel, old.id);
    await deleteTask(asGabriel, recent.id);
    const now = new Date();
    await prisma.task.update({
      where: { id: BigInt(old.id) },
      data: { deletedAt: new Date(now.getTime() - 31 * DAY) },
    });
    await prisma.task.update({
      where: { id: BigInt(recent.id) },
      data: { deletedAt: new Date(now.getTime() - 29 * DAY) },
    });
    expect(await purgeExpiredTasks(now)).toBe(1);
    expect(await prisma.task.count({ where: { id: BigInt(old.id) } })).toBe(0);
    expect((await trash(asGabriel)).data.map((r) => r.id)).toEqual([recent.id]);
    expect((await restore(asGabriel, recent.id)).status).toBe(200);
  });

  // NOTE: Codex r8 on #431. One task whose purge throws is skipped; the rest of the batch still goes.
  test("a task whose purge fails does not hold back the other expired tasks", async () => {
    const { asGabriel, project } = await scene();
    const stuck = await createTask(asGabriel, {
      projectId: project.id,
      title: "trava",
    });
    const other = await createTask(asGabriel, {
      projectId: project.id,
      title: "segue",
    });
    await deleteTask(asGabriel, stuck.id);
    await deleteTask(asGabriel, other.id);
    const now = new Date();
    await prisma.task.updateMany({
      where: { id: { in: [BigInt(stuck.id), BigInt(other.id)] } },
      data: { deletedAt: new Date(now.getTime() - 31 * DAY) },
    });
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION r8_refuse_purge() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'refused for the test'; END $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER r8_refuse_purge BEFORE DELETE ON tasks FOR EACH ROW WHEN (OLD.id = ${BigInt(stuck.id)}) EXECUTE FUNCTION r8_refuse_purge()`,
    );
    try {
      expect(await purgeExpiredTasks(now)).toBe(1);
    } finally {
      await prisma.$executeRawUnsafe(
        "DROP TRIGGER IF EXISTS r8_refuse_purge ON tasks",
      );
      await prisma.$executeRawUnsafe(
        "DROP FUNCTION IF EXISTS r8_refuse_purge()",
      );
    }
    expect(await prisma.task.count({ where: { id: BigInt(other.id) } })).toBe(
      0,
    );
    expect(await prisma.task.count({ where: { id: BigInt(stuck.id) } })).toBe(
      1,
    );
    expect(await purgeExpiredTasks(now)).toBe(1);
  });

  test("a task already in the trash when the purge shipped waits until its own date", async () => {
    const { asGabriel, task } = await scene();
    await deleteTask(asGabriel, task.id);
    const now = new Date();
    await prisma.task.update({
      where: { id: BigInt(task.id) },
      data: {
        deletedAt: new Date(now.getTime() - 90 * DAY),
        purgeNotBefore: new Date(now.getTime() + 10 * DAY),
      },
    });
    expect(await purgeExpiredTasks(now)).toBe(0);
    const row = (await trash(asGabriel)).data[0] as Trashed;
    expect(new Date(row.purgeAt).getTime()).toBe(now.getTime() + 10 * DAY);
    expect(await purgeExpiredTasks(new Date(now.getTime() + 11 * DAY))).toBe(1);
  });

  // NOTE: Codex r1 on #431. A reminder's notification has no activity; the purge takes it too.
  test("the purge takes a notification of the task that came from no activity, a reminder's", async () => {
    const { asGabriel, lucas, task } = await scene();
    await prisma.notification.create({
      data: {
        orgId: 1n,
        userId: lucas.id,
        channel: "WEB",
        kind: "reminder",
        dedupeKey: `test:reminder:${task.id}`,
        entityType: "TASK",
        entityId: BigInt(task.id),
        payload: {},
        sentAt: new Date(),
      },
    });
    await deleteTask(asGabriel, task.id);
    expect((await purge(asGabriel, task.id)).status).toBe(200);
    expect(
      await prisma.notification.count({
        where: { dedupeKey: `test:reminder:${task.id}` },
      }),
    ).toBe(0);
  });

  test("a replay of task_restore under a key that cannot see the task is not_found, not the recorded task", async () => {
    const { asGabriel, asAdmin } = await scene();
    const secret = await createProject(asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    const task = await createTask(asGabriel, {
      projectId: secret.id,
      title: "Só meu",
    });
    await deleteTask(asGabriel, task.id);
    const wide = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "largo",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    const narrow = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "estreito",
      scopes: ["read", "write"],
    });
    const args = { taskId: task.id, idempotencyKey: "restore-387" };
    await toolData(wide.token, "task_restore", args);
    expect((await toolError(narrow.token, "task_restore", args)).code).toBe(
      "not_found",
    );
  });

  test("a restore waiting on the project's delete sees the project deleted and goes to the personal project", async () => {
    const { asGabriel, task, project } = await scene();
    await deleteTask(asGabriel, task.id);
    const hold = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${BigInt(project.id)} FOR UPDATE`;
      await tx.project.update({
        where: { id: BigInt(project.id) },
        data: { deletedAt: new Date() },
      });
    });
    await hold.held;
    const restoring = restore(asGabriel, task.id);
    await waitForLockWaiters(1);
    hold.release();
    await hold.done;
    const back = await okJson<Task>(await restoring);
    expect(back.projectId).toBe(await inboxOf(asGabriel));
  });

  test("the planner's purge is published like one by hand, so an open trash rereads", async () => {
    const { asGabriel, task } = await scene();
    await deleteTask(asGabriel, task.id);
    const now = new Date();
    await prisma.task.update({
      where: { id: BigInt(task.id) },
      data: { deletedAt: new Date(now.getTime() - 31 * DAY) },
    });
    const events: Array<{ type: string; taskId?: string; action?: string }> =
      [];
    setPublisher((_topic, data) => {
      events.push(JSON.parse(data));
    });
    try {
      expect(await purgeExpiredTasks(now)).toBe(1);
    } finally {
      setPublisher(() => undefined);
    }
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tasks.changed",
        taskId: task.id,
        action: "purged",
      }),
    );
  });

  // NOTE: Codex r2 on #431. A purge whose answer was lost is retried with the same key and gets the
  // recorded success, though the task row is gone.
  test("a retry of task_purge with the same idempotency key replays the success", async () => {
    const { asGabriel, task } = await scene();
    await deleteTask(asGabriel, task.id);
    const key = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "agente",
      scopes: ["read", "write"],
    });
    const args = { taskId: task.id, confirm: true, idempotencyKey: "purge-1" };
    await toolData(key.token, "task_purge", args);
    expect(
      await toolData<Record<string, unknown>>(key.token, "task_purge", args),
    ).toEqual({
      before: null,
      after: null,
    });
    expect(
      (
        await toolError(key.token, "task_purge", {
          taskId: task.id,
          confirm: true,
        })
      ).code,
    ).toBe("not_found");
  });

  test("the purge takes the activities of a link removed before it", async () => {
    const { asGabriel, task, project } = await scene();
    const other = await createTask(asGabriel, {
      projectId: project.id,
      title: "Outra",
    });
    const link = await okJson<{ id: string }>(
      await postLink(asGabriel, task.id, {
        toTaskId: other.id,
        kind: "RELATED",
      }),
      201,
    );
    expect((await deleteLink(asGabriel, task.id, link.id)).status).toBe(200);
    await deleteTask(asGabriel, task.id);
    expect((await purge(asGabriel, task.id)).status).toBe(200);
    const left = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM activities
      WHERE entity_type = 'LINK'
        AND (meta->>'fromId' = ${task.id} OR meta->>'toId' = ${task.id})
    `;
    expect(left[0]?.n).toBe(0n);
  });

  test("a restore takes turns with a structural project write", async () => {
    const { asGabriel, task } = await scene();
    await deleteTask(asGabriel, task.id);
    const hold = holdTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_TREE_LOCK_KEY}::bigint)`;
    });
    await hold.held;
    let settled = false;
    const restoring = restore(asGabriel, task.id).then((res) => {
      settled = true;
      return res;
    });
    await Promise.race([
      restoring,
      waitForLockWaiters(1, 3_000).catch(() => undefined),
    ]);
    const waited = !settled;
    hold.release();
    await hold.done;
    expect((await restoring).status).toBe(200);
    expect(waited).toBe(true);
  });

  // NOTE: Codex r3 on #431. The REST purge authorizes before its ledger, as MCP's does: a narrower key
  // replaying a wider key's purge of a private task is a 404, not the recorded success.
  test("a REST purge replayed under a key that cannot see the task is a 404, not the recorded success", async () => {
    const { asGabriel, asAdmin } = await scene();
    const secret = await createProject(asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    const task = await createTask(asGabriel, {
      projectId: secret.id,
      title: "Só meu",
    });
    await deleteTask(asGabriel, task.id);
    const wide = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "largo",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    const narrow = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "estreito",
      scopes: ["read", "write"],
    });
    const headers = (token: string) => ({
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": "purge-rest-387",
    });
    expect((await purge(headers(wide.token), task.id)).status).toBe(200);
    expect((await purge(headers(narrow.token), task.id)).status).toBe(404);
    expect((await purge(headers(wide.token), task.id)).status).toBe(200);
  });

  // NOTE: Codex r3 on #431. The purge deletes the task's `task.moved` and `task.deleted`, which named
  // who saw it before; its own line inherits them, so a reader who cached the task in its public
  // project and never polled since hears of the purge.
  test("a reader who saw the task before it moved into a private project hears of its purge", async () => {
    const { asGabriel, asLucas, task } = await scene();
    const secret = await createProject(asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    expect((await moveTask(asGabriel, task.id, secret.id)).status).toBe(200);
    await deleteTask(asGabriel, task.id);
    expect((await purge(asGabriel, task.id)).status).toBe(200);
    await ageChanges();
    const lines = (await changesFor(asLucas)).filter(
      (row) => row.entityType === "TASK" && row.entityId === task.id,
    );
    expect(lines.map((row) => row.action)).toContain("task.purged");
  });

  // NOTE: Codex r3 on #431. With the row gone the purge is judged by the project it recorded: an admin
  // key that sees a private project it is not a member of reads the purge in `/changes`.
  test("an admin key reads the purge of a private project's task in the feed", async () => {
    const { asGabriel, asAdmin, asLucas } = await scene();
    const secret = await createProject(asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    const task = await createTask(asGabriel, {
      projectId: secret.id,
      title: "Só meu",
    });
    await deleteTask(asGabriel, task.id);
    expect((await purge(asGabriel, task.id)).status).toBe(200);
    const key = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "feed",
      scopes: ["read", "admin"],
      expiresAt: new Date(Date.now() + DAY).toISOString(),
    });
    await ageChanges();
    const purged = (
      await changesFor({ Authorization: `Bearer ${key.token}` } as never)
    ).filter((row) => row.action === "task.purged");
    expect(purged.map((row) => row.entityId)).toEqual([task.id]);
    expect(
      (await changesFor(asLucas)).filter((row) => row.action === "task.purged"),
    ).toEqual([]);
  });

  test("restoring a task that is not in the trash answers it as it is", async () => {
    const { asGabriel, task } = await scene();
    const res = await restore(asGabriel, task.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Task).id).toBe(task.id);
    expect(await taskActivities(task.id, "task.restored")).toHaveLength(0);
  });
});
