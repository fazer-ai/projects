import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  isolatePlanners,
  runPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import {
  deleteProject,
  updateProject,
} from "@/api/features/tasks/projects/projects.service";
import { registerReviewJobs } from "@/api/features/tasks/reviews/reviews.jobs";
import {
  defaultWorkflowId,
  replaceStatuses,
} from "@/api/features/tasks/statuses/statuses.service";
import type { TaskActor } from "@/api/features/tasks/tasks/tasks.service";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import { createKeyByCookie, json } from "./helpers/principals";
import {
  approveReview,
  cancelReview,
  inReview,
  requestChanges,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  completeTask,
  createProject,
  createTask,
  deleteTask,
  listStatuses,
  moveTask,
  okJson,
  patchTask,
  reorderTasks,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#260, Codex r3 on #262. Whatever ends a review request tells the tabs
// showing its task, once it has committed: `tasks.changed` is what makes a row drop its "in
// review" mark and a panel drop its answer buttons. One case per caller of the table in
// docs/reviews.md, each checked the same way: the request is gone, and the event went out for it.

type Scene = Awaited<ReturnType<typeof scene>>;

interface Published {
  type: string;
  taskId?: string;
  action?: string;
}

// NOTE: what was published about the task while `run` ran, with the request already ended.
async function publishedFor(
  ctx: Scene,
  taskId: string,
  run: () => Promise<unknown>,
): Promise<Published[]> {
  const published: Array<Published & { topic: string }> = [];
  setPublisher((topic, data) => {
    published.push({ ...JSON.parse(data), topic });
  });
  try {
    await run();
  } finally {
    setPublisher(() => undefined);
  }
  expect(await reviewOf(ctx.asAdmin, taskId).catch(() => null)).toBeNull();
  expect(
    await prisma.taskWait.count({
      where: { taskId: BigInt(taskId), resolvedAt: null },
    }),
  ).toBe(0);
  return published.filter(
    (event) => event.type === "tasks.changed" && event.taskId === taskId,
  );
}

// NOTE: told once: a private project's event goes out on one topic per person who sees it, so
// "once" is one event per topic.
function once(published: Array<Published & { topic?: string }>) {
  expect(published.length).toBeGreaterThan(0);
  const topics = published.map((event) => event.topic);
  expect(new Set(topics).size).toBe(topics.length);
  expect(new Set(published.map((event) => event.action))).toEqual(
    new Set(["updated"]),
  );
}

const ok = async (response: Promise<Response> | Response, status = 200) =>
  expect((await response).status).toBe(status);

const actorFor = (user: { id: bigint }, isAdmin = false): TaskActor => ({
  viewer: { userId: user.id, visibleAs: user.id, isAdmin, orgId: 1n },
  via: "WEB",
  kind: "HUMAN",
  timezone: "America/Sao_Paulo",
});

// NOTE: a project of Lucas's that Ana, the approver, sees only while it stays open to everyone.
async function ownProject(ctx: Scene, body: Record<string, unknown> = {}) {
  const project = await createProject(ctx.asLucas, {
    title: "Cliente",
    ...body,
  });
  const task = await createTask(ctx.asLucas, {
    projectId: project.id,
    title: "Proposta",
    assigneeIds: [ctx.lucas.id.toString()],
  });
  await inReview(ctx, task, ctx.ana.id);
  return { project, task };
}

const cancelingStatuses = async (ctx: Scene, statusId: string) =>
  (await listStatuses(ctx.asAdmin)).map((status) => ({
    id: status.id,
    name: status.name,
    category: status.id === statusId ? "CANCELED" : status.category,
    isDefault: status.isDefault,
  }));

describeIntegration("review requests: every way one ends is published", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });
  afterAll(resetTaskFixtures);

  test("the answers and the cancellation", async () => {
    const ctx = await scene();
    for (const answer of [
      (id: string) => approveReview(ctx.asGabriel, id),
      (id: string) => requestChanges(ctx.asGabriel, id, { comment: "Falta" }),
      (id: string) => cancelReview(ctx.asLucas, id),
    ]) {
      const task = await taskOfLucas(ctx);
      await inReview(ctx, task);
      expect(
        (await publishedFor(ctx, task.id, () => ok(answer(task.id)))).length,
      ).toBeGreaterThan(0);
    }
    // NOTE: fazer-ai/projects#336. An approval that gives the task back completes nothing, and is
    // still announced, once: the task drops its mark and stays open.
    const returned = await taskOfLucas(ctx);
    await inReview(ctx, returned, undefined, undefined, "return");
    once(
      await publishedFor(ctx, returned.id, () =>
        ok(approveReview(ctx.asGabriel, returned.id)),
      ),
    );
  });

  test("the task writes that close, complete, roll, move or trash the task", async () => {
    const ctx = await scene();
    const done = await statusNamed(ctx.asLucas, "Concluído");
    const canceled = await statusNamed(ctx.asLucas, "Cancelado");
    const hidden = await createProject(ctx.asLucas, {
      title: "Reservado",
      access: "PRIVATE",
    });
    const writes: Array<
      [string, (id: string) => Promise<Response>, Record<string, unknown>?]
    > = [
      ["patch", (id) => patchTask(ctx.asLucas, id, { statusId: canceled.id })],
      ["complete", (id) => completeTask(ctx.asLucas, id)],
      [
        "complete, rolling",
        (id) => completeTask(ctx.asLucas, id),
        { dueAt: "2030-01-10", spec: "daily" },
      ],
      [
        "reorder",
        (id) => reorderTasks(ctx.asLucas, { ids: [id], statusId: done.id }),
      ],
      ["move", (id) => moveTask(ctx.asLucas, id, hidden.id)],
      ["delete", (id) => deleteTask(ctx.asLucas, id)],
    ];
    for (const [name, write, body] of writes) {
      const { spec, ...fields } = body ?? {};
      const task = await taskOfLucas(ctx, fields);
      if (spec) {
        await ok(
          json(
            `/api/v1/tasks/${task.id}/recurrence`,
            "PUT",
            { spec },
            ctx.asLucas,
          ),
        );
      }
      await inReview(ctx, task);
      const published = await publishedFor(ctx, task.id, () =>
        ok(write(task.id)),
      );
      expect(`${name}: ${published.length > 0}`).toBe(`${name}: true`);
    }
  });

  test("PUT /statuses turning a status in use into a closing one", async () => {
    const ctx = await scene();
    const doing = await statusNamed(ctx.asLucas, "Em progresso");
    const task = await taskOfLucas(ctx, { statusId: doing.id });
    const untouched = await taskOfLucas(ctx, { title: "A fazer" });
    await inReview(ctx, task);
    await inReview(ctx, untouched);
    const statuses = await cancelingStatuses(ctx, doing.id);
    const published: Published[] = [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      await okJson(
        await json("/api/v1/statuses", "PUT", statuses, ctx.asAdmin),
      );
    } finally {
      setPublisher(() => undefined);
    }
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    // NOTE: only the tasks whose request ended: the status closing them is not this event's news.
    expect(published.filter((event) => event.type === "tasks.changed")).toEqual(
      [expect.objectContaining({ taskId: task.id, action: "updated" })],
    );
  });

  test("the statuses service on its own transaction publishes once it commits", async () => {
    const ctx = await scene();
    const doing = await statusNamed(ctx.asLucas, "Em progresso");
    const task = await taskOfLucas(ctx, { statusId: doing.id });
    await inReview(ctx, task);
    const statuses = await cancelingStatuses(ctx, doing.id);
    const workflowId = await inOrganization(1n, () => defaultWorkflowId(1n));
    const published = await publishedFor(ctx, task.id, () =>
      inOrganization(1n, () =>
        replaceStatuses(
          workflowId,
          statuses.map((status) => ({
            ...status,
            id: BigInt(status.id),
          })) as never,
          actorFor(ctx.admin, true),
        ),
      ),
    );
    expect(published).toEqual([expect.objectContaining({ action: "updated" })]);
  });

  test("a project's access closing to the approver, over REST, over MCP and from the service", async () => {
    const ctx = await scene();
    const rest = await ownProject(ctx);
    once(
      await publishedFor(ctx, rest.task.id, () =>
        ok(
          json(
            `/api/v1/projects/${rest.project.id}`,
            "PATCH",
            { access: "PRIVATE" },
            ctx.asLucas,
          ),
        ),
      ),
    );

    const mcp = await ownProject(ctx);
    const { token } = await createKeyByCookie(ctx.asLucas.Cookie as string, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    once(
      await publishedFor(ctx, mcp.task.id, () =>
        toolData(token, "project_update", {
          projectId: mcp.project.id,
          access: "PRIVATE",
        }),
      ),
    );

    const service = await ownProject(ctx);
    once(
      await publishedFor(ctx, service.task.id, () =>
        inOrganization(1n, () =>
          updateProject(
            BigInt(service.project.id),
            { access: "PRIVATE" } as never,
            actorFor(ctx.lucas) as never,
          ),
        ),
      ),
    );
  });

  test("a project moved or merged under one the approver does not see, and a project sent to the trash", async () => {
    const ctx = await scene();
    const hidden = await createProject(ctx.asLucas, {
      title: "Reservado",
      access: "PRIVATE",
    });
    const moved = await ownProject(ctx);
    expect(
      (
        await publishedFor(ctx, moved.task.id, () =>
          ok(
            json(
              `/api/v1/projects/${moved.project.id}/move`,
              "POST",
              { parentId: hidden.id },
              ctx.asLucas,
            ),
          ),
        )
      ).length,
    ).toBeGreaterThan(0);

    const merged = await ownProject(ctx);
    expect(
      (
        await publishedFor(ctx, merged.task.id, () =>
          ok(
            json(
              `/api/v1/projects/${merged.project.id}/merge`,
              "POST",
              { intoId: hidden.id },
              ctx.asLucas,
            ),
          ),
        )
      ).length,
    ).toBeGreaterThan(0);

    const trashed = await ownProject(ctx);
    expect(
      (
        await publishedFor(ctx, trashed.task.id, () =>
          ok(
            json(
              `/api/v1/projects/${trashed.project.id}`,
              "DELETE",
              undefined,
              ctx.asLucas,
            ),
          ),
        )
      ).length,
    ).toBeGreaterThan(0);

    const byService = await ownProject(ctx);
    expect(
      (
        await publishedFor(ctx, byService.task.id, () =>
          inOrganization(1n, () =>
            deleteProject(
              BigInt(byService.project.id),
              actorFor(ctx.lucas) as never,
            ),
          ),
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  test("a write that rolls back publishes nothing for the requests it would have ended", async () => {
    const ctx = await scene();
    const { project, task } = await ownProject(ctx);
    const published: Published[] = [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      await expect(
        prisma.$transaction(async (tx) => {
          const changes: never[] = [];
          await inOrganization(1n, () =>
            updateProject(
              BigInt(project.id),
              { access: "PRIVATE" } as never,
              actorFor(ctx.lucas) as never,
              tx,
              changes,
            ),
          );
          expect(changes.length).toBeGreaterThan(0);
          throw new Error("rolled back");
        }),
      ).rejects.toThrow("rolled back");
    } finally {
      setPublisher(() => undefined);
    }
    expect(published).toEqual([]);
    expect((await reviewOf(ctx.asLucas, task.id))?.approver.handle).toBe("ana");
  });

  // NOTE: the dispatcher's, after a deactivation, is in `reviews.settle.test.ts`.
  test("the planner's sweep", async () => {
    const ctx = await scene();
    const swept = await taskOfLucas(ctx);
    await inReview(ctx, swept);
    await prisma.task.update({
      where: { id: BigInt(swept.id) },
      data: { deletedAt: new Date() },
    });
    const restore = isolatePlanners();
    try {
      registerReviewJobs();
      expect(
        await publishedFor(ctx, swept.id, () => runPlanner()),
      ).toHaveLength(1);
    } finally {
      restore();
    }
  });
});
