import { afterEach, beforeEach, expect, test } from "bun:test";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { commentList } from "./helpers/collaboration";
import { rpc, toolData, toolError, withoutAvatars } from "./helpers/mcp";
import { api, createKeyByCookie, withBearer } from "./helpers/principals";
import {
  inReview,
  type ReviewTask,
  reviewActivities,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import { pinClock, releaseClock, viewOk } from "./helpers/search";
import { okJson, readTask } from "./helpers/tasks";

// NOTE: fazer-ai/projects#259, "Agents". The MCP tools against their REST twins: the same services
// with the same key, so what an agent may ask, answer and see is what its owner may.

const NOW = "2026-09-23T22:00:00-03:00";

// NOTE: fazer-ai/projects#1239. A task write answers the compact row, whose review names its people
// by handle, and only the fields that moved.
interface RowReview {
  id: string;
  approver: string;
  requestedBy: string;
  requestedAt: string;
  note: string | null;
  onApprove: string;
}

interface Written {
  task: { id: string; isOpen: boolean; review: RowReview | null };
  changed: { review?: { before: RowReview | null; after: RowReview | null } };
}

async function keys(ctx: Awaited<ReturnType<typeof scene>>) {
  const mint = async (cookie: string) =>
    (
      await createKeyByCookie(cookie, {
        name: "mcp",
        scopes: ["read", "write"],
      })
    ).token;
  return {
    gabriel: await mint(ctx.asGabriel.Cookie as string),
    lucas: await mint(ctx.asLucas.Cookie as string),
    ana: await mint(ctx.asAna.Cookie as string),
  };
}

// NOTE: the request the task has now, or an id no request has: an answer names its request
// (`reviewId`), and `reviews.stale.test.ts` is where a stale one is tested.
const idOf = async (taskId: string) =>
  (
    await prisma.taskWait.findFirst({
      where: { taskId: BigInt(taskId), resolvedAt: null },
      select: { id: true },
    })
  )?.id.toString() ?? "999999999";

describeIntegration("review requests over MCP", () => {
  beforeEach(() => pinClock(NOW));
  afterEach(() => releaseClock());

  test("the tools are listed", async () => {
    const ctx = await scene();
    const { lucas } = await keys(ctx);
    const { body } = await rpc(lucas, "tools/list");
    const listed = (
      (body.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((tool) => tool.name);
    for (const name of [
      "task_review_request",
      "task_review_approve",
      "task_review_request_changes",
      "task_review_cancel",
      "views_reviews",
    ]) {
      expect(listed).toContain(name);
    }
  });

  test("an agent asks by handle, task_get shows the request, and the approver's agent approves", async () => {
    const ctx = await scene();
    const token = await keys(ctx);
    const task = await taskOfLucas(ctx, { dueAt: "2026-09-23" });
    const asked = await toolData<Written>(token.lucas, "task_review_request", {
      taskId: `#${task.id}`,
      approverHandle: "@gabriel",
      note: "Olha a cláusula 4",
      // NOTE: the agent of an assignee would get it back by default (fazer-ai/projects#336); this
      // test is about the approval that completes.
      onApprove: "complete",
    });
    expect(asked.changed.review?.before).toBeNull();
    expect(asked.task.review).toMatchObject({
      approver: "gabriel",
      note: "Olha a cláusula 4",
      onApprove: "complete",
    });
    expect(asked.changed.review?.after).toEqual(asked.task.review);

    const got = await toolData<ReviewTask>(token.ana, "task_get", {
      taskId: task.id,
    });
    expect(got.review).toMatchObject({
      id: asked.task.review?.id,
      approver: { handle: "gabriel" },
      requestedBy: { kind: "AGENT" },
      note: "Olha a cláusula 4",
    });
    expect(withoutAvatars(await reviewOf(ctx.asAna, task.id))).toEqual(
      got.review,
    );
    expect(asked.task.review?.requestedBy).toBe(
      (got.review as { requestedBy: { handle: string } }).requestedBy.handle,
    );

    const approved = await toolData<Written & { rolled: unknown }>(
      token.gabriel,
      "task_review_approve",
      { taskId: task.id, reviewId: await idOf(task.id), note: "ok" },
    );
    expect(approved.changed.review?.before?.approver).toBe("gabriel");
    expect(approved.task.review).toBeNull();
    expect(approved.task.isOpen).toBe(false);
    // NOTE: Codex r18 on #392. The task carries the approval that just closed it, though its
    // activity is written after the answer is read: task_get reads it whole since #1239.
    expect(
      (
        await toolData<{ lastApproval: { by: { handle: string } } | null }>(
          token.gabriel,
          "task_get",
          { taskId: task.id },
        )
      ).lastApproval?.by.handle,
    ).toBe("gabriel-agente");
    expect(approved.rolled).toBeNull();
    const last = (await reviewActivities(task.id)).at(-1);
    expect(last).toMatchObject({ action: "review.approved", actorVia: "MCP" });
  });

  test("asking for changes and cancelling through the tools", async () => {
    const ctx = await scene();
    const token = await keys(ctx);
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    const changes = await toolData<Written & { comment: { id: string } }>(
      token.gabriel,
      "task_review_request_changes",
      {
        taskId: task.id,
        reviewId: await idOf(task.id),
        comment: "Trocar o prazo",
      },
    );
    expect(changes.task.review).toBeNull();
    expect(changes.task.isOpen).toBe(true);
    const comments = await commentList(ctx.asLucas, task.id);
    expect(comments.data.map((c) => [c.id, c.body])).toEqual([
      [changes.comment.id, "Trocar o prazo"],
    ]);

    await inReview(ctx, task);
    const cancelled = await toolData<Written>(
      token.lucas,
      "task_review_cancel",
      { taskId: task.id },
    );
    expect(cancelled.changed.review?.before?.approver).toBe("gabriel");
    expect(cancelled.task.review).toBeNull();
    expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(true);
  });

  test("the tools refuse what the routes refuse, with the same codes", async () => {
    const ctx = await scene();
    const token = await keys(ctx);
    const task = await taskOfLucas(ctx);
    expect(
      (
        await toolError(token.lucas, "task_review_request", {
          taskId: task.id,
          approverHandle: "lucas-agente",
        })
      ).code,
    ).toBe("unprocessable");
    expect(
      (
        await toolError(token.lucas, "task_review_request", {
          taskId: task.id,
          approverHandle: "ninguem",
        })
      ).code,
    ).toBe("unprocessable");
    expect(
      (
        await toolError(token.lucas, "task_review_request", {
          taskId: task.id,
        })
      ).code,
    ).toBe("invalid_arguments");
    expect(
      (
        await toolError(token.gabriel, "task_review_approve", {
          taskId: task.id,
          reviewId: await idOf(task.id),
        })
      ).code,
    ).toBe("conflict");

    await inReview(ctx, task);
    for (const name of ["task_review_approve", "task_review_cancel"]) {
      expect(
        (
          await toolError(token.ana, name, {
            taskId: task.id,
            reviewId: await idOf(task.id),
          })
        ).code,
      ).toBe("forbidden");
    }
    expect(
      (
        await toolError(token.ana, "task_review_request_changes", {
          taskId: task.id,
          reviewId: await idOf(task.id),
          comment: "x",
        })
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await toolError(token.gabriel, "task_review_approve", {
          taskId: "999999",
          reviewId: await idOf("999999"),
        })
      ).code,
    ).toBe("not_found");
    expect((await reviewOf(ctx.asLucas, task.id))?.approver.handle).toBe(
      "gabriel",
    );
  });

  test("views_today, views_counts and views_reviews answer what the routes answer", async () => {
    const ctx = await scene();
    const token = await keys(ctx);
    const first = await taskOfLucas(ctx, { title: "um", dueAt: "2026-09-23" });
    const second = await taskOfLucas(ctx, { title: "dois" });
    await taskOfLucas(ctx, { title: "três", dueAt: "2026-09-23" });
    await inReview(ctx, first);
    await inReview(ctx, second);

    for (const who of ["gabriel", "lucas"] as const) {
      const headers = withBearer(token[who]);
      expect(await toolData(token[who], "views_today")).toEqual(
        compactTasksIn(await viewOk(headers, "today")),
      );
      expect(await toolData(token[who], "views_counts")).toEqual(
        await viewOk(headers, "counts"),
      );
      for (const waitingOn of ["me", "others"]) {
        expect(
          await toolData(token[who], "views_reviews", { waitingOn }),
        ).toEqual(
          compactTasksIn(
            await okJson(
              await api(`/api/v1/views/reviews?waitingOn=${waitingOn}`, {
                headers,
              }),
            ),
          ),
        );
      }
    }
    const onMe = await toolData<{ data: ReviewTask[]; total: number }>(
      token.gabriel,
      "views_reviews",
      { waitingOn: "me" },
    );
    expect(onMe.data.map((task) => task.title)).toEqual(["um", "dois"]);
    const today = await toolData<{
      counts: { todayTotal: number; awaitingReview: number; waiting: number };
    }>(token.lucas, "views_today");
    expect(today.counts).toMatchObject({
      todayTotal: 1,
      awaitingReview: 0,
      waiting: 2,
    });
  });
});
