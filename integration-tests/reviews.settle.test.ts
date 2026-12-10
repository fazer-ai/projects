import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  isolatePlanners,
  runPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { registerReviewJobs } from "@/api/features/tasks/reviews/reviews.jobs";
import {
  cancelReview as cancelReviewIn,
  sweepReviews,
} from "@/api/features/tasks/reviews/reviews.service";
import type { TaskActor } from "@/api/features/tasks/tasks/tasks.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { holdTransaction, waitForLockWaiters } from "./helpers/collaboration";
import { api, json } from "./helpers/principals";
import {
  approveReview,
  cancelReview,
  dispatch,
  inReview,
  type ReviewTask,
  requestChanges,
  requestReview,
  reviewActivities,
  reviewEnded,
  reviewNotificationsOf,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  completeTask,
  createProject,
  createTask,
  listStatuses,
  okJson,
  patchTask,
  readTask,
  reorderTasks,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#260, Codex r1 on #262, and the audit after access became inherited
// (fazer-ai/projects#204). What ends a request without an answer, wherever it comes from: a write
// that closes a task outside the task routes, a sweep racing an answer, and every way an approver
// stops seeing a task now that a project's audience follows the tree above it.

type Scene = Awaited<ReturnType<typeof scene>>;

const actorFor = (user: { id: bigint }): TaskActor => ({
  viewer: { userId: user.id, visibleAs: user.id, isAdmin: false, orgId: 1n },
  via: "WEB",
  kind: "HUMAN",
  timezone: "America/Sao_Paulo",
});

async function sweep() {
  const restore = isolatePlanners();
  try {
    registerReviewJobs();
    expect((await runPlanner()).ran).toBe(true);
  } finally {
    restore();
  }
}

const actions = async (taskId: string) =>
  (await reviewActivities(taskId)).map((activity) => activity.action);

const outcomes = async (taskId: string) =>
  (
    await prisma.taskWait.findMany({
      where: { taskId: BigInt(taskId) },
      orderBy: { id: "asc" },
      select: { outcome: true },
    })
  ).map((wait) => wait.outcome);

const events = async (userId: bigint) =>
  (await reviewNotificationsOf(userId)).map(
    (row) => `${row.kind}:${row.event}`,
  );

const patchProject = (
  headers: Record<string, string>,
  id: string,
  body: unknown,
) => json(`/api/v1/projects/${id}`, "PATCH", body, headers);

// NOTE: the request is gone because the approver stopped seeing the task, and whoever asked hears.
async function expectAccessLost(ctx: Scene, taskId: string) {
  expect(await reviewOf(ctx.asLucas, taskId)).toBeNull();
  expect(await outcomes(taskId)).toEqual(["ACCESS_LOST"]);
  const last = (await reviewActivities(taskId)).at(-1);
  expect(last).toMatchObject({ action: "review.cleared", actorId: null });
  expect(last?.meta).toMatchObject({ reason: "access_lost" });
  await dispatch();
  expect(await events(ctx.lucas.id)).toContain("review:access_lost");
  expect(await events(ctx.ana.id)).not.toContain("review:access_lost");
}

// NOTE: Lucas owns a private branch and Ana, the approver, is let in at one point of it.
async function branch(
  ctx: Scene,
  shape: {
    parent: Record<string, unknown>;
    child: Record<string, unknown>;
  },
) {
  const parent = await createProject(ctx.asLucas, {
    title: "Cliente",
    ...shape.parent,
  });
  const child = await createProject(ctx.asLucas, {
    title: "Fase 1",
    parentId: parent.id,
    ...shape.child,
  });
  const task = await createTask(ctx.asLucas, {
    projectId: child.id,
    title: "Proposta",
    assigneeIds: [ctx.lucas.id.toString()],
  });
  return { parent, child, task };
}

describeIntegration("review requests: what ends one without an answer", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });
  afterAll(resetTaskFixtures);

  // NOTE: Codex r1 on #262 (P1). Approving completes the task, which re-plans its reminders under
  // the status row. An activity of the approval inserted before that wait would sit uncommitted
  // while a later write's activity commits past it, and a `/changes` reader would skip it for good
  // (docs/api.md). Every activity of the approval is inserted after the wait.
  test("an approval writes its activities after the status lock, so no later activity commits ahead of them", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx, { dueAt: "2030-12-01T10:00:00-03:00" });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/reminders`,
          "POST",
          { relativeTo: "DUE", relativeSeconds: -3600 },
          ctx.asLucas,
        )
      ).status,
    ).toBe(201);
    const other = await taskOfLucas(ctx, { title: "Outra" });
    await inReview(ctx, task);
    const before = await prisma.activity.aggregate({ _max: { id: true } });
    const holder = holdTransaction(
      (tx) => tx.$queryRaw`SELECT id FROM task_statuses FOR UPDATE`,
    );
    await holder.held;
    const approved = approveReview(ctx.asGabriel, task.id);
    await waitForLockWaiters(1);
    const outside = await prisma.activity.create({
      data: {
        orgId: 1n,
        entityType: "TASK",
        entityId: BigInt(other.id),
        actorId: ctx.lucas.id,
        actorVia: "WEB",
        action: "task.updated",
      },
      select: { id: true },
    });
    holder.release();
    await holder.done;
    expect((await approved).status).toBe(200);
    const mine = await prisma.activity.findMany({
      where: {
        entityType: "TASK",
        entityId: BigInt(task.id),
        id: { gt: before._max.id ?? 0n },
      },
      orderBy: { id: "asc" },
      select: { id: true, action: true },
    });
    expect(mine.map((activity) => activity.action)).toEqual([
      "review.approved",
      "task.completed",
    ]);
    for (const activity of mine) {
      expect(activity.id).toBeGreaterThan(outside.id);
    }
  });

  // NOTE: Codex r1 on #262 (P2). The sweep reads a request as open, and before it writes, whoever
  // asked cancels. The sweep waits for the task's lock and then finds nothing to end: the
  // cancellation stands, and no second activity says otherwise.
  test("a sweep that loses the race to a cancellation leaves the cancellation as it is", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    const cancelling = holdTransaction((tx) =>
      cancelReviewIn(BigInt(task.id), actorFor(ctx.lucas), tx),
    );
    await cancelling.held;
    const swept = sweep();
    await waitForLockWaiters(1);
    cancelling.release();
    await cancelling.done;
    await swept;
    expect(await outcomes(task.id)).toEqual(["CANCELED"]);
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.canceled",
    ]);
  });

  // NOTE: the order of the locks is the task and then the request, for the sweep as for an answer.
  // A sweep that took the request first would hold it while waiting for the task, and an answer
  // holding the task would wait for the request: a deadlock, which costs one of them its write.
  test("a sweep waits for the task before it touches the request, so an answer already holding the task goes through", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    let hold!: () => void;
    const held = new Promise<void>((resolve) => {
      hold = resolve;
    });
    let go!: () => void;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    const answering = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${BigInt(task.id)} FOR UPDATE`;
        hold();
        await released;
        await cancelReviewIn(BigInt(task.id), actorFor(ctx.lucas), tx);
      },
      { timeout: 20_000 },
    );
    await held;
    const swept = sweep();
    await waitForLockWaiters(1);
    go();
    await answering;
    await swept;
    expect(await outcomes(task.id)).toEqual(["CANCELED"]);
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.canceled",
    ]);
  });

  // NOTE: Codex r6 on #262 (P2). The sweep waits for a task, so it must hold nothing while it
  // does: holding task A and waiting for B, in id order or any other, closes a cycle with locks
  // that are not tasks (a reorder holds the project's order lock and waits for A; a move holds B
  // and waits for that lock in `reserveSortOrders`; the sweep waits for B). Each task is its own
  // transaction: while the sweep waits for B, A is already committed, free and published.
  test("while the sweep waits for one task it holds no other: the ones before it are already settled and free", async () => {
    const ctx = await scene();
    const first = await taskOfLucas(ctx, { title: "A" });
    const second = await taskOfLucas(ctx, { title: "B" });
    const third = await taskOfLucas(ctx, { title: "C" });
    expect(BigInt(first.id) < BigInt(second.id)).toBe(true);
    for (const task of [first, second, third]) await inReview(ctx, task);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    let hold!: () => void;
    const held = new Promise<void>((resolve) => {
      hold = resolve;
    });
    let go!: () => void;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    // NOTE: someone holds B, as a move waiting for the project's order lock would.
    const holding = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${BigInt(second.id)} FOR UPDATE`;
        hold();
        await released;
      },
      { timeout: 20_000 },
    );
    await held;
    const published: Array<{ type: string; taskId: string }> = [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      const swept = sweep();
      await waitForLockWaiters(1);
      // NOTE: what a reorder holding the order lock would ask for next: A, without waiting.
      const free = await prisma.$queryRaw<Array<{ id: bigint }>>`
        SELECT id FROM tasks WHERE id = ${BigInt(first.id)} FOR UPDATE NOWAIT
      `;
      expect(free).toHaveLength(1);
      expect(await outcomes(first.id)).toEqual(["ACCESS_LOST"]);
      expect(await outcomes(second.id)).toEqual([null]);
      expect(
        published
          .filter((event) => event.type === "tasks.changed")
          .map((event) => event.taskId),
      ).toEqual([first.id]);
      go();
      await holding;
      await swept;
    } finally {
      setPublisher(() => undefined);
    }
    expect(await outcomes(second.id)).toEqual(["ACCESS_LOST"]);
    expect(await outcomes(third.id)).toEqual(["ACCESS_LOST"]);
  });

  // NOTE: each task being its own transaction, one that cannot be settled does not take the others
  // with it: it is logged, left for the next pass, and the sweep answers how many it ended.
  test("a task the sweep cannot settle is left for the next pass, and the others are settled", async () => {
    const ctx = await scene();
    const first = await taskOfLucas(ctx, { title: "A" });
    const broken = await taskOfLucas(ctx, { title: "B" });
    const last = await taskOfLucas(ctx, { title: "C" });
    for (const task of [first, broken, last]) await inReview(ctx, task);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION refuse_one_wait() RETURNS trigger AS $$
      BEGIN
        IF NEW.task_id = ${BigInt(broken.id)} THEN RAISE EXCEPTION 'refused by the test'; END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql
    `);
    await prisma.$executeRawUnsafe(
      "CREATE TRIGGER refuse_one_wait BEFORE UPDATE ON task_waits FOR EACH ROW EXECUTE FUNCTION refuse_one_wait()",
    );
    try {
      expect(await sweepReviews()).toBe(2);
    } finally {
      await prisma.$executeRawUnsafe(
        "DROP TRIGGER refuse_one_wait ON task_waits",
      );
      await prisma.$executeRawUnsafe("DROP FUNCTION refuse_one_wait()");
    }
    expect(await outcomes(first.id)).toEqual(["ACCESS_LOST"]);
    expect(await outcomes(broken.id)).toEqual([null]);
    expect(await outcomes(last.id)).toEqual(["ACCESS_LOST"]);
    expect(await sweepReviews()).toBe(1);
    expect(await outcomes(broken.id)).toEqual(["ACCESS_LOST"]);
  });

  // NOTE: Codex r4 on #262 (P2). A task's `updatedAt` only goes forward: it is how a client tells
  // a read from an older one it still holds (`fresherTask`). The sweep's "now" is the planner's,
  // read before it waited for the task, so an edit that held the task meanwhile is newer than it;
  // stamped with that old hour, the task would read as older than the snapshot that still shows
  // the request, and every later read would lose to it.
  test("a sweep that waited behind a newer edit does not take the task's updatedAt back", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    let hold!: () => void;
    const held = new Promise<void>((resolve) => {
      hold = resolve;
    });
    let go!: () => void;
    const released = new Promise<void>((resolve) => {
      go = resolve;
    });
    let edited = new Date(0);
    const editing = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${BigInt(task.id)} FOR UPDATE`;
        hold();
        await released;
        // NOTE: well after the planner read its clock, as an edit that took a while would be.
        await new Promise((resolve) => setTimeout(resolve, 30));
        const row = await tx.task.update({
          where: { id: BigInt(task.id) },
          data: { title: "Editada enquanto a varredura esperava" },
          select: { updatedAt: true },
        });
        edited = row.updatedAt;
      },
      { timeout: 20_000 },
    );
    await held;
    const swept = sweep();
    await waitForLockWaiters(1);
    go();
    await editing;
    await swept;
    expect(await outcomes(task.id)).toEqual(["ACCESS_LOST"]);
    const after = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(task.id) },
      select: { updatedAt: true },
    });
    expect(after.updatedAt.getTime()).toBeGreaterThan(edited.getTime());
  });

  // NOTE: the class behind it: every write of a request moves the task's `updatedAt` forward from
  // wherever it is, whatever hour the write itself started with. The task here was last written
  // "a minute from now" (another replica's clock, or an edit that landed while this write waited).
  // An approval and a task write that closes the task are not here: they also write the task row
  // themselves, stamped by Prisma at the statement, which a clock a minute behind takes back
  // whatever this module does; with the lock held, that stamp is never older than the last write.
  test("every write that makes or ends a request leaves the task newer than it found it", async () => {
    const ctx = await scene();
    const doing = await statusNamed(ctx.asLucas, "Em progresso");
    const ahead = async (taskId: string) => {
      const updatedAt = new Date(Date.now() + 60_000);
      await prisma.$executeRaw`UPDATE tasks SET updated_at = ${updatedAt} WHERE id = ${BigInt(taskId)}`;
      return updatedAt.getTime();
    };
    const stamp = async (taskId: string) =>
      (
        await prisma.task.findUniqueOrThrow({
          where: { id: BigInt(taskId) },
          select: { updatedAt: true },
        })
      ).updatedAt.getTime();
    const writes: Array<[string, (id: string) => Promise<unknown>, boolean?]> =
      [
        [
          "request",
          (id) =>
            requestReview(ctx.asLucas, id, {
              approverId: ctx.gabriel.id.toString(),
            }),
          false,
        ],
        ["cancel", (id) => cancelReview(ctx.asLucas, id)],
        [
          "request changes",
          (id) => requestChanges(ctx.asGabriel, id, { comment: "Falta" }),
        ],
        [
          "the project closing to the approver",
          () =>
            patchProject(ctx.asGabriel, ctx.projectId, { access: "PRIVATE" }),
        ],
        [
          "the sweep",
          async (id) => {
            await prisma.$executeRaw`UPDATE tasks SET deleted_at = now() WHERE id = ${BigInt(id)}`;
            await sweep();
          },
        ],
        [
          "its status becoming a closing one",
          async () =>
            json(
              "/api/v1/statuses",
              "PUT",
              (await listStatuses(ctx.asAdmin)).map((status) => ({
                id: status.id,
                name: status.name,
                category: status.id === doing.id ? "CANCELED" : status.category,
                isDefault: status.isDefault,
              })),
              ctx.asAdmin,
            ),
        ],
      ];
    // NOTE: and the stamp is the hour of the write, not a step past the last one.
    const plain = await taskOfLucas(ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const asking = Date.now();
    await inReview(ctx, plain);
    expect(await stamp(plain.id)).toBeGreaterThanOrEqual(asking);
    for (const [name, write, asked = true] of writes) {
      const task = await taskOfLucas(ctx, { statusId: doing.id });
      if (asked) {
        await inReview(
          ctx,
          task,
          name.startsWith("the project") ? ctx.ana.id : ctx.gabriel.id,
        );
      }
      const before = await ahead(task.id);
      await write(task.id);
      expect(
        await prisma.taskWait.count({
          where: { taskId: BigInt(task.id), resolvedAt: null },
        }),
      ).toBe(asked ? 0 : 1);
      expect(`${name}: ${(await stamp(task.id)) > before}`).toBe(
        `${name}: true`,
      );
      // NOTE: the next case starts from a public project; the status case is the last one.
      await patchProject(ctx.asGabriel, ctx.projectId, { access: "PUBLIC" });
    }
  });

  // NOTE: Codex r1 on #262 (P2). A request ended in the background changes what the task reads as
  // and which lists hold it, so the tabs showing it are told, after the commit.
  test("a request the sweep ends publishes tasks.changed for its task", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    const published: Array<{ type: string; taskId: string; action: string }> =
      [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      await sweep();
    } finally {
      setPublisher(() => undefined);
    }
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    expect(
      published.filter(
        (event) => event.type === "tasks.changed" && event.taskId === task.id,
      ),
    ).toEqual([expect.objectContaining({ action: "updated" })]);
  });

  test("a request ended because its approver's agent was deactivated publishes tasks.changed too", async () => {
    const ctx = await scene();
    const created = await json(
      "/api/v1/agents",
      "POST",
      { handle: "gabriel-revisor", name: "Revisor" },
      ctx.asGabriel,
    );
    const agent = await okJson<{ id: string }>(created, 201);
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, BigInt(agent.id));
    await dispatch();
    expect(
      (
        await json(
          `/api/v1/agents/${agent.id}`,
          "PATCH",
          { deactivated: true },
          ctx.asGabriel,
        )
      ).status,
    ).toBe(200);
    const published: Array<{ type: string; taskId: string; action: string }> =
      [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      await dispatch();
    } finally {
      setPublisher(() => undefined);
    }
    expect(await outcomes(task.id)).toEqual(["ACCESS_LOST"]);
    expect(
      published.filter(
        (event) => event.type === "tasks.changed" && event.taskId === task.id,
      ),
    ).toHaveLength(1);
  });

  // NOTE: Codex r1 on #262 (P2). The last occurrence of a finite series records its completion and
  // closes the task without rolling. Completed by hand by the approver, that completion is the
  // approval, and the history says so like for any other occurrence.
  for (const way of ["complete", "patch", "reorder"] as const) {
    test(`the approver completing the last occurrence by hand (${way}) links the approval to its completion`, async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx, { dueAt: "2030-12-01" });
      expect(
        (
          await json(
            `/api/v1/tasks/${task.id}/recurrence`,
            "PUT",
            { spec: "FREQ=DAILY;COUNT=2" },
            ctx.asLucas,
          )
        ).status,
      ).toBe(200);
      expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
      await inReview(ctx, task);
      const done = await statusNamed(ctx.asGabriel, "Concluído");
      const res =
        way === "complete"
          ? await completeTask(ctx.asGabriel, task.id)
          : way === "patch"
            ? await patchTask(ctx.asGabriel, task.id, { statusId: done.id })
            : await reorderTasks(ctx.asGabriel, {
                ids: [task.id],
                statusId: done.id,
              });
      expect(res.status).toBe(200);
      const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
      expect(after.isOpen).toBe(false);
      expect(await outcomes(task.id)).toEqual(["APPROVED"]);
      const { data } = await okJson<{
        data: Array<{
          id: string;
          nextDueAt: string | null;
          review: { approver: { handle: string } } | null;
        }>;
      }>(
        await api(`/api/v1/tasks/${task.id}/completions`, {
          headers: ctx.asLucas,
        }),
      );
      const last = data.find((completion) => completion.nextDueAt === null);
      expect(last?.review?.approver.handle).toBe("gabriel");
      expect(
        data
          .filter((completion) => completion.review !== null)
          .map((completion) => completion.id),
      ).toEqual([last?.id as string]);
    });
  }

  // NOTE: the completion an approval is linked to is its own occurrence's. A recurring task whose
  // dates were cleared closes like a plain one and records none, so the approval is linked to
  // nothing, never to the completion of an occurrence that came before the request.
  test("an approval by hand that records no completion is not linked to an older occurrence's", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx, { dueAt: "2030-12-01" });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { spec: "daily" },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    expect(
      (await patchTask(ctx.asLucas, task.id, { dueAt: null, startAt: null }))
        .status,
    ).toBe(200);
    await inReview(ctx, task);
    expect((await completeTask(ctx.asGabriel, task.id)).status).toBe(200);
    expect(((await readTask(ctx.asLucas, task.id)) as ReviewTask).isOpen).toBe(
      false,
    );
    expect(await outcomes(task.id)).toEqual(["APPROVED"]);
    const { data } = await okJson<{
      data: Array<{ review: unknown }>;
    }>(
      await api(`/api/v1/tasks/${task.id}/completions`, {
        headers: ctx.asLucas,
      }),
    );
    expect(data).toHaveLength(1);
    expect(data[0]?.review).toBeNull();
  });

  // NOTE: Codex r1 on #262 (P2). `PUT /statuses` can turn a status in use into a CANCELED one,
  // which closes every task on it without a task write. Their requests end there, as when a task
  // is cancelled one by one.
  test("recategorizing a status in use to CANCELED ends the requests of the tasks on it", async () => {
    const ctx = await scene();
    const doing = await statusNamed(ctx.asLucas, "Em progresso");
    const task = await taskOfLucas(ctx, { statusId: doing.id });
    const other = await taskOfLucas(ctx, { title: "A fazer" });
    await inReview(ctx, task);
    await inReview(ctx, other);
    await dispatch();
    await prisma.notification.deleteMany();
    const statuses = (await listStatuses(ctx.asAdmin)).map((status) => ({
      id: status.id,
      name: status.name,
      category: status.id === doing.id ? "CANCELED" : status.category,
      isDefault: status.isDefault,
    }));
    await okJson(await json("/api/v1/statuses", "PUT", statuses, ctx.asAdmin));
    expect(await outcomes(task.id)).toEqual(["CLOSED"]);
    expect((await reviewActivities(task.id)).at(-1)?.meta).toMatchObject({
      reason: "closed",
    });
    expect((await reviewOf(ctx.asLucas, other.id))?.approver.handle).toBe(
      "gabriel",
    );
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(409);
    await dispatch();
    expect(await events(ctx.gabriel.id)).toEqual(["review:no_longer_needed"]);
  });

  // NOTE: the class behind that finding: a task closed or trashed by anything that is not a task
  // route (an import, a script, a status change the hook could not reach). The request cannot be
  // answered on a task that is not open, and the planner's next pass ends it.
  test("a task closed or trashed outside the task routes cannot be approved, and the sweep ends its request", async () => {
    const ctx = await scene();
    const cancelled = await statusNamed(ctx.asLucas, "Cancelado");
    const closed = await taskOfLucas(ctx, { title: "Fechada por fora" });
    const trashed = await taskOfLucas(ctx, { title: "Na lixeira por fora" });
    const done = await taskOfLucas(ctx, { title: "Concluída por fora" });
    for (const task of [closed, trashed, done]) await inReview(ctx, task);
    await prisma.task.update({
      where: { id: BigInt(closed.id) },
      data: { statusId: BigInt(cancelled.id) },
    });
    await prisma.task.update({
      where: { id: BigInt(trashed.id) },
      data: { deletedAt: new Date() },
    });
    await prisma.task.update({
      where: { id: BigInt(done.id) },
      data: { doneAt: new Date() },
    });
    expect((await approveReview(ctx.asGabriel, closed.id)).status).toBe(409);
    expect(
      (await requestChanges(ctx.asGabriel, closed.id, { comment: "Refazer" }))
        .status,
    ).toBe(409);
    // NOTE: the refused answer has the request ended by itself (Codex r12 on #262); the other two,
    // which nobody tried to answer, wait for the sweep.
    const [refused] = await prisma.taskWait.findMany({
      where: { taskId: BigInt(closed.id) },
      select: { id: true },
    });
    expect((await reviewEnded(String(refused?.id))).outcome).toBe("CLOSED");
    expect(await outcomes(trashed.id)).toEqual([null]);
    await sweep();
    expect(await outcomes(closed.id)).toEqual(["CLOSED"]);
    expect(await outcomes(trashed.id)).toEqual(["DELETED"]);
    expect(await outcomes(done.id)).toEqual(["COMPLETED"]);
  });

  // NOTE: Codex r2 on #262 (P1). A write that ends requests has other activities of its own (the
  // tasks a project's deletion trashes, the tasks a merge moves), and all of them are the last
  // statements of the transaction, not only the ones about the requests. The test makes the
  // settling wait on a request's row and commits an activity from outside meanwhile: none of the
  // write's own may have an id below it.
  for (const way of ["delete", "merge", "move", "privacy"] as const) {
    test(`a project ${way} that ends requests inserts every activity of its own after the settling, never before it`, async () => {
      const ctx = await scene();
      const { parent, task } = await branch(ctx, { parent: {}, child: {} });
      const top = await taskOfLucas(ctx, {
        projectId: parent.id,
        title: "No topo",
      });
      const hidden = await createProject(ctx.asLucas, {
        title: "Reservado",
        access: "PRIVATE",
      });
      const single = await createProject(ctx.asLucas, { title: "Avulso" });
      const lone = await taskOfLucas(ctx, {
        projectId: single.id,
        title: "Sozinha",
      });
      const subject = way === "delete" ? lone : top;
      await inReview(ctx, subject, ctx.ana.id);
      const wait = await prisma.taskWait.findFirstOrThrow({
        where: { taskId: BigInt(subject.id) },
        select: { id: true },
      });
      const before = await prisma.activity.aggregate({ _max: { id: true } });
      const holder = holdTransaction(
        (tx) =>
          tx.$queryRaw`SELECT id FROM task_waits WHERE id = ${wait.id} FOR UPDATE`,
      );
      await holder.held;
      const written =
        way === "delete"
          ? api(`/api/v1/projects/${single.id}`, {
              method: "DELETE",
              headers: ctx.asLucas,
            })
          : way === "merge"
            ? json(
                `/api/v1/projects/${parent.id}/merge`,
                "POST",
                { intoId: hidden.id },
                ctx.asLucas,
              )
            : way === "move"
              ? json(
                  `/api/v1/projects/${parent.id}/move`,
                  "POST",
                  { parentId: hidden.id },
                  ctx.asLucas,
                )
              : patchProject(ctx.asLucas, parent.id, { access: "PRIVATE" });
      await waitForLockWaiters(1);
      const outside = await prisma.activity.create({
        data: {
          orgId: 1n,
          entityType: "TASK",
          entityId: BigInt(task.id),
          actorId: ctx.lucas.id,
          actorVia: "WEB",
          action: "task.updated",
        },
        select: { id: true },
      });
      holder.release();
      await holder.done;
      expect((await written).status).toBeLessThan(300);
      const mine = await prisma.activity.findMany({
        where: { id: { gt: before._max.id ?? 0n, not: outside.id } },
        orderBy: { id: "asc" },
        select: { id: true, action: true },
      });
      expect(mine.map((activity) => activity.action)).toContain(
        "review.cleared",
      );
      expect(mine.length).toBeGreaterThan(1);
      expect(mine.filter((activity) => activity.id < outside.id)).toEqual([]);
    });
  }

  // NOTE: Codex r2 on #262 (P2). A write that already holds some tasks never waits for another
  // one to settle it: the sweep takes tasks in id order and waits, and a merge that holds a newer
  // task and waited for an older one the sweep holds would deadlock with it. The write takes only
  // the tasks nobody holds, and the sweep ends the rest.
  test("a merge and a sweep over the same requests both go through, whichever holds the older task", async () => {
    const ctx = await scene();
    const target = await createProject(ctx.asLucas, { title: "Destino" });
    const source = await createProject(ctx.asLucas, { title: "Origem" });
    const older = await taskOfLucas(ctx, {
      projectId: target.id,
      title: "Mais velha",
    });
    const newer = await taskOfLucas(ctx, {
      projectId: source.id,
      title: "Mais nova",
    });
    expect(BigInt(older.id)).toBeLessThan(BigInt(newer.id));
    await inReview(ctx, older, ctx.ana.id);
    await inReview(ctx, newer, ctx.ana.id);
    await prisma.user.update({
      where: { id: ctx.ana.id },
      data: { deactivatedAt: new Date() },
    });
    const wait = await prisma.taskWait.findFirstOrThrow({
      where: { taskId: BigInt(older.id) },
      select: { id: true },
    });
    // NOTE: the sweep holds the older task and waits on its request's row, held from here.
    const holder = holdTransaction(
      (tx) =>
        tx.$queryRaw`SELECT id FROM task_waits WHERE id = ${wait.id} FOR UPDATE`,
    );
    await holder.held;
    const swept = sweep();
    await waitForLockWaiters(1);
    const merged = json(
      `/api/v1/projects/${source.id}/merge`,
      "POST",
      { intoId: target.id },
      ctx.asLucas,
    );
    await Promise.race([merged, waitForLockWaiters(2)]);
    holder.release();
    await holder.done;
    expect((await merged).status).toBe(200);
    await swept;
    await sweep();
    expect(await outcomes(older.id)).toEqual(["ACCESS_LOST"]);
    expect(await outcomes(newer.id)).toEqual(["ACCESS_LOST"]);
  });

  // NOTE: Codex r2 on #262 (P2). The completion an approval by hand is linked to is the one that
  // very write recorded, named by its id, never found again by comparing timestamps: the two rows
  // are stamped by different transactions (and, on more than one server, by different clocks), so
  // a completion can carry an earlier instant than the request it answers. The test puts the
  // request's instant ahead of the clock to stand for that.
  test("an approval by hand is linked to the completion its own write recorded, whatever the two rows' timestamps say", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx, { dueAt: "2030-12-01" });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { spec: "daily" },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    await inReview(ctx, task);
    await prisma.taskWait.updateMany({
      where: { taskId: BigInt(task.id) },
      data: { createdAt: new Date(Date.now() + 3_600_000) },
    });
    expect((await completeTask(ctx.asGabriel, task.id)).status).toBe(200);
    expect(await outcomes(task.id)).toEqual(["APPROVED"]);
    const { data } = await okJson<{
      data: Array<{ review: { approver: { handle: string } } | null }>;
    }>(
      await api(`/api/v1/tasks/${task.id}/completions`, {
        headers: ctx.asLucas,
      }),
    );
    expect(data).toHaveLength(1);
    expect(data[0]?.review?.approver.handle).toBe("gabriel");
  });

  // NOTE: fazer-ai/projects#204. Who sees a project now follows the tree above it, so "the approver
  // sees the task" is asked of the whole access chain.
  test("an approver is accepted when they see the task through an ancestor, and refused when the branch is closed to them", async () => {
    const ctx = await scene();
    const inherited = await branch(ctx, {
      parent: { access: "PRIVATE", memberIds: [ctx.ana.id.toString()] },
      child: {},
    });
    expect(
      (
        await requestReview(ctx.asLucas, inherited.task.id, {
          approverId: ctx.ana.id.toString(),
        })
      ).status,
    ).toBe(201);
    const restricted = await branch(ctx, {
      parent: { access: "PRIVATE", memberIds: [ctx.ana.id.toString()] },
      child: { access: "RESTRICTED" },
    });
    const refused = await requestReview(ctx.asLucas, restricted.task.id, {
      approverId: ctx.ana.id.toString(),
    });
    expect(refused.status).toBe(422);
    expect(await reviewOf(ctx.asLucas, restricted.task.id)).toBeNull();
    const closed = await branch(ctx, {
      parent: { access: "PRIVATE" },
      child: {},
    });
    expect(
      (
        await requestReview(ctx.asLucas, closed.task.id, {
          approverId: ctx.ana.id.toString(),
        })
      ).status,
    ).toBe(422);
  });

  test("the parent becoming private ends the request on a task of a project that inherits from it", async () => {
    const ctx = await scene();
    const { parent, task } = await branch(ctx, { parent: {}, child: {} });
    await inReview(ctx, task, ctx.ana.id);
    expect(
      (await patchProject(ctx.asLucas, parent.id, { access: "PRIVATE" }))
        .status,
    ).toBe(200);
    await expectAccessLost(ctx, task.id);
  });

  test("the approver leaving the parent's members ends the request on a task below it", async () => {
    const ctx = await scene();
    const { parent, task } = await branch(ctx, {
      parent: { access: "PRIVATE", memberIds: [ctx.ana.id.toString()] },
      child: {},
    });
    await inReview(ctx, task, ctx.ana.id);
    expect(
      (
        await patchProject(ctx.asLucas, parent.id, {
          removeMemberIds: [ctx.ana.id.toString()],
        })
      ).status,
    ).toBe(200);
    await expectAccessLost(ctx, task.id);
  });

  test("the task's project becoming restricted ends the request of an approver who came from above", async () => {
    const ctx = await scene();
    const { child, task } = await branch(ctx, {
      parent: { access: "PRIVATE", memberIds: [ctx.ana.id.toString()] },
      child: {},
    });
    await inReview(ctx, task, ctx.ana.id);
    expect(
      (await patchProject(ctx.asLucas, child.id, { access: "RESTRICTED" }))
        .status,
    ).toBe(200);
    await expectAccessLost(ctx, task.id);
  });

  test("moving a project under a parent the approver does not see ends the requests below it, two levels down included", async () => {
    const ctx = await scene();
    const { parent, child, task } = await branch(ctx, {
      parent: {},
      child: {},
    });
    const top = await taskOfLucas(ctx, {
      projectId: parent.id,
      title: "No topo",
    });
    const hidden = await createProject(ctx.asLucas, {
      title: "Reservado",
      access: "PRIVATE",
    });
    await inReview(ctx, task, ctx.ana.id);
    await inReview(ctx, top, ctx.ana.id);
    expect(child.id).not.toBe(parent.id);
    expect(
      (
        await json(
          `/api/v1/projects/${parent.id}/move`,
          "POST",
          { parentId: hidden.id },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    expect(await outcomes(top.id)).toEqual(["ACCESS_LOST"]);
    await expectAccessLost(ctx, task.id);
  });

  test("merging a project into one the approver does not see ends the requests on its tasks and under its children", async () => {
    const ctx = await scene();
    const { parent, task } = await branch(ctx, { parent: {}, child: {} });
    const top = await taskOfLucas(ctx, {
      projectId: parent.id,
      title: "No topo",
    });
    const hidden = await createProject(ctx.asLucas, {
      title: "Reservado",
      access: "PRIVATE",
    });
    await inReview(ctx, task, ctx.ana.id);
    await inReview(ctx, top, ctx.ana.id);
    expect(
      (
        await json(
          `/api/v1/projects/${parent.id}/merge`,
          "POST",
          { intoId: hidden.id },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    expect(await outcomes(top.id)).toEqual(["ACCESS_LOST"]);
    await expectAccessLost(ctx, task.id);
  });

  test("a change above that the approver survives leaves the request alone", async () => {
    const ctx = await scene();
    const { parent, task } = await branch(ctx, {
      parent: { access: "PRIVATE", memberIds: [ctx.ana.id.toString()] },
      child: { memberIds: [ctx.ana.id.toString()] },
    });
    await inReview(ctx, task, ctx.ana.id);
    expect(
      (
        await patchProject(ctx.asLucas, parent.id, {
          removeMemberIds: [ctx.ana.id.toString()],
        })
      ).status,
    ).toBe(200);
    expect((await reviewOf(ctx.asLucas, task.id))?.approver.handle).toBe("ana");
    expect(await outcomes(task.id)).toEqual([null]);
  });

  // NOTE: access changed where no project write ran (the rows written directly): the sweep reads
  // the chain as it is now.
  test("the sweep ends a request whose approver lost an ancestor with no write to hook", async () => {
    const ctx = await scene();
    const { parent, task } = await branch(ctx, {
      parent: { access: "PRIVATE", memberIds: [ctx.ana.id.toString()] },
      child: {},
    });
    await inReview(ctx, task, ctx.ana.id);
    await prisma.projectMember.deleteMany({
      where: { projectId: BigInt(parent.id), userId: ctx.ana.id },
    });
    expect((await reviewOf(ctx.asLucas, task.id))?.approver.handle).toBe("ana");
    await sweep();
    await expectAccessLost(ctx, task.id);
  });
});
