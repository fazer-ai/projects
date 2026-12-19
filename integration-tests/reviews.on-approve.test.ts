import { afterEach, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import { createKeyByCookie, json } from "./helpers/principals";
import {
  approveReview,
  dispatch,
  inReview,
  type ReviewTask,
  requestReview,
  reviewActivities,
  reviewNotificationsOf,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import { pinClock, releaseClock, viewOk } from "./helpers/search";
import {
  agentWithKey,
  createTask,
  okJson,
  readTask,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#336. Whoever asks for a review declares what approving does: `complete`
// (the task is completed as the approver, as it always was) or `return` (the request ends approved,
// the task stays open and goes back to whoever asked, who is told). Left out, it is `return` when
// whoever asks is one of the task's assignees, as a person, and `complete` otherwise.

const NOW = "2026-09-23T22:00:00-03:00";

type Scene = Awaited<ReturnType<typeof scene>>;

type Approved = {
  task: ReviewTask;
  rolled: { previousDueAt: string; nextDueAt: string } | null;
  completionId?: string;
  effect: "complete" | "return";
};

const asked = async (
  headers: Record<string, string>,
  taskId: string,
  body: Record<string, unknown>,
) =>
  (
    await okJson<{ task: ReviewTask }>(
      await requestReview(headers, taskId, body),
      201,
    )
  ).task;

const tokenOf = async (headers: Record<string, string>) =>
  (
    await createKeyByCookie(headers.Cookie as string, {
      name: "mcp",
      scopes: ["read", "write"],
    })
  ).token;

async function recurringOfLucas(ctx: Scene): Promise<Task> {
  const task = await taskOfLucas(ctx, { dueAt: "2030-12-01" });
  const res = await json(
    `/api/v1/tasks/${task.id}/recurrence`,
    "PUT",
    { spec: "daily" },
    ctx.asLucas,
  );
  expect(res.status).toBe(200);
  return task;
}

describeIntegration("what approving a review request does", () => {
  beforeEach(() => pinClock(NOW));
  afterEach(() => releaseClock());

  test("left out, it is return for an assignee who asks and complete for anyone else, a task with nobody assigned included", async () => {
    const ctx = await scene();
    const own = await taskOfLucas(ctx);
    const theirs = await taskOfLucas(ctx, { title: "De outra pessoa" });
    const nobody = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Sem responsável",
    });
    const approver = { approverId: ctx.gabriel.id.toString() };

    expect((await asked(ctx.asLucas, own.id, approver)).review?.onApprove).toBe(
      "return",
    );
    expect(
      (await asked(ctx.asAna, theirs.id, approver)).review?.onApprove,
    ).toBe("complete");
    expect(
      (await asked(ctx.asLucas, nobody.id, approver)).review?.onApprove,
    ).toBe("complete");
    // NOTE: and it is what the request keeps, said on its activity too.
    const requested = (await reviewActivities(own.id)).at(-1);
    expect(requested?.meta).toMatchObject({ onApprove: "return" });
  });

  test("an agent asking for its owner, who is assigned, gets it back; so does a person whose agent is assigned", async () => {
    const ctx = await scene();
    const agent = await agentWithKey(ctx.asLucas, "lucas-assistente");
    const forOwner = await taskOfLucas(ctx);
    const viaAgent = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Do agente",
      assigneeIds: [agent.id],
    });
    const approver = { approverId: ctx.gabriel.id.toString() };

    const byAgent = await asked(agent.headers, forOwner.id, approver);
    expect(byAgent.review?.onApprove).toBe("return");
    expect(byAgent.review?.requestedBy).toMatchObject({
      kind: "AGENT",
      owner: { id: ctx.lucas.id.toString(), handle: "lucas", name: "Lucas" },
    });
    expect(
      (await asked(ctx.asLucas, viaAgent.id, approver)).review?.onApprove,
    ).toBe("return");
    // NOTE: another person's agent assigned is not the one asking.
    const anaAgent = await agentWithKey(ctx.asAna, "ana-assistente");
    const ofAnasAgent = await createTask(ctx.asAna, {
      projectId: ctx.projectId,
      title: "Do agente da Ana",
      assigneeIds: [anaAgent.id],
    });
    expect(
      (await asked(ctx.asLucas, ofAnasAgent.id, approver)).review?.onApprove,
    ).toBe("complete");
  });

  test("declared, it wins over the default either way", async () => {
    const ctx = await scene();
    const own = await taskOfLucas(ctx);
    const theirs = await taskOfLucas(ctx, { title: "De outra pessoa" });
    const approverId = ctx.gabriel.id.toString();
    expect(
      (await asked(ctx.asLucas, own.id, { approverId, onApprove: "complete" }))
        .review?.onApprove,
    ).toBe("complete");
    expect(
      (await asked(ctx.asAna, theirs.id, { approverId, onApprove: "return" }))
        .review?.onApprove,
    ).toBe("return");
  });

  test("a value that is neither is a 422 with an error, and nothing is asked", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    for (const onApprove of ["finish", "", "COMPLETE"]) {
      const res = await requestReview(ctx.asLucas, task.id, {
        approverId: ctx.gabriel.id.toString(),
        onApprove,
      });
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error?: unknown };
      expect(typeof body.error).toBe("string");
      expect(body.error as string).toContain("onApprove");
    }
    expect(await prisma.taskWait.count()).toBe(0);
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
  });

  test("return: approved, the task stays open with its status and assignees, nothing completed, and the answer says so", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    const before = await inReview(ctx, task, undefined, undefined, "return");
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    expect(body.effect).toBe("return");
    expect(body.rolled).toBeNull();
    expect(body.completionId).toBeUndefined();
    expect(body.task.isOpen).toBe(true);
    expect(body.task.doneAt).toBeNull();
    expect(body.task.review).toBeNull();
    expect(body.task.statusId).toBe(before.statusId);
    expect(body.task.assignees.map((a) => a.id)).toEqual([
      ctx.lucas.id.toString(),
    ]);
    expect(await prisma.taskCompletion.count()).toBe(0);
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);
    const row = await prisma.taskWait.findFirstOrThrow({
      where: { taskId: BigInt(task.id) },
    });
    expect(row).toMatchObject({ outcome: "APPROVED", completionId: null });
    const approved = (await reviewActivities(task.id)).at(-1);
    expect(approved).toMatchObject({ action: "review.approved" });
    expect(approved?.meta).toMatchObject({
      effect: "return",
      event: "returned",
    });
  });

  test("complete: approving still completes the task as the approver, and the answer says so", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, undefined, undefined, "complete");
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    expect(body.effect).toBe("complete");
    expect(body.task.isOpen).toBe(false);
    expect(body.task.doneById).toBe(ctx.gabriel.id.toString());
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(1);
    const approved = (await reviewActivities(task.id)).at(-1);
    expect(approved?.meta).toMatchObject({
      effect: "complete",
      event: "approved",
    });
  });

  test("the approver completing a return request by hand completes it: the approval says complete", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, undefined, undefined, "return");
    const done = await json(
      `/api/v1/tasks/${task.id}/complete`,
      "POST",
      {},
      ctx.asGabriel,
    );
    expect(done.status).toBe(200);
    const approved = (await reviewActivities(task.id)).at(-1);
    expect(approved).toMatchObject({ action: "review.approved" });
    expect(approved?.meta).toMatchObject({
      effect: "complete",
      event: "approved",
    });
    expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(false);
  });

  test("return on a recurring task records no occurrence and does not roll", async () => {
    const ctx = await scene();
    const task = await recurringOfLucas(ctx);
    await inReview(ctx, task, undefined, undefined, "return");
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    expect(body.effect).toBe("return");
    expect(body.rolled).toBeNull();
    expect(body.task.dueAt?.slice(0, 10)).toBe("2030-12-01");
    expect(body.task.completionsCount).toBe(0);
    expect(await prisma.taskCompletion.count()).toBe(0);
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(0);
    const read = await readTask(ctx.asLucas, task.id);
    expect(read.dueAt?.slice(0, 10)).toBe("2030-12-01");
  });

  test.each(["complete", "return"] as const)(
    "approving with %s is idempotent: a replayed key answers the first result, another approval is a 409, and each writes once",
    async (onApprove) => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const after = await inReview(ctx, task, undefined, undefined, onApprove);
      const reviewId = after.review?.id as string;
      const send = (key: string) =>
        json(
          `/api/v1/tasks/${task.id}/review/approve`,
          "POST",
          { reviewId },
          { ...ctx.asGabriel, "Idempotency-Key": key },
        );
      const first = await okJson<Approved>(await send("aprova-1"));
      const replay = await send("aprova-1");
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      const again = await okJson<Approved>(replay);
      expect(again.effect).toBe(onApprove);
      expect(again.task.isOpen).toBe(first.task.isOpen);
      expect((await send("aprova-2")).status).toBe(409);
      expect(
        (await reviewActivities(task.id)).map((row) => row.action),
      ).toEqual(["review.requested", "review.approved"]);
      expect(await taskActivities(task.id, "task.completed")).toHaveLength(
        onApprove === "complete" ? 1 : 0,
      );
    },
  );

  test("on return the one who asked is told it is back with them, and an agent that asked tells its owner", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, undefined, undefined, "return");
    await dispatch();
    await prisma.notification.deleteMany();
    await okJson(await approveReview(ctx.asGabriel, task.id));
    await dispatch();
    expect(
      (await reviewNotificationsOf(ctx.lucas.id)).map(
        (row) => `${row.kind}:${row.event}`,
      ),
    ).toEqual(["review:returned"]);
    expect(await reviewNotificationsOf(ctx.gabriel.id)).toEqual([]);

    const agent = await agentWithKey(ctx.asLucas, "lucas-assistente");
    const other = await taskOfLucas(ctx, { title: "Outra" });
    await asked(agent.headers, other.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    await dispatch();
    await prisma.notification.deleteMany();
    await okJson(await approveReview(ctx.asGabriel, other.id));
    await dispatch();
    expect(
      (await reviewNotificationsOf(ctx.lucas.id)).map(
        (row) => `${row.kind}:${row.event}`,
      ),
    ).toEqual(["review:returned"]);
  });

  test("a request from before the field reads as complete", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    // NOTE: written as a row with no value for the column, as the migration leaves the open ones.
    await prisma.$executeRaw`
      INSERT INTO task_waits (org_id, task_id, approver_id, requested_by_id, requested_via, after_completion_id)
      VALUES (1, ${BigInt(task.id)}, ${ctx.gabriel.id}, ${ctx.lucas.id}, 'WEB', 0)
    `;
    expect((await reviewOf(ctx.asLucas, task.id))?.onApprove).toBe("complete");
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    expect(body.effect).toBe("complete");
    expect(body.task.isOpen).toBe(false);
  });

  test("over MCP: the request takes it, task_get and views_reviews carry it, and the approval honors it and says which", async () => {
    const ctx = await scene();
    const lucas = await tokenOf(ctx.asLucas);
    const gabriel = await tokenOf(ctx.asGabriel);
    const returned = await taskOfLucas(ctx, { title: "Devolver" });
    const completed = await taskOfLucas(ctx, { title: "Concluir" });

    // NOTE: Lucas's agent, for a task assigned to Lucas: back to him by default.
    const byDefault = await toolData<{
      task: { review: { onApprove: string } | null };
    }>(lucas, "task_review_request", {
      taskId: returned.id,
      approverHandle: "gabriel",
    });
    expect(byDefault.task.review?.onApprove).toBe("return");
    await toolData(lucas, "task_review_request", {
      taskId: completed.id,
      approverHandle: "gabriel",
      onApprove: "complete",
    });

    const got = await toolData<ReviewTask>(gabriel, "task_get", {
      taskId: returned.id,
    });
    expect(got.review?.onApprove).toBe("return");
    const listed = await toolData<{ data: ReviewTask[] }>(
      gabriel,
      "views_reviews",
      { waitingOn: "me" },
    );
    expect(
      Object.fromEntries(
        listed.data.map((each) => [each.title, each.review?.onApprove]),
      ),
    ).toEqual({ Devolver: "return", Concluir: "complete" });

    const back = await toolData<{
      task: { isOpen: boolean; review: unknown };
      rolled: unknown;
      effect: string;
    }>(gabriel, "task_review_approve", {
      taskId: returned.id,
      reviewId: got.review?.id,
      idempotencyKey: "mcp-aprova-1",
    });
    expect(back.effect).toBe("return");
    expect(back.task.isOpen).toBe(true);
    expect(back.task.review).toBeNull();
    expect(back.rolled).toBeNull();
    const replayed = await toolData<{ effect: string }>(
      gabriel,
      "task_review_approve",
      {
        taskId: returned.id,
        reviewId: got.review?.id,
        idempotencyKey: "mcp-aprova-1",
      },
    );
    expect(replayed.effect).toBe("return");

    const done = await toolData<{
      task: { isOpen: boolean };
      effect: string;
    }>(gabriel, "task_review_approve", {
      taskId: completed.id,
      reviewId: (await reviewOf(ctx.asGabriel, completed.id))?.id,
    });
    expect(done.effect).toBe("complete");
    expect(done.task.isOpen).toBe(false);
    expect(await prisma.taskCompletion.count()).toBe(0);
    expect((await readTask(ctx.asLucas, completed.id)).isOpen).toBe(false);

    const views = await viewOk<{ total: number }>(
      ctx.asGabriel,
      "reviews",
      "?waitingOn=me",
    );
    expect(views.total).toBe(0);
  });

  test("over MCP a value that is neither is invalid arguments, and nothing is asked", async () => {
    const ctx = await scene();
    const lucas = await tokenOf(ctx.asLucas);
    const task = await taskOfLucas(ctx);
    const refused = await toolError(lucas, "task_review_request", {
      taskId: task.id,
      approverHandle: "gabriel",
      onApprove: "finish",
    });
    expect(refused.code).toBe("invalid_arguments");
    expect(await prisma.taskWait.count()).toBe(0);
  });
});
