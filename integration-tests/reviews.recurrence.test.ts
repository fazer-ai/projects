import { expect, test } from "bun:test";
import { sweepReviews } from "@/api/features/tasks/reviews/reviews.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { api, json } from "./helpers/principals";
import {
  approveReview,
  inReview,
  type ReviewTask,
  requestChanges,
  reviewActivities,
  reviewEnded,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  completeTask,
  okJson,
  patchTask,
  readTask,
  reopenTask,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#259, "Recurring tasks". Approving is a completion, so it takes the path a
// completion takes: the occurrence is recorded, the task rolls, and the request, which belongs to
// the occurrence, does not follow it to the next date.

interface Completion {
  id: string;
  occurrenceDueAt: string;
  nextDueAt: string | null;
  completedBy: { id: string; handle: string } | null;
  review: {
    approver: { id: string; handle: string };
    requestedBy: { id: string; handle: string };
  } | null;
}

type Approved = {
  task: ReviewTask;
  rolled: { previousDueAt: string; nextDueAt: string } | null;
  completionId?: string;
};

async function recurring(
  ctx: Awaited<ReturnType<typeof scene>>,
  spec: string,
  body: Record<string, unknown>,
): Promise<Task> {
  const task = await taskOfLucas(ctx, body);
  const res = await json(
    `/api/v1/tasks/${task.id}/recurrence`,
    "PUT",
    { spec },
    ctx.asLucas,
  );
  expect(res.status).toBe(200);
  return task;
}

async function completions(
  headers: Record<string, string>,
  taskId: string,
): Promise<Completion[]> {
  return (
    await okJson<{ data: Completion[] }>(
      await api(`/api/v1/tasks/${taskId}/completions`, { headers }),
    )
  ).data;
}

const day = (iso: string | null) => iso?.slice(0, 10);

describeIntegration("review requests on recurring tasks", () => {
  test("approving records the occurrence with who approved, rolls the task, and the next occurrence starts with no request", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    await inReview(ctx, task);
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    expect(day(body.rolled?.previousDueAt ?? null)).toBe("2030-12-01");
    expect(day(body.rolled?.nextDueAt ?? null)).toBe("2030-12-02");
    expect(body.task.isOpen).toBe(true);
    expect(body.task.doneAt).toBeNull();
    expect(day(body.task.dueAt)).toBe("2030-12-02");
    expect(body.task.review).toBeNull();
    expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();

    const [completion, ...rest] = await completions(ctx.asLucas, task.id);
    expect(rest).toEqual([]);
    expect(completion?.id).toBe(body.completionId as string);
    expect(day(completion?.occurrenceDueAt ?? null)).toBe("2030-12-01");
    expect(completion?.completedBy?.handle).toBe("gabriel");
    expect(completion?.review).toMatchObject({
      approver: { handle: "gabriel" },
      requestedBy: { handle: "lucas" },
    });

    const [rolled] = await taskActivities(task.id, "task.rolled");
    expect(rolled?.actorId).toBe(ctx.gabriel.id);
    expect(
      (await reviewActivities(task.id)).map((activity) => activity.action),
    ).toEqual(["review.requested", "review.approved"]);
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);

    // NOTE: the next occurrence is a task like any other: it can be asked about again, and completing
    // it by hand is a plain completion with nobody's approval on it.
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(409);
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    const [second] = await completions(ctx.asLucas, task.id);
    expect(day(second?.occurrenceDueAt ?? null)).toBe("2030-12-02");
    expect(second?.review).toBeNull();
  });

  test("asking for changes rolls nothing", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    await inReview(ctx, task);
    expect(
      (
        await requestChanges(ctx.asGabriel, task.id, {
          comment: "Ainda não",
        })
      ).status,
    ).toBe(200);
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(day(after.dueAt)).toBe("2030-12-01");
    expect(after.isOpen).toBe(true);
    expect(after.review).toBeNull();
    expect(await completions(ctx.asLucas, task.id)).toEqual([]);
    expect(await taskActivities(task.id, "task.rolled")).toHaveLength(0);
  });

  test("while the request is open the task waits on the same occurrence, even past its date", async () => {
    const ctx = await scene();
    // NOTE: due long ago: nothing rolls a task but a completion, and a request is not one.
    const task = await recurring(ctx, "daily", { dueAt: "2020-03-01" });
    const requested = await inReview(ctx, task);
    expect(day(requested.dueAt)).toBe("2020-03-01");
    const later = (await readTask(ctx.asGabriel, task.id)) as ReviewTask;
    expect(day(later.dueAt)).toBe("2020-03-01");
    expect(later.review?.approver.handle).toBe("gabriel");
    expect(await completions(ctx.asLucas, task.id)).toEqual([]);
    expect(
      await prisma.task.count({ where: { title: "Fechar a proposta" } }),
    ).toBe(1);
  });

  test("repeat from completion counts from the approval", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "every:3d!", { dueAt: "2020-03-01" });
    await inReview(ctx, task);
    const before = Temporal.Now.plainDateISO("America/Sao_Paulo");
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    const after = Temporal.Now.plainDateISO("America/Sao_Paulo");
    expect([
      before.add({ days: 3 }).toString(),
      after.add({ days: 3 }).toString(),
    ]).toContain(day(body.task.dueAt) as string);
    expect(day(body.rolled?.previousDueAt ?? null)).toBe("2020-03-01");
  });

  test("undoing an approval restores the occurrence, open and without the request", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    await inReview(ctx, task);
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    const undone = await reopenTask(ctx.asGabriel, task.id, {
      undoCompletionId: body.completionId,
    });
    expect(undone.status).toBe(200);
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(day(after.dueAt)).toBe("2030-12-01");
    expect(after.isOpen).toBe(true);
    expect(after.review).toBeNull();
    expect(await completions(ctx.asLucas, task.id)).toEqual([]);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(409);
  });

  // NOTE: Codex r9 on #262. The request was made on occurrence B; undoing the roll that led to B
  // brings A back, and B's request does not come with it: approving it would complete A.
  test("undoing the roll that led to the occurrence under review ends the request, in that write", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    const first = await okJson<Approved>(
      await completeTask(ctx.asLucas, task.id),
    );
    const asked = await inReview(ctx, task);
    const reviewId = asked.review?.id;
    expect(day(asked.dueAt)).toBe("2030-12-02");
    const undone = await reopenTask(ctx.asLucas, task.id, {
      undoCompletionId: first.completionId,
    });
    expect(undone.status).toBe(200);
    expect(((await undone.json()) as ReviewTask).review).toBeNull();
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(day(after.dueAt)).toBe("2030-12-01");
    expect(after.review).toBeNull();
    const last = (await reviewActivities(task.id)).at(-1);
    expect(last?.action).toBe("review.cleared");
    expect(last?.meta).toMatchObject({ reason: "occurrence_changed" });
    const wait = await prisma.taskWait.findUniqueOrThrow({
      where: { id: BigInt(reviewId as string) },
    });
    expect(wait.outcome).toBe("CLOSED");
    for (const answer of [
      json(
        `/api/v1/tasks/${task.id}/review/approve`,
        "POST",
        { reviewId },
        ctx.asGabriel,
      ),
      json(
        `/api/v1/tasks/${task.id}/review/request-changes`,
        "POST",
        { reviewId, comment: "falta" },
        ctx.asGabriel,
      ),
    ]) {
      expect((await answer).status).toBe(409);
    }
    expect(await completions(ctx.asLucas, task.id)).toEqual([]);
    expect(((await readTask(ctx.asLucas, task.id)) as Task).isOpen).toBe(true);
  });

  test("the same with no completion named: reopening an open recurring task undoes its last roll and the request goes", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    // NOTE: two rolls before the request: its occurrence is the one after the LAST of them.
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    await inReview(ctx, task);
    expect((await reopenTask(ctx.asLucas, task.id)).status).toBe(200);
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(day(after.dueAt)).toBe("2030-12-02");
    expect(after.review).toBeNull();
  });

  // NOTE: and the structure under the hooks: a request knows the occurrence it was made on (the
  // task's last completion then), so a path that changes the occurrence with no hook (here the
  // rows are rewritten straight in the database, as a forgotten hook or an import would leave
  // them) gives a refusal, never the approval of another occurrence, and the sweep ends it.
  test("an occurrence changed behind the hooks: every answer is refused, and the request is ended", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    const before = await readTask(ctx.asLucas, task.id);
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    const asked = await inReview(ctx, task);
    const reviewId = asked.review?.id;
    await prisma.taskCompletion.deleteMany({
      where: { taskId: BigInt(task.id) },
    });
    await prisma.task.update({
      where: { id: BigInt(task.id) },
      data: { dueAt: new Date(before.dueAt as string) },
    });
    const approval = await json(
      `/api/v1/tasks/${task.id}/review/approve`,
      "POST",
      { reviewId },
      ctx.asGabriel,
    );
    expect(approval.status).toBe(409);
    const changes = await json(
      `/api/v1/tasks/${task.id}/review/request-changes`,
      "POST",
      { reviewId, comment: "falta" },
      ctx.asGabriel,
    );
    expect(changes.status).toBe(409);
    expect(await completions(ctx.asLucas, task.id)).toEqual([]);
    // NOTE: and the refused answer has it ended, as the sweep would have (Codex r12 on #262).
    expect((await reviewEnded(reviewId as string)).outcome).toBe("CLOSED");
    expect(
      ((await readTask(ctx.asLucas, task.id)) as ReviewTask).review,
    ).toBeNull();
    const last = (await reviewActivities(task.id)).at(-1);
    expect(last?.meta).toMatchObject({ reason: "occurrence_changed" });
    expect(await sweepReviews()).toBe(0);
  });

  // NOTE: a request from before the column knows no occurrence, and is answered as it always was.
  test("a request with no occurrence recorded is not checked", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    const asked = await inReview(ctx, task);
    const row = await prisma.taskWait.findUniqueOrThrow({
      where: { id: BigInt(asked.review?.id as string) },
    });
    expect(row.afterCompletionId).toBe(0n);
    await prisma.taskWait.update({
      where: { id: row.id },
      data: { afterCompletionId: null },
    });
    expect(await sweepReviews()).toBe(0);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
  });

  // NOTE: what does NOT change the occurrence: its dates moved, its rule changed. The request
  // stays and is answered.
  test("moving the occurrence's dates or changing the rule keeps the request, and it is approved", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    await inReview(ctx, task);
    expect(
      (await patchTask(ctx.asLucas, task.id, { dueAt: "2030-12-05" })).status,
    ).toBe(200);
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { spec: "weekly" },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    expect(await sweepReviews()).toBe(0);
    expect(
      ((await readTask(ctx.asLucas, task.id)) as ReviewTask).review,
    ).not.toBeNull();
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    expect(await completions(ctx.asLucas, task.id)).toHaveLength(2);
  });

  // NOTE: the occurrence guard (docs/recurrence.md): completing an occurrence the history already
  // holds writes nothing, so approving it has nothing to approve and the request stays for whoever
  // asked to cancel.
  test("approving an occurrence that was already completed is refused and the request stays", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    expect(
      (await patchTask(ctx.asLucas, task.id, { dueAt: "2030-12-01" })).status,
    ).toBe(200);
    await inReview(ctx, task);
    const res = await approveReview(ctx.asGabriel, task.id);
    expect(res.status).toBe(409);
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(after.isOpen).toBe(true);
    expect(day(after.dueAt)).toBe("2030-12-01");
    expect(after.review?.approver.handle).toBe("gabriel");
    expect(await completions(ctx.asLucas, task.id)).toHaveLength(1);
    expect(
      (await reviewActivities(task.id)).map((activity) => activity.action),
    ).toEqual(["review.requested"]);
  });

  test("the assignee completing by hand rolls the task and clears the request", async () => {
    const ctx = await scene();
    const task = await recurring(ctx, "daily", { dueAt: "2030-12-01" });
    await inReview(ctx, task);
    const res = await completeTask(ctx.asLucas, task.id);
    expect(res.status).toBe(200);
    const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
    expect(day(after.dueAt)).toBe("2030-12-02");
    expect(after.review).toBeNull();
    const [completion] = await completions(ctx.asLucas, task.id);
    expect(completion?.completedBy?.handle).toBe("lucas");
    expect(completion?.review).toBeNull();
    const last = (await reviewActivities(task.id)).at(-1);
    expect(last?.action).toBe("review.cleared");
    expect(last?.meta).toMatchObject({ reason: "completed" });
  });

  test("approving the last occurrence of a series closes the task for good", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx, { dueAt: "2030-12-01" });
    expect(
      (
        await json(
          `/api/v1/tasks/${task.id}/recurrence`,
          "PUT",
          { rrule: "FREQ=DAILY;COUNT=2" },
          ctx.asLucas,
        )
      ).status,
    ).toBe(200);
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    await inReview(ctx, task);
    const body = await okJson<Approved>(
      await approveReview(ctx.asGabriel, task.id),
    );
    expect(body.rolled).toBeNull();
    expect(body.task.isOpen).toBe(false);
    expect(body.task.doneById).toBe(ctx.gabriel.id.toString());
    const [completion] = await completions(ctx.asLucas, task.id);
    expect(day(completion?.occurrenceDueAt ?? null)).toBe("2030-12-02");
    expect(completion?.nextDueAt).toBeNull();
    expect(completion?.review?.approver.handle).toBe("gabriel");
  });
});
