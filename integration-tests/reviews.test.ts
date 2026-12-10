import { expect, test } from "bun:test";
import {
  isolatePlanners,
  runPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { registerReviewJobs } from "@/api/features/tasks/reviews/reviews.jobs";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { commentList } from "./helpers/collaboration";
import { api, createKeyByCookie, json, withBearer } from "./helpers/principals";
import {
  approveReview,
  cancelReview,
  dispatch,
  inReview,
  type ReviewTask,
  requestChanges,
  requestReview,
  reviewActivities,
  reviewNotificationsOf,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  agentWithKey,
  completeTask,
  createProject,
  createTask,
  deleteTask,
  listProjectTasks,
  moveTask,
  okJson,
  patchTask,
  readTask,
  reopenTask,
  statusNamed,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#259. A review request on a task: who may ask, who may answer, the two
// answers, the cancellation, and everything that clears it without an answer (a completion by hand,
// a task that closes or goes to the trash, an approver who loses access).

const actions = async (taskId: string) =>
  (await reviewActivities(taskId)).map((activity) => activity.action);

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: string }).error;

describeIntegration("review requests", () => {
  test("asking for a review leaves the task open and marks it with the approver, the requester and the date", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const before = Date.now();
    const res = await requestReview(ctx.asLucas, task.id, {
      approverId: ctx.gabriel.id.toString(),
      note: "Confere os valores da página 2",
    });
    const { task: after } = await okJson<{ task: ReviewTask }>(res, 201);
    expect(after.isOpen).toBe(true);
    expect(after.doneAt).toBeNull();
    expect(after.statusId).toBe(task.statusId);
    expect(after.assignees.map((a) => a.handle)).toEqual(["lucas"]);
    expect(after.review).toMatchObject({
      approver: { id: ctx.gabriel.id.toString(), handle: "gabriel" },
      requestedBy: { id: ctx.lucas.id.toString(), handle: "lucas" },
      note: "Confere os valores da página 2",
    });
    const requestedAt = new Date(after.review?.requestedAt ?? 0).getTime();
    expect(requestedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(requestedAt).toBeLessThanOrEqual(Date.now() + 1000);

    // NOTE: every read of the task carries it: the task itself, for anyone who sees it, and the
    // project's list, where it stays in its place.
    expect((await reviewOf(ctx.asAna, task.id))?.approver.handle).toBe(
      "gabriel",
    );
    const list = await okJson<{ data: ReviewTask[] }>(
      await listProjectTasks(ctx.asAna, ctx.projectId),
    );
    expect(
      list.data.map((row) => [row.id, row.review?.approver.handle]),
    ).toEqual([[task.id, "gabriel"]]);

    const [activity] = await reviewActivities(task.id);
    expect(activity).toMatchObject({
      action: "review.requested",
      actorId: ctx.lucas.id,
    });
    expect(activity?.meta).toMatchObject({
      approverId: ctx.gabriel.id.toString(),
    });
    expect(await actions(task.id)).toEqual(["review.requested"]);
  });

  test("a request is refused for yourself, for nobody, for someone inactive, on a closed task and while another is open", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const refused = async (body: unknown, status: number) => {
      const res = await requestReview(ctx.asLucas, task.id, body);
      expect(res.status).toBe(status);
      expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    };
    await refused({ approverId: ctx.lucas.id.toString() }, 422);
    await refused({ approverId: "999999" }, 422);
    await refused({}, 422);
    await prisma.user.update({
      where: { id: ctx.ana.id },
      data: { deactivatedAt: new Date() },
    });
    await refused({ approverId: ctx.ana.id.toString() }, 422);
    expect(await actions(task.id)).toEqual([]);

    await inReview(ctx, task);
    const again = await requestReview(ctx.asLucas, task.id, {
      approverId: ctx.admin.id.toString(),
    });
    expect(again.status).toBe(409);
    expect((await reviewOf(ctx.asLucas, task.id))?.approver.handle).toBe(
      "gabriel",
    );

    const closed = await taskOfLucas(ctx, { title: "Já fechada" });
    expect((await completeTask(ctx.asLucas, closed.id)).status).toBe(200);
    const onClosed = await requestReview(ctx.asLucas, closed.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    expect(onClosed.status).toBe(422);
    expect(await actions(closed.id)).toEqual([]);
  });

  test("a person cannot ask their own agent, and an agent can ask its owner", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const agent = await agentWithKey(ctx.asLucas, "lucas-n8n");
    const own = await requestReview(ctx.asLucas, task.id, {
      approverId: agent.id,
    });
    expect(own.status).toBe(422);

    const { task: after } = await okJson<{ task: ReviewTask }>(
      await requestReview(agent.headers, task.id, {
        approverId: ctx.lucas.id.toString(),
      }),
      201,
    );
    expect(after.review).toMatchObject({
      approver: { handle: "lucas" },
      requestedBy: { id: agent.id, kind: "AGENT" },
    });
  });

  test("an approver who cannot see the task is refused, and is not given access", async () => {
    const ctx = await scene();
    const secret = await createProject(ctx.asLucas, {
      title: "Privado",
      isPrivate: true,
    });
    const task = await createTask(ctx.asLucas, {
      projectId: secret.id,
      title: "Só do Lucas",
    });
    const res = await requestReview(ctx.asLucas, task.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    expect(res.status).toBe(422);
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    expect(
      (await api(`/api/v1/tasks/${task.id}`, { headers: ctx.asGabriel }))
        .status,
    ).toBe(404);
    expect(
      await prisma.projectMember.count({
        where: { projectId: BigInt(secret.id), userId: ctx.gabriel.id },
      }),
    ).toBe(0);

    // NOTE: the personal project is its owner's alone, so nobody else can be asked there either.
    const personal = await createTask(ctx.asLucas, { title: "Pessoal" });
    const onPersonal = await requestReview(ctx.asLucas, personal.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    expect(onPersonal.status).toBe(422);
  });

  test("a requester who cannot see the task gets a 404, and a read-only key a 403", async () => {
    const ctx = await scene();
    const secret = await createProject(ctx.asLucas, {
      title: "Privado",
      isPrivate: true,
    });
    const task = await createTask(ctx.asLucas, {
      projectId: secret.id,
      title: "Só do Lucas",
    });
    const hidden = await requestReview(ctx.asAna, task.id, {
      approverId: ctx.lucas.id.toString(),
    });
    expect(hidden.status).toBe(404);
    for (const res of [
      await approveReview(ctx.asAna, task.id),
      await requestChanges(ctx.asAna, task.id, { comment: "x" }),
      await cancelReview(ctx.asAna, task.id),
    ]) {
      expect(res.status).toBe(404);
    }

    const open = await taskOfLucas(ctx);
    const { token } = await createKeyByCookie(ctx.asLucas.Cookie as string, {
      name: "leitura",
      scopes: ["read"],
    });
    const readOnly = await requestReview(withBearer(token), open.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    expect(readOnly.status).toBe(403);
    expect(await reviewOf(ctx.asLucas, open.id)).toBeNull();
  });

  test("approving completes the task as the approver and the activity says who approved", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const requested = await inReview(ctx, task);
    const res = await approveReview(ctx.asGabriel, task.id, {
      note: "Pode enviar",
    });
    const body = await okJson<{ task: ReviewTask; rolled: unknown }>(res);
    expect(body.rolled).toBeNull();
    expect(body.task.isOpen).toBe(false);
    expect(body.task.doneAt).not.toBeNull();
    expect(body.task.doneById).toBe(ctx.gabriel.id.toString());
    expect(body.task.status.category).toBe("DONE");
    expect(body.task.review).toBeNull();

    const [completed] = await taskActivities(task.id, "task.completed");
    expect(completed?.actorId).toBe(ctx.gabriel.id);
    const [approved] = (await reviewActivities(task.id)).filter(
      (activity) => activity.action === "review.approved",
    );
    expect(approved).toMatchObject({ actorId: ctx.gabriel.id });
    expect(approved?.meta).toMatchObject({
      reviewId: requested.review?.id,
      approverId: ctx.gabriel.id.toString(),
      requestedById: ctx.lucas.id.toString(),
      note: "Pode enviar",
    });
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.approved",
    ]);
  });

  test("only the named approver approves or asks for changes: not another member, not the requester, not an admin", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    for (const headers of [ctx.asAna, ctx.asLucas, ctx.asAdmin]) {
      const approve = await approveReview(headers, task.id);
      expect(approve.status).toBe(403);
      const changes = await requestChanges(headers, task.id, {
        comment: "Refazer",
      });
      expect(changes.status).toBe(403);
    }
    const now = await readTask(ctx.asLucas, task.id);
    expect(now.isOpen).toBe(true);
    expect((now as ReviewTask).review?.approver.handle).toBe("gabriel");
    expect(await actions(task.id)).toEqual(["review.requested"]);
    expect((await commentList(ctx.asLucas, task.id)).total).toBe(0);
  });

  test("asking for changes needs a comment, clears the request and leaves the task open with its assignees", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    for (const body of [{}, { comment: "" }, { comment: "   " }]) {
      const res = await requestChanges(ctx.asGabriel, task.id, body);
      expect(res.status).toBe(422);
    }
    expect((await reviewOf(ctx.asLucas, task.id))?.approver.handle).toBe(
      "gabriel",
    );

    const res = await requestChanges(ctx.asGabriel, task.id, {
      comment: "Falta o anexo do contrato",
    });
    const body = await okJson<{ task: ReviewTask; comment: { id: string } }>(
      res,
    );
    expect(body.task.review).toBeNull();
    expect(body.task.isOpen).toBe(true);
    expect(body.task.statusId).toBe(task.statusId);
    expect(body.task.assignees.map((a) => a.handle)).toEqual(["lucas"]);

    const comments = await commentList(ctx.asLucas, task.id);
    expect(comments.data.map((c) => [c.id, c.author.handle, c.body])).toEqual([
      [body.comment.id, "gabriel", "Falta o anexo do contrato"],
    ]);
    const last = (await reviewActivities(task.id)).at(-1);
    expect(last).toMatchObject({
      action: "review.changes_requested",
      actorId: ctx.gabriel.id,
    });
    expect(last?.meta).toMatchObject({ commentId: body.comment.id });
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);
  });

  test("the requester cancels, nobody else does, and cancelling nothing changes nothing", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    for (const headers of [ctx.asAna, ctx.asGabriel, ctx.asAdmin]) {
      expect((await cancelReview(headers, task.id)).status).toBe(403);
    }
    expect(await reviewOf(ctx.asLucas, task.id)).not.toBeNull();

    const { task: after } = await okJson<{ task: ReviewTask }>(
      await cancelReview(ctx.asLucas, task.id),
    );
    expect(after.review).toBeNull();
    expect(after.isOpen).toBe(true);
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.canceled",
    ]);

    const again = await okJson<{ task: ReviewTask }>(
      await cancelReview(ctx.asLucas, task.id),
    );
    expect(again.task.review).toBeNull();
    expect(await actions(task.id)).toHaveLength(2);

    // NOTE: with nothing open there is nothing to answer.
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(409);
    expect(
      (await requestChanges(ctx.asGabriel, task.id, { comment: "x" })).status,
    ).toBe(409);
    expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(true);

    // NOTE: and a new request can be made once the last one is over.
    const next = await inReview(ctx, task, ctx.ana.id);
    expect(next.review?.approver.handle).toBe("ana");
  });

  test("an agent of the requester's cancels for them, and an agent of the approver's approves for them", async () => {
    const ctx = await scene();
    const lucasAgent = await agentWithKey(ctx.asLucas, "lucas-n8n");
    const gabrielAgent = await agentWithKey(ctx.asGabriel, "gabriel-claude");
    const anaAgent = await agentWithKey(ctx.asAna, "ana-n8n");
    const first = await taskOfLucas(ctx, { title: "Primeira" });
    await inReview(ctx, first);
    expect((await cancelReview(anaAgent.headers, first.id)).status).toBe(403);
    expect((await cancelReview(lucasAgent.headers, first.id)).status).toBe(200);
    expect(await reviewOf(ctx.asLucas, first.id)).toBeNull();

    const second = await taskOfLucas(ctx, { title: "Segunda" });
    await inReview(ctx, second);
    expect((await approveReview(anaAgent.headers, second.id)).status).toBe(403);
    expect((await approveReview(lucasAgent.headers, second.id)).status).toBe(
      403,
    );
    const { task: done } = await okJson<{ task: ReviewTask }>(
      await approveReview(gabrielAgent.headers, second.id),
    );
    expect(done.isOpen).toBe(false);
    expect(done.doneById).toBe(gabrielAgent.id);
    const approved = (await reviewActivities(second.id)).at(-1);
    expect(approved).toMatchObject({
      action: "review.approved",
      actorId: BigInt(gabrielAgent.id),
    });
  });

  test("completing by hand clears the request, through every way into done", async () => {
    const ctx = await scene();
    const done = await statusNamed(ctx.asLucas, "Concluído");
    const ways: Array<(task: Task) => Promise<Response>> = [
      (task) => completeTask(ctx.asLucas, task.id),
      (task) => patchTask(ctx.asLucas, task.id, { statusId: done.id }),
      (task) =>
        json(
          "/api/v1/tasks/reorder",
          "POST",
          { ids: [task.id], statusId: done.id },
          ctx.asLucas,
        ),
    ];
    for (const [index, way] of ways.entries()) {
      const task = await taskOfLucas(ctx, { title: `Tarefa ${index}` });
      const requested = await inReview(ctx, task);
      expect((await way(task)).status).toBe(200);
      const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
      expect(after.isOpen).toBe(false);
      expect(after.doneById).toBe(ctx.lucas.id.toString());
      expect(after.review).toBeNull();
      const last = (await reviewActivities(task.id)).at(-1);
      expect(last?.action).toBe("review.cleared");
      expect(last?.meta).toMatchObject({
        reviewId: requested.review?.id,
        reason: "completed",
        approverId: ctx.gabriel.id.toString(),
      });
    }
  });

  test("the approver completing by hand is an approval", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    expect((await completeTask(ctx.asGabriel, task.id)).status).toBe(200);
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.approved",
    ]);
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
  });

  test("reopening an approved task does not bring the request back", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    expect((await reopenTask(ctx.asLucas, task.id)).status).toBe(200);
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(after.isOpen).toBe(true);
    expect(after.review).toBeNull();
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.approved",
    ]);
    // NOTE: nothing is left to answer either.
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(409);
  });

  test("a task that is cancelled or sent to the trash loses its request", async () => {
    const ctx = await scene();
    const canceled = await statusNamed(ctx.asLucas, "Cancelado");
    const first = await taskOfLucas(ctx, { title: "Cancelada" });
    await inReview(ctx, first);
    expect(
      (await patchTask(ctx.asLucas, first.id, { statusId: canceled.id }))
        .status,
    ).toBe(200);
    expect(await reviewOf(ctx.asLucas, first.id)).toBeNull();
    expect((await reviewActivities(first.id)).at(-1)?.meta).toMatchObject({
      reason: "closed",
    });

    const second = await taskOfLucas(ctx, { title: "Apagada" });
    await inReview(ctx, second);
    expect((await deleteTask(ctx.asLucas, second.id)).status).toBe(200);
    expect(
      await prisma.taskWait.count({
        where: { taskId: BigInt(second.id), resolvedAt: null },
      }),
    ).toBe(0);
    expect((await reviewActivities(second.id)).at(-1)?.meta).toMatchObject({
      reason: "deleted",
    });
  });

  test("an approver who loses access loses the request: removed from the project, project made private, task moved away", async () => {
    const ctx = await scene();
    const secret = await createProject(ctx.asLucas, {
      title: "Privado",
      isPrivate: true,
      memberIds: [ctx.lucas.id.toString(), ctx.gabriel.id.toString()],
    });
    const lost = async (task: Task) => {
      expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
      const last = (await reviewActivities(task.id)).at(-1);
      expect(last?.action).toBe("review.cleared");
      expect(last?.meta).toMatchObject({
        reason: "access_lost",
        approverId: ctx.gabriel.id.toString(),
        requestedById: ctx.lucas.id.toString(),
      });
      expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(true);
    };

    const removed = await createTask(ctx.asLucas, {
      projectId: secret.id,
      title: "Membro removido",
    });
    await inReview(ctx, removed);
    expect(
      (
        await json(
          `/api/v1/projects/${secret.id}`,
          "PATCH",
          { removeMemberIds: [ctx.gabriel.id.toString()] },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    await lost(removed);

    const open = await createProject(ctx.asLucas, { title: "Aberto" });
    const closedOff = await createTask(ctx.asLucas, {
      projectId: open.id,
      title: "Projeto fechado",
    });
    const kept = await createTask(ctx.asLucas, {
      projectId: open.id,
      title: "Aprovador segue membro",
    });
    await inReview(ctx, closedOff);
    await inReview(ctx, kept, ctx.ana.id);
    expect(
      (
        await json(
          `/api/v1/projects/${open.id}`,
          "PATCH",
          {
            isPrivate: true,
            memberIds: [ctx.lucas.id.toString(), ctx.ana.id.toString()],
          },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    await lost(closedOff);
    // NOTE: only the approver who lost the task loses the request.
    expect((await reviewOf(ctx.asLucas, kept.id))?.approver.handle).toBe("ana");

    const moved = await taskOfLucas(ctx, { title: "Movida" });
    await inReview(ctx, moved);
    expect((await moveTask(ctx.asLucas, moved.id, secret.id)).status).toBe(200);
    await lost(moved);
  });

  test("an approver agent that is deactivated loses the request once the outbox is drained", async () => {
    const ctx = await scene();
    const agent = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, BigInt(agent.id));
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
    await dispatch();
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    expect((await reviewActivities(task.id)).at(-1)?.meta).toMatchObject({
      reason: "access_lost",
    });
  });

  // NOTE: no route deactivates a person, so no write is there to clear the request: the planner's
  // sweep (`reviews.jobs.ts`) is what notices, and the requester hears of it.
  test("an approver deactivated where no hook runs loses the request on the planner's next pass, and the requester is told", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const kept = await taskOfLucas(ctx, { title: "Com a Ana" });
    await inReview(ctx, task);
    await inReview(ctx, kept, ctx.ana.id);
    await dispatch();
    await prisma.notification.deleteMany();
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    const restore = isolatePlanners();
    try {
      registerReviewJobs();
      expect((await runPlanner()).ran).toBe(true);
    } finally {
      restore();
    }
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    expect((await reviewOf(ctx.asLucas, kept.id))?.approver.handle).toBe("ana");
    const last = (await reviewActivities(task.id)).at(-1);
    expect(last).toMatchObject({ action: "review.cleared", actorId: null });
    expect(last?.meta).toMatchObject({ reason: "access_lost" });
    await dispatch();
    expect(
      (await reviewNotificationsOf(ctx.lucas.id)).map(
        (row) => `${row.kind}:${row.event}`,
      ),
    ).toEqual(["review:access_lost"]);
  });

  test("a retried request replays its answer and writes once", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const send = () =>
      json(
        `/api/v1/tasks/${task.id}/review`,
        "POST",
        { approverId: ctx.gabriel.id.toString() },
        { ...ctx.asLucas, "Idempotency-Key": "pedido-1" },
      );
    const first = await okJson<{ task: ReviewTask }>(await send(), 201);
    const replay = await send();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const second = await okJson<{ task: ReviewTask }>(replay, 201);
    expect(second.task.review?.id).toBe(first.task.review?.id as string);
    expect(await prisma.taskWait.count()).toBe(1);
    expect(await actions(task.id)).toEqual(["review.requested"]);
  });

  test("two approvals sent together complete the task once", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    const results = await Promise.all([
      approveReview(ctx.asGabriel, task.id),
      approveReview(ctx.asGabriel, task.id),
    ]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(1);
    expect(await actions(task.id)).toEqual([
      "review.requested",
      "review.approved",
    ]);
  });

  test("the refusals say what is wrong", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const self = await requestReview(ctx.asLucas, task.id, {
      approverId: ctx.lucas.id.toString(),
    });
    expect(await errorOf(self)).toMatch(/yourself/i);
    await inReview(ctx, task);
    expect(await errorOf(await approveReview(ctx.asAna, task.id))).toMatch(
      /approver/i,
    );
    expect(await errorOf(await cancelReview(ctx.asAna, task.id))).toMatch(
      /asked/i,
    );
  });
});
