import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import { addReminder } from "@/api/features/tasks/reminders/reminders.service";
import {
  defaultWorkflowId,
  replaceStatuses,
} from "@/api/features/tasks/statuses/statuses.service";
import type { TaskActor } from "@/api/features/tasks/tasks/tasks.service";
import { registerAppJobs } from "@/api/jobs";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { restoreClock, setClock } from "./helpers/clock";
import {
  holdTransaction,
  people,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import { json } from "./helpers/principals";
import {
  createProject,
  createTask,
  listStatuses,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
} from "./helpers/tasks";

// NOTE: Codex r3 on fazer-ai/projects#92: replacing the status list can move a status across the
// open/closed line (CANCELED to TODO, and back), which reopens or closes every task on it without a
// task write, the path that re-plans reminders. The replacement re-plans them itself.

describeIntegration("reminders and the status list", () => {
  // The hooks live inside the block, so a run with no test database skips them with the tests
  // instead of failing on the database they cannot reach.
  beforeAll(async () => {
    registerAppJobs();
    await snapshotSeedStatuses();
  });
  beforeEach(resetTaskFixtures);
  afterEach(restoreClock);
  afterAll(resetTaskFixtures);
  // NOTE: the reminder that fires below leaves its job DONE, and a DONE job for the same key is never
  // revived: without this, a later run of the file found no job to schedule.
  cleanJobsBetweenTests();

  test("a status moved from CANCELED to TODO schedules its tasks' reminders, and moving it back cancels them", async () => {
    setClock(new Date("2026-11-20T12:00:00Z"));
    const { asLucas, asAdmin } = await people();
    const task = await createTask(asLucas, {
      title: "Pausada",
      dueAt: "2026-12-01T10:00:00-03:00",
    });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/reminders`,
          "POST",
          { relativeTo: "DUE", relativeSeconds: -3600 },
          asLucas,
        )
      ).status,
    ).toBe(201);
    const cancelled = await statusNamed(asLucas, "Cancelado");
    expect(
      (await patchTask(asLucas, task.id, { statusId: cancelled.id })).status,
    ).toBe(200);
    const jobs = async () =>
      (
        await prisma.job.findMany({
          where: { kind: "reminder_fire", status: "PENDING" },
          select: { runAt: true },
        })
      ).map((job) => job.runAt.toISOString());
    expect(await jobs()).toEqual([]);

    const recategorize = async (category: "TODO" | "CANCELED") => {
      const list = (await listStatuses(asAdmin)).map((status) => ({
        id: status.id,
        name: status.name,
        category: status.id === cancelled.id ? category : status.category,
        isDefault: status.isDefault,
      }));
      await okJson(await json("/api/v1/statuses", "PUT", list, asAdmin));
    };
    await recategorize("TODO");
    expect(await jobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
    await recategorize("CANCELED");
    expect(await jobs()).toEqual([]);
  });

  // NOTE: Codex r1 on fazer-ai/projects#578: a merge into a project whose workflow has no CANCELED
  // status reopens the cancelled tasks it moves, outside `inTransaction`, and re-plans them itself.
  test("a cancelled task merged into a workflow without CANCELED reopens with its reminder scheduled", async () => {
    setClock(new Date("2026-11-20T12:00:00Z"));
    const { asLucas } = await people();
    const source = await createProject(asLucas, { title: "Origem" });
    const target = await createProject(asLucas, { title: "Destino" });
    const workflow = await prisma.taskWorkflow.create({
      data: {
        orgId: 1n,
        name: "Sem cancelado",
        statuses: {
          create: [
            {
              name: "A fazer",
              category: "TODO",
              isDefault: true,
              sortOrder: 1024,
            },
            { name: "Feito", category: "DONE", sortOrder: 2048 },
          ],
        },
      },
    });
    await prisma.project.update({
      where: { id: BigInt(target.id) },
      data: { workflowId: workflow.id },
    });
    const cancelled = await statusNamed(asLucas, "Cancelado");
    const task = await createTask(asLucas, {
      title: "Pausada",
      projectId: source.id,
      statusId: cancelled.id,
      dueAt: "2026-12-01T10:00:00-03:00",
    });
    await okJson(
      await json(
        `/api/v1/tasks/${task.id}/reminders`,
        "POST",
        { relativeTo: "DUE", relativeSeconds: -3600 },
        asLucas,
      ),
      201,
    );
    expect(await pendingJobs()).toEqual([]);
    await okJson(
      await json(
        `/api/v1/projects/${source.id}/merge`,
        "POST",
        { intoId: target.id },
        asLucas,
      ),
    );
    expect(await pendingJobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
  });

  // NOTE: Codex r15 on fazer-ai/projects#92: a recategorization and a write that plans a reminder,
  // interleaved. Each case holds one transaction open after its own write and starts the other; the
  // second either blocks on the first's lock or, without the lock, runs to the end on the old
  // category, which is what the race looks like. Either way the first is then let go, and the open
  // task must end with its reminder's job.
  const actorFor = (user: { id: bigint }, isAdmin: boolean): TaskActor => ({
    viewer: { userId: user.id, visibleAs: user.id, isAdmin, orgId: 1n },
    via: "WEB",
    kind: "HUMAN",
    timezone: "America/Sao_Paulo",
  });
  const pendingJobs = async () =>
    (
      await prisma.job.findMany({
        where: { kind: "reminder_fire", status: "PENDING" },
        select: { runAt: true },
      })
    ).map((job) => job.runAt.toISOString());

  async function onCancelled() {
    setClock(new Date("2026-11-20T12:00:00Z"));
    const who = await people();
    const cancelled = await statusNamed(who.asLucas, "Cancelado");
    const task = await createTask(who.asLucas, {
      title: "Pausada",
      dueAt: "2026-12-01T10:00:00-03:00",
    });
    const reopened = (await listStatuses(who.asAdmin)).map((status) => ({
      id: BigInt(status.id),
      name: status.name,
      category: status.id === cancelled.id ? "TODO" : status.category,
      isDefault: status.isDefault,
    })) as Parameters<typeof replaceStatuses>[1];
    return { ...who, cancelled, task, reopened };
  }

  test("a reminder added while a recategorization to TODO is open gets its job", async () => {
    const { asLucas, admin, cancelled, task, reopened } = await onCancelled();
    expect(
      (await patchTask(asLucas, task.id, { statusId: cancelled.id })).status,
    ).toBe(200);
    const recategorization = holdTransaction(async (tx) =>
      replaceStatuses(
        await inOrganization(1n, () => defaultWorkflowId(1n, tx)),
        reopened,
        actorFor(admin, true),
        tx,
      ),
    );
    await recategorization.held;
    const added = json(
      `/api/v1/tasks/${task.id}/reminders`,
      "POST",
      { relativeTo: "DUE", relativeSeconds: -3600 },
      asLucas,
    );
    await Promise.race([added, waitForLockWaiters(1)]);
    recategorization.release();
    await recategorization.done;
    expect((await added).status).toBe(201);
    expect(await pendingJobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
  });

  test("a recategorization to TODO started while a reminder is being added schedules it", async () => {
    const { asLucas, asAdmin, lucas, cancelled, task, reopened } =
      await onCancelled();
    expect(
      (await patchTask(asLucas, task.id, { statusId: cancelled.id })).status,
    ).toBe(200);
    const adding = holdTransaction((tx) =>
      addReminder(
        BigInt(task.id),
        { relativeTo: "DUE", relativeSeconds: -3600 },
        actorFor(lucas, false),
        tx,
        new Date("2026-11-20T12:00:00Z"),
      ),
    );
    await adding.held;
    const recategorized = json(
      "/api/v1/statuses",
      "PUT",
      reopened.map((status) => ({ ...status, id: status.id?.toString() })),
      asAdmin,
    );
    await Promise.race([recategorized, waitForLockWaiters(1)]);
    adding.release();
    await adding.done;
    expect((await recategorized).status).toBe(200);
    expect(await pendingJobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
  });

  test("a task moved onto a status while it is recategorized to TODO keeps its reminder's job", async () => {
    const { asLucas, admin, cancelled, task, reopened } = await onCancelled();
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/reminders`,
          "POST",
          { relativeTo: "DUE", relativeSeconds: -3600 },
          asLucas,
        )
      ).status,
    ).toBe(201);
    expect(await pendingJobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
    const recategorization = holdTransaction(async (tx) =>
      replaceStatuses(
        await inOrganization(1n, () => defaultWorkflowId(1n, tx)),
        reopened,
        actorFor(admin, true),
        tx,
      ),
    );
    await recategorization.held;
    const moved = patchTask(asLucas, task.id, { statusId: cancelled.id });
    await Promise.race([moved, waitForLockWaiters(1)]);
    recategorization.release();
    await recategorization.done;
    expect((await moved).status).toBe(200);
    expect(await pendingJobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
  });

  test("a task's due date moved while its status is recategorized to TODO gets the new date's job", async () => {
    const { asLucas, admin, cancelled, task, reopened } = await onCancelled();
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/reminders`,
          "POST",
          { relativeTo: "DUE", relativeSeconds: -3600 },
          asLucas,
        )
      ).status,
    ).toBe(201);
    expect(
      (await patchTask(asLucas, task.id, { statusId: cancelled.id })).status,
    ).toBe(200);
    expect(await pendingJobs()).toEqual([]);
    const recategorization = holdTransaction(async (tx) =>
      replaceStatuses(
        await inOrganization(1n, () => defaultWorkflowId(1n, tx)),
        reopened,
        actorFor(admin, true),
        tx,
      ),
    );
    await recategorization.held;
    const moved = patchTask(asLucas, task.id, {
      dueAt: "2026-12-05T10:00:00-03:00",
    });
    await Promise.race([moved, waitForLockWaiters(1)]);
    recategorization.release();
    await recategorization.done;
    expect((await moved).status).toBe(200);
    expect(await pendingJobs()).toEqual(["2026-12-05T12:00:00.000Z"]);
  });

  // NOTE: Codex r18 on fazer-ai/projects#92: re-planning a task's reminders takes its status row FOR
  // SHARE, which waits on a recategorization holding it. The write's activity is inserted after that
  // wait, never before: an id handed out before it would sit uncommitted while a later write's
  // activity commits past it, and a `/changes` reader whose cursor moved past that one skips it for
  // good once the wait outlasts the feed's two-second window (docs/api.md).
  test("a task write that re-plans reminders writes its activity after the status lock, so no later activity commits ahead of it", async () => {
    setClock(new Date("2026-11-20T12:00:00Z"));
    const { asLucas } = await people();
    const task = await createTask(asLucas, {
      title: "Com lembrete",
      dueAt: "2026-12-01T10:00:00-03:00",
    });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/reminders`,
          "POST",
          { relativeTo: "DUE", relativeSeconds: -3600 },
          asLucas,
        )
      ).status,
    ).toBe(201);
    const other = await createTask(asLucas, { title: "Sem lembrete" });
    const { statusId } = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(task.id) },
      select: { statusId: true },
    });
    const holder = holdTransaction(
      (tx) =>
        tx.$queryRaw`SELECT id FROM task_statuses WHERE id = ${statusId} FOR UPDATE`,
    );
    await holder.held;
    const renamed = patchTask(asLucas, task.id, { title: "Renomeada" });
    await waitForLockWaiters(1);
    expect(
      (await patchTask(asLucas, other.id, { title: "Também renomeada" }))
        .status,
    ).toBe(200);
    holder.release();
    await holder.done;
    expect((await renamed).status).toBe(200);
    const lastActivity = async (id: string) =>
      (
        await prisma.activity.findFirstOrThrow({
          where: { entityType: "TASK", entityId: BigInt(id) },
          orderBy: { id: "desc" },
          select: { id: true },
        })
      ).id;
    expect(await lastActivity(task.id)).toBeGreaterThan(
      await lastActivity(other.id),
    );
  });

  // NOTE: Codex r20 on fazer-ai/projects#92: a reminder that comes due while its task's status is
  // being recategorized from TODO to CANCELED read the old category (its locks on the task and the
  // reminder do not conflict with the status row's) and notified a task that closed with the
  // recategorization. It takes the status row FOR SHARE before reading the category.
  test("a reminder that fires while its task's status is recategorized to CANCELED waits for it and notifies nobody", async () => {
    const { asLucas, asAdmin, cancelled, task, reopened } = await onCancelled();
    await okJson(
      await json(
        "/api/v1/statuses",
        "PUT",
        reopened.map((status) => ({ ...status, id: status.id?.toString() })),
        asAdmin,
      ),
    );
    expect(
      (await patchTask(asLucas, task.id, { statusId: cancelled.id })).status,
    ).toBe(200);
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/reminders`,
          "POST",
          { relativeTo: "DUE", relativeSeconds: -3600 },
          asLucas,
        )
      ).status,
    ).toBe(201);
    expect(await pendingJobs()).toEqual(["2026-12-01T12:00:00.000Z"]);
    // NOTE: the recategorization's first statement, held open: the status row updated to CANCELED.
    // The whole `replaceStatuses` would also take the job's row to cancel it, and the queue skips a
    // locked row, so the reminder would never be claimed; the race is with a job already claimed.
    const recategorization = holdTransaction(
      (tx) =>
        tx.$executeRaw`UPDATE task_statuses SET category = 'CANCELED' WHERE id = ${BigInt(cancelled.id)}`,
    );
    await recategorization.held;
    const due = new Date("2026-12-01T12:01:00Z");
    setClock(due);
    const fired = runTickOnce({ now: due });
    await Promise.race([fired, waitForLockWaiters(1)]);
    recategorization.release();
    await recategorization.done;
    await fired;
    expect(
      await prisma.notification.count({ where: { kind: "reminder" } }),
    ).toBe(0);
  });
});
