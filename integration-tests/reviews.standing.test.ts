import { expect, test } from "bun:test";
import { ReviewConflictError } from "@/api/features/tasks/reviews/reviews.rules";
import { approveReview } from "@/api/features/tasks/reviews/reviews.service";
import {
  describeIntegration,
  prisma,
  resetUsers,
} from "@/tests/utils/integration-db";
import { holdTransaction, waitForLockWaiters } from "./helpers/collaboration";
import { json } from "./helpers/principals";
import {
  cancelReview,
  inReview,
  type ReviewTask,
  requestReview,
  reviewActivities,
  reviewEnded,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import { agentWithKey, okJson, readTask, TASKS } from "./helpers/tasks";

// NOTE: fazer-ai/projects#260, Codex r12 on #262. Whether a request still stands is ONE question
// (`lapseOf`): the task open and not in the trash, on the occurrence the request was made on, its
// named approver active and still seeing it. The sweep asks it to end what no longer stands, and
// an answer (approve, ask for changes) asks the same, under the task's lock, before it is taken:
// between "it stopped standing" and "the sweep ended it" no answer goes through. Each condition
// is tried here with no sweep and no dispatcher run by the test. The answer is a 409 that writes
// nothing, and the request is then ended as the sweep ends it, by itself.

type Scene = Awaited<ReturnType<typeof scene>>;

const approve = (
  headers: Record<string, string>,
  id: string,
  reviewId: string,
) => json(`${TASKS}/${id}/review/approve`, "POST", { reviewId }, headers);
const sendBack = (
  headers: Record<string, string>,
  id: string,
  reviewId: string,
) =>
  json(
    `${TASKS}/${id}/review/request-changes`,
    "POST",
    { reviewId, comment: "falta" },
    headers,
  );

const waitRow = (reviewId: string) =>
  prisma.taskWait.findUniqueOrThrow({ where: { id: BigInt(reviewId) } });

async function refusedBoth(
  ctx: Scene,
  headers: Record<string, string>,
  taskId: string,
  reviewId: string,
) {
  expect((await approve(headers, taskId, reviewId)).status).toBe(409);
  expect((await sendBack(headers, taskId, reviewId)).status).toBe(409);
  const task = await readTask(ctx.asLucas, taskId);
  expect(task.isOpen).toBe(true);
  expect(task.doneAt).toBeNull();
}

describeIntegration(
  "an answer is taken only for a request that still stands",
  () => {
    test("the agent it was asked of is deactivated: its owner and a sibling agent are refused, and the request ends as access lost", async () => {
      const ctx = await scene();
      const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
      const sibling = await agentWithKey(ctx.asGabriel, "gabriel-claude");
      const task = await taskOfLucas(ctx);
      const asked = await inReview(ctx, task, BigInt(reviewer.id));
      const reviewId = asked.review?.id as string;
      // NOTE: through the app, whose own clean-up waits on the dispatcher: this is the window.
      expect(
        (
          await json(
            `/api/v1/agents/${reviewer.id}`,
            "PATCH",
            { deactivated: true },
            ctx.asGabriel,
          )
        ).status,
      ).toBe(200);
      expect((await waitRow(reviewId)).resolvedAt).toBeNull();
      // NOTE: someone who is not the approver's person is told so, as always, before anything
      // is said about the request, and their try ends nothing.
      expect((await approve(ctx.asAna, task.id, reviewId)).status).toBe(403);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await waitRow(reviewId)).resolvedAt).toBeNull();
      await refusedBoth(ctx, ctx.asGabriel, task.id, reviewId);
      await refusedBoth(ctx, sibling.headers, task.id, reviewId);
      const row = await reviewEnded(reviewId);
      expect(row.outcome).toBe("ACCESS_LOST");
      expect(row.resolvedById).toBeNull();
      expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
      const cleared = (await reviewActivities(task.id)).filter(
        (activity) => activity.action === "review.cleared",
      );
      expect(cleared).toHaveLength(1);
      expect(cleared[0]?.meta).toMatchObject({
        event: "access_lost",
        notifyUserIds: [ctx.lucas.id.toString()],
      });
      // NOTE: and no comment was left by the refused "ask for changes".
      expect(
        await prisma.comment.count({
          where: { entityType: "TASK", entityId: BigInt(task.id) },
        }),
      ).toBe(0);
    });

    test("the person it was asked of is deactivated: their agent is refused the same", async () => {
      const ctx = await scene();
      const agent = await agentWithKey(ctx.asGabriel, "gabriel-claude");
      const task = await taskOfLucas(ctx);
      const asked = await inReview(ctx, task);
      const reviewId = asked.review?.id as string;
      // NOTE: only the person's row: the agent's key still authenticates in this window.
      await prisma.user.update({
        where: { id: ctx.gabriel.id },
        data: { deactivatedAt: new Date() },
      });
      const answer = await approve(agent.headers, task.id, reviewId);
      // NOTE: refused one way or the other (the key of an agent whose owner is gone may not get in
      // at all); what matters is that nothing was completed.
      expect([401, 403, 404, 409]).toContain(answer.status);
      expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(true);
    });

    test("the task was closed with no hook: refused, and the request ends as closed", async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const asked = await inReview(ctx, task);
      const reviewId = asked.review?.id as string;
      const canceled = await prisma.taskStatus.findFirstOrThrow({
        where: { category: "CANCELED" },
      });
      await prisma.task.update({
        where: { id: BigInt(task.id) },
        data: { statusId: canceled.id },
      });
      expect((await approve(ctx.asGabriel, task.id, reviewId)).status).toBe(
        409,
      );
      expect((await sendBack(ctx.asGabriel, task.id, reviewId)).status).toBe(
        409,
      );
      expect((await reviewEnded(reviewId)).outcome).toBe("CLOSED");
    });

    // NOTE: the reasons have an order, the task's own state before the approver's: a request on
    // another occurrence whose approver is also gone ends as the occurrence's.
    test("two reasons at once: the occurrence comes before the approver", async () => {
      const ctx = await scene();
      const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
      const task = await taskOfLucas(ctx);
      const asked = await inReview(ctx, task, BigInt(reviewer.id));
      const reviewId = asked.review?.id as string;
      await prisma.taskWait.update({
        where: { id: BigInt(reviewId) },
        data: { afterCompletionId: 999_999n },
      });
      await prisma.user.update({
        where: { id: BigInt(reviewer.id) },
        data: { deactivatedAt: new Date() },
      });
      expect((await approve(ctx.asGabriel, task.id, reviewId)).status).toBe(
        409,
      );
      expect((await reviewEnded(reviewId)).outcome).toBe("CLOSED");
      expect((await reviewActivities(task.id)).at(-1)?.meta).toMatchObject({
        reason: "occurrence_changed",
      });
    });

    // NOTE: the requester's side, decided: a request is not ended because who asked is gone. The
    // work is still waiting on the approver, who answers as before; the requester's person (or a
    // sibling agent) can still cancel what an agent of theirs, now deactivated, asked for.
    // Cancelling is never held to the question above: it only ends the request.
    test("who asked is deactivated: the approver still answers, and the requester's owner still cancels", async () => {
      const ctx = await scene();
      const asker = await agentWithKey(ctx.asLucas, "lucas-n8n");
      const first = await taskOfLucas(ctx);
      const second = await taskOfLucas(ctx, { title: "Outra" });
      const requests: string[] = [];
      for (const task of [first, second]) {
        const { task: after } = await okJson<{ task: ReviewTask }>(
          await requestReview(asker.headers, task.id, {
            approverId: ctx.gabriel.id.toString(),
          }),
          201,
        );
        requests.push(after.review?.id as string);
      }
      await prisma.user.update({
        where: { id: BigInt(asker.id) },
        data: { deactivatedAt: new Date() },
      });
      expect(
        (await approve(ctx.asGabriel, first.id, requests[0] as string)).status,
      ).toBe(200);
      expect((await cancelReview(ctx.asLucas, second.id)).status).toBe(200);
      expect((await waitRow(requests[1] as string)).outcome).toBe("CANCELED");
    });

    // NOTE: and a lapsed request can still be cancelled by who asked, which ends it as cancelled.
    test("who asked cancels a request that no longer stands", async () => {
      const ctx = await scene();
      const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
      const task = await taskOfLucas(ctx);
      const asked = await inReview(ctx, task, BigInt(reviewer.id));
      await prisma.user.update({
        where: { id: BigInt(reviewer.id) },
        data: { deactivatedAt: new Date() },
      });
      expect((await cancelReview(ctx.asLucas, task.id)).status).toBe(200);
      expect((await waitRow(asked.review?.id as string)).outcome).toBe(
        "CANCELED",
      );
    });
  },
);

// NOTE: fazer-ai/projects#471. A refused answer ends its request past the response (`endLater`), so
// that ending can still be inside its transaction when the next test empties the tables: it holds
// the task and wants the people, the reset holds the people and wants the task, and Postgres
// ends one of them as a deadlock (CI on #446). The answer is refused here inside a transaction kept
// open, so the ending queues on the task, holding it; the reset is started then, and has to wait
// for that ending before it empties anything.
describeIntegration(
  "the reset between tests and a refused answer's ending",
  () => {
    test("the reset waits for an ending still in its transaction, and neither deadlocks", async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const asked = await inReview(ctx, task);
      const canceled = await prisma.taskStatus.findFirstOrThrow({
        where: { category: "CANCELED" },
      });
      await prisma.task.update({
        where: { id: BigInt(task.id) },
        data: { statusId: canceled.id },
      });
      const answering = holdTransaction(async (tx) => {
        const refused = await approveReview(
          BigInt(task.id),
          { reviewId: BigInt(asked.review?.id as string) },
          {
            viewer: {
              userId: ctx.gabriel.id,
              visibleAs: ctx.gabriel.id,
              isAdmin: false,
              orgId: 1n,
            },
            via: "WEB",
            kind: "HUMAN",
            timezone: "America/Sao_Paulo",
          },
          tx,
        ).then(
          () => null,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(ReviewConflictError);
      });
      await answering.held;
      await waitForLockWaiters(1);
      const reset = resetUsers().then(
        () => null,
        (error: unknown) => error,
      );
      // NOTE: without the wait the reset queues on the people at once, and this is the deadlock; with
      // it nothing more queues, so the ending is let go after a second either way.
      await waitForLockWaiters(2, 1_000).catch(() => {});
      answering.release();
      await answering.done;
      expect(await reset).toBeNull();
    });
  },
);
