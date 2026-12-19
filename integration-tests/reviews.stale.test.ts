import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { commentList } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  inReview,
  type ReviewTask,
  reviewActivities,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import { okJson, readTask, TASKS } from "./helpers/tasks";

// NOTE: fazer-ai/projects#260, Codex r5 on #262. An answer is to the request the caller saw, named
// by its id. A panel left open on request A must not approve, send back or cancel request B, made
// on the same task after A ended: approving B could complete the next occurrence of a recurring
// task, and asking for changes would attach to B what was written about A. The server checks the
// id under the task's lock and refuses a mismatch with a 409.

type Scene = Awaited<ReturnType<typeof scene>>;

const approve = (headers: Record<string, string>, id: string, body: unknown) =>
  json(`${TASKS}/${id}/review/approve`, "POST", body, headers);
const sendBack = (headers: Record<string, string>, id: string, body: unknown) =>
  json(`${TASKS}/${id}/review/request-changes`, "POST", body, headers);
const cancel = (
  headers: Record<string, string>,
  id: string,
  reviewId?: string,
) =>
  api(`${TASKS}/${id}/review${reviewId ? `?reviewId=${reviewId}` : ""}`, {
    method: "DELETE",
    headers,
  });

// NOTE: request A, cancelled, then request B to the same approver: what a panel still showing A
// would answer.
async function replaced(ctx: Scene, body: Record<string, unknown> = {}) {
  const task = await taskOfLucas(ctx, body);
  const first = (await inReview(ctx, task)).review?.id as string;
  expect((await cancel(ctx.asLucas, task.id, first)).status).toBe(200);
  const second = (await inReview(ctx, task)).review?.id as string;
  expect(second).not.toBe(first);
  return { task, first, second };
}

const actions = async (taskId: string) =>
  (await reviewActivities(taskId)).map((activity) => activity.action);

describeIntegration(
  "review requests: an answer names the request it is for",
  () => {
    test("approving the request that ended, with another open on the task, is refused and completes nothing", async () => {
      const ctx = await scene();
      const { task, first, second } = await replaced(ctx, {
        dueAt: "2030-01-10",
      });
      expect(
        (
          await json(
            `${TASKS}/${task.id}/recurrence`,
            "PUT",
            { spec: "daily" },
            ctx.asLucas,
          )
        ).status,
      ).toBe(200);
      const before = await readTask(ctx.asLucas, task.id);
      const stale = await approve(ctx.asGabriel, task.id, { reviewId: first });
      expect(stale.status).toBe(409);
      const after = (await readTask(ctx.asLucas, task.id)) as ReviewTask;
      expect(after.dueAt).toBe(before.dueAt);
      expect(after.review?.id).toBe(second);
      expect(await actions(task.id)).toEqual([
        "review.requested",
        "review.canceled",
        "review.requested",
      ]);
      // NOTE: and the request on screen now is answered by its own id.
      const fresh = await approve(ctx.asGabriel, task.id, { reviewId: second });
      expect(fresh.status).toBe(200);
      expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
    });

    test("asking for changes on the request that ended is refused and writes no comment", async () => {
      const ctx = await scene();
      const { task, first, second } = await replaced(ctx);
      const stale = await sendBack(ctx.asGabriel, task.id, {
        reviewId: first,
        comment: "Escrito para o primeiro pedido",
      });
      expect(stale.status).toBe(409);
      expect((await commentList(ctx.asLucas, task.id)).data).toEqual([]);
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
      const fresh = await sendBack(ctx.asGabriel, task.id, {
        reviewId: second,
        comment: "Para o segundo",
      });
      expect(fresh.status).toBe(200);
    });

    test("cancelling the request that ended leaves the one that replaced it, and with none open it is still a no-op", async () => {
      const ctx = await scene();
      const { task, first, second } = await replaced(ctx);
      expect((await cancel(ctx.asLucas, task.id, first)).status).toBe(409);
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
      expect((await cancel(ctx.asLucas, task.id, second)).status).toBe(200);
      expect(await reviewOf(ctx.asLucas, task.id)).toBeNull();
      // NOTE: idempotent as before: nothing open, nothing to disagree with.
      expect((await cancel(ctx.asLucas, task.id, second)).status).toBe(200);
      expect((await cancel(ctx.asLucas, task.id)).status).toBe(200);
      expect((await cancel(ctx.asLucas, task.id, "not-an-id")).status).toBe(
        422,
      );
    });

    test("approving and asking for changes need the id; without it, or with one that is not an id, nothing is answered", async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const { review } = await inReview(ctx, task);
      for (const body of [{}, { reviewId: "abc" }]) {
        expect((await approve(ctx.asGabriel, task.id, body)).status).toBe(422);
        expect(
          (await sendBack(ctx.asGabriel, task.id, { ...body, comment: "x" }))
            .status,
        ).toBe(422);
      }
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(review?.id);
      // NOTE: an id that names no request of this task is a mismatch like any other.
      expect(
        (await approve(ctx.asGabriel, task.id, { reviewId: "999999" })).status,
      ).toBe(409);
    });

    test("a replay of the same Idempotency-Key answers the first result, not a 409 for a request that is gone", async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const { review } = await inReview(ctx, task);
      const headers = {
        ...ctx.asGabriel,
        "Idempotency-Key": "aprovar-uma-vez",
      };
      const first = await approve(headers, task.id, { reviewId: review?.id });
      expect(first.status).toBe(200);
      const body = await first.json();
      const again = await approve(headers, task.id, { reviewId: review?.id });
      expect(again.status).toBe(200);
      expect((await again.json()).completionId).toBe(body.completionId);
      // NOTE: without the key it is a new call, about a request that is no longer open.
      expect(
        (await approve(ctx.asGabriel, task.id, { reviewId: review?.id }))
          .status,
      ).toBe(409);
    });

    test("whose answer it is comes first: someone who is neither party is a 403 with any id, never told which request is open", async () => {
      const ctx = await scene();
      const { task, first, second } = await replaced(ctx);
      for (const reviewId of [first, second]) {
        expect((await cancel(ctx.asAna, task.id, reviewId)).status).toBe(403);
        expect((await approve(ctx.asAna, task.id, { reviewId })).status).toBe(
          403,
        );
        expect(
          (await sendBack(ctx.asAna, task.id, { reviewId, comment: "x" }))
            .status,
        ).toBe(403);
      }
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
    });

    test("the id is part of what a cancellation asks: the same key with another id is another request, not a replay", async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const first = (await inReview(ctx, task)).review?.id as string;
      const headers = {
        ...ctx.asLucas,
        "Idempotency-Key": "cancelar-o-primeiro",
      };
      expect((await cancel(headers, task.id, first)).status).toBe(200);
      const second = (await inReview(ctx, task)).review?.id as string;
      // NOTE: a replay, the first answer again; the request made since is untouched.
      expect((await cancel(headers, task.id, first)).status).toBe(200);
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
      // NOTE: the same key naming the new request is a different call, refused as a reused key.
      expect((await cancel(headers, task.id, second)).status).toBe(422);
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
    });

    // NOTE: Codex r6 on #262 (P2). The id travels in the query, and the ledger hashes the query with
    // the body whatever the body is: a DELETE sent with a JSON body (`{}`) used to hash the body
    // alone, and the same key with another `reviewId` was replayed.
    test("a cancellation sent with a JSON body still has its id in what the ledger hashes", async () => {
      const ctx = await scene();
      const task = await taskOfLucas(ctx);
      const first = (await inReview(ctx, task)).review?.id as string;
      const headers = {
        ...ctx.asLucas,
        "Idempotency-Key": "cancelar-com-corpo",
      };
      const withBody = (reviewId: string) =>
        json(
          `${TASKS}/${task.id}/review?reviewId=${reviewId}`,
          "DELETE",
          {},
          headers,
        );
      expect((await withBody(first)).status).toBe(200);
      const second = (await inReview(ctx, task)).review?.id as string;
      const replay = await withBody(first);
      expect(replay.status).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect((await withBody(second)).status).toBe(422);
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
    });

    test("the tools take the same id: required to approve and to ask for changes, checked when cancelling", async () => {
      const ctx = await scene();
      const mint = async (cookie: string) =>
        (
          await createKeyByCookie(cookie, {
            name: "mcp",
            scopes: ["read", "write"],
          })
        ).token;
      const gabriel = await mint(ctx.asGabriel.Cookie as string);
      const lucas = await mint(ctx.asLucas.Cookie as string);
      const { task, first, second } = await replaced(ctx);
      const got = await toolData<ReviewTask>(gabriel, "task_get", {
        taskId: task.id,
      });
      expect(got.review?.id).toBe(second);
      expect(
        (await toolError(gabriel, "task_review_approve", { taskId: task.id }))
          .code,
      ).toBe("invalid_arguments");
      expect(
        (
          await toolError(gabriel, "task_review_request_changes", {
            taskId: task.id,
            comment: "x",
          })
        ).code,
      ).toBe("invalid_arguments");
      expect(
        (
          await toolError(gabriel, "task_review_approve", {
            taskId: task.id,
            reviewId: first,
          })
        ).code,
      ).toBe("conflict");
      expect(
        (
          await toolError(gabriel, "task_review_request_changes", {
            taskId: task.id,
            reviewId: `#${first}`,
            comment: "Para o primeiro",
          })
        ).code,
      ).toBe("conflict");
      expect(
        (
          await toolError(lucas, "task_review_cancel", {
            taskId: task.id,
            reviewId: first,
          })
        ).code,
      ).toBe("conflict");
      expect((await reviewOf(ctx.asLucas, task.id))?.id).toBe(second);
      expect((await commentList(ctx.asLucas, task.id)).data).toEqual([]);
      const approved = await toolData<{
        task: { review: unknown; isOpen: boolean };
      }>(gabriel, "task_review_approve", { taskId: task.id, reviewId: second });
      expect(approved.task.review).toBeNull();
      expect(approved.task.isOpen).toBe(false);
      void okJson;
    });
  },
);
