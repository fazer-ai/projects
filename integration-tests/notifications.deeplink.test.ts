import { beforeEach, expect, test } from "bun:test";
import { remindReviews } from "@/api/features/tasks/reviews/reviews.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  type Comment,
  people,
  postProjectComment,
  postTaskComment,
} from "./helpers/collaboration";
import { toolData } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  approveReview,
  cancelReview,
  dispatch,
  inReview,
  requestChanges,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  completeTask,
  createProject,
  createTask,
  okJson,
  patchTask,
  readTask,
  reopenTask,
  reorderTasks,
  statusNamed,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#340. A notification's `path` names the place inside the task or the
// project it is about, one row of the issue's table per case, read as the Inbox reads it (and as
// `notifications_list` does, which is the same function): the comment (`#c-<id>`), the description
// (`#descricao`), the review block (`#revisao`), or the top of the panel (no fragment).

interface Listed {
  data: Array<{
    kind: string;
    path: string | null;
    review: { event: string } | null;
  }>;
}

const inbox = async (headers: Record<string, string>) =>
  (await okJson<Listed>(await api("/api/v1/notifications", { headers }))).data;

describeIntegration("where a notification lands", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("a mention in a comment and a comment land on the comment, a mention in the description on the description, an assignment at the top", async () => {
    const { lucas, asGabriel, asLucas, asAna } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      projectId: project.id,
      title: "Revisar",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatch();
    expect(await inbox(asLucas)).toEqual([
      expect.objectContaining({ kind: "assignment", path: `/t/${task.id}` }),
    ]);

    const comment = await okJson<Comment>(
      await postTaskComment(asAna, task.id, { body: "@lucas olha isso" }),
      201,
    );
    await dispatch();
    expect((await inbox(asLucas))[0]).toEqual(
      expect.objectContaining({
        kind: "mention",
        path: `/t/${task.id}#c-${comment.id}`,
      }),
    );
    // NOTE: whoever created the task follows it, and hears the comment as a comment.
    expect((await inbox(asGabriel))[0]).toEqual(
      expect.objectContaining({
        kind: "comment",
        path: `/t/${task.id}#c-${comment.id}`,
      }),
    );

    expect(
      (
        await patchTask(asGabriel, task.id, {
          description: "Antes de sexta, @lucas confere os valores",
        })
      ).status,
    ).toBe(200);
    await dispatch();
    expect((await inbox(asLucas))[0]).toEqual(
      expect.objectContaining({
        kind: "mention",
        path: `/t/${task.id}#descricao`,
      }),
    );

    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "mcp",
      scopes: ["read"],
    });
    const mcp = await toolData<Listed>(key.token, "notifications_list", {});
    expect(mcp.data.map((row) => row.path)).toEqual([
      `/t/${task.id}#descricao`,
      `/t/${task.id}#c-${comment.id}`,
      `/t/${task.id}`,
    ]);
  });

  test("a comment and a mention on a project land on the project's comment", async () => {
    const { asGabriel, asLucas, asAna } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const mention = await okJson<Comment>(
      await postProjectComment(asAna, project.id, {
        body: "@lucas o que acha do escopo?",
      }),
      201,
    );
    await dispatch();
    expect(await inbox(asLucas)).toEqual([
      expect.objectContaining({
        kind: "mention",
        path: `/p/${project.id}#c-${mention.id}`,
      }),
    ]);
    // NOTE: mentioned, Lucas follows the thread now, and the next comment reaches him as one.
    const reply = await okJson<Comment>(
      await postProjectComment(asGabriel, project.id, { body: "Fechado." }),
      201,
    );
    await dispatch();
    expect((await inbox(asLucas))[0]).toEqual(
      expect.objectContaining({
        kind: "comment",
        path: `/p/${project.id}#c-${reply.id}`,
      }),
    );
  });

  type Scene = Awaited<ReturnType<typeof scene>>;
  type Told = { to: "gabriel" | "lucas"; taskId: string };
  const asked = async (ctx: Scene) => {
    const task = await taskOfLucas(ctx);
    const after = await inReview(ctx, task);
    return { task, reviewId: after.review?.id as string };
  };
  const backdated = async (ctx: Scene, createdAt: Date) => {
    const made = await asked(ctx);
    await prisma.taskWait.update({
      where: { id: BigInt(made.reviewId) },
      data: { createdAt },
    });
    return made;
  };
  const REVIEW_BLOCK: Array<[string, (ctx: Scene) => Promise<Told>]> = [
    [
      "requested",
      async (ctx) => ({ to: "gabriel", taskId: (await asked(ctx)).task.id }),
    ],
    [
      "nudged",
      async (ctx) => {
        const { task, reviewId } = await backdated(
          ctx,
          new Date(Date.now() - 2 * 86_400_000),
        );
        expect(
          (
            await json(
              `/api/v1/tasks/${task.id}/review/nudge`,
              "POST",
              { reviewId },
              ctx.asLucas,
            )
          ).status,
        ).toBe(200);
        return { to: "gabriel", taskId: task.id };
      },
    ],
    [
      "reminder",
      async (ctx) => {
        const { task } = await backdated(
          ctx,
          new Date("2026-10-05T10:00:00-03:00"),
        );
        expect(await remindReviews(new Date("2026-10-07T09:05:00-03:00"))).toBe(
          1,
        );
        return { to: "gabriel", taskId: task.id };
      },
    ],
    [
      "approved",
      async (ctx) => {
        const { task } = await asked(ctx);
        expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
        return { to: "lucas", taskId: task.id };
      },
    ],
    [
      "canceled",
      async (ctx) => {
        const { task } = await asked(ctx);
        expect((await cancelReview(ctx.asLucas, task.id)).status).toBe(200);
        return { to: "gabriel", taskId: task.id };
      },
    ],
    [
      "stalled",
      async (ctx) => {
        const { task } = await backdated(
          ctx,
          new Date("2026-10-05T10:00:00-03:00"),
        );
        expect(await remindReviews(new Date("2026-10-12T09:05:00-03:00"))).toBe(
          2,
        );
        return { to: "lucas", taskId: task.id };
      },
    ],
  ];

  test.each(REVIEW_BLOCK)(
    "a review %s notification lands on the review block",
    async (event, make) => {
      const ctx = await scene();
      const { to, taskId } = await make(ctx);
      await dispatch();
      const told = await inbox(to === "gabriel" ? ctx.asGabriel : ctx.asLucas);
      const said = told.filter(
        (row) => row.kind === "review" && row.review?.event === event,
      );
      expect(said.map((row) => row.path)).toEqual([`/t/${taskId}#revisao`]);
    },
  );

  // NOTE: the holdout verifier on #356. Approving completes the task, and the review block an
  // approval lands on goes with the request: the closed task carries who approved it and when, which
  // is the block the panel keeps. A reopened task, and a request that ended any other way, carry none.
  // NOTE: Codex r16 on #392. A request set to return, completed by hand by its approver, is
  // approved with that completion: the closed task carries the approval.
  test("a return request the approver completes by hand carries the approval", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, ctx.gabriel.id, ctx.asLucas, "return");
    expect((await completeTask(ctx.asGabriel, task.id)).status).toBe(200);
    const closed = await readTask(ctx.asLucas, task.id);
    expect(closed.isOpen).toBe(false);
    expect(closed.lastApproval?.by.handle).toBe(ctx.gabriel.handle);
  });

  // NOTE: Codex r17 on #392. An approval that returned the task closed nothing: the approver
  // completing it right after is a closing of its own.
  test("an approval that returned the task, then completed at once, carries no approval", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task, ctx.gabriel.id, ctx.asLucas, "return");
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(true);
    expect((await completeTask(ctx.asGabriel, task.id)).status).toBe(200);
    const closed = await readTask(ctx.asLucas, task.id);
    expect(closed.isOpen).toBe(false);
    expect(closed.lastApproval).toBeNull();
  });

  // NOTE: Codex r15 on #392. The approver reopens and completes the task at once, by hand: that
  // closing is the hand's, not the approval's, however close in time and by the same person.
  test("a task the approver reopened and completed at once carries no approval", async () => {
    const ctx = await scene();
    const { task } = await asked(ctx);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    expect((await reopenTask(ctx.asGabriel, task.id)).status).toBe(200);
    expect((await completeTask(ctx.asGabriel, task.id)).status).toBe(200);
    const closed = await readTask(ctx.asLucas, task.id);
    expect(closed.isOpen).toBe(false);
    expect(closed.lastApproval).toBeNull();
  });

  // NOTE: Codex r21 on #392. Canceling an approved task undoes the completion the approval made: its
  // own answer, by a PATCH or a drop on the board, carries no approval, nor does a read after.
  test("an approved task moved to a canceled status answers with no approval", async () => {
    const ctx = await scene();
    const { task } = await asked(ctx);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    const canceled = await statusNamed(ctx.asLucas, "Cancelado");
    const moved = await okJson<Task>(
      await patchTask(ctx.asLucas, task.id, { statusId: canceled.id }),
    );
    expect(moved.isOpen).toBe(false);
    expect(moved.lastApproval).toBeNull();
    expect((await readTask(ctx.asLucas, task.id)).lastApproval).toBeNull();

    const dropped = await asked(ctx);
    expect((await approveReview(ctx.asGabriel, dropped.task.id)).status).toBe(
      200,
    );
    const res = await reorderTasks(ctx.asLucas, {
      ids: [dropped.task.id],
      statusId: canceled.id,
    });
    const { data } = await okJson<{ data: Task[] }>(res);
    expect(data.map((row) => row.lastApproval)).toEqual([null]);
  });

  // NOTE: Codex r22 on #392. An approval that rolled a series closed nothing: the occurrence
  // completed by hand after it, the last one, closes the task, and the approval is not its.
  test("a series an approval rolled, closed by hand on its last occurrence, carries no approval", async () => {
    const ctx = await scene();
    // NOTE: a week from today, not a fixed day: a series whose two days already went by is refused
    // (the same expiry as #1017's).
    const inAWeek = new Date(Date.now() + 7 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const task = await taskOfLucas(ctx, { dueAt: inAWeek });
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
    await inReview(ctx, task);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    expect((await readTask(ctx.asLucas, task.id)).isOpen).toBe(true);
    const { task: closed } = await okJson<{ task: Task }>(
      await completeTask(ctx.asLucas, task.id),
    );
    expect(closed.isOpen).toBe(false);
    expect(closed.lastApproval).toBeNull();
    expect((await readTask(ctx.asLucas, task.id)).lastApproval).toBeNull();
  });

  test("a task closed by an approval carries who approved it; reopened, or closed otherwise, none", async () => {
    const ctx = await scene();
    const { task } = await asked(ctx);
    expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
    const approved = await readTask(ctx.asLucas, task.id);
    expect(approved.isOpen).toBe(false);
    expect(approved.lastApproval?.by.handle).toBe(ctx.gabriel.handle);
    expect(approved.lastApproval?.approvedAt).toEqual(expect.any(String));
    expect((await reopenTask(ctx.asLucas, task.id)).status).toBe(200);
    expect((await readTask(ctx.asLucas, task.id)).lastApproval).toBeNull();
    // NOTE: Codex r14 on #392. Closed again some other way, the old approval is not this closing's.
    expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
    const again = await readTask(ctx.asLucas, task.id);
    expect(again.isOpen).toBe(false);
    expect(again.lastApproval).toBeNull();

    const other = await asked(ctx);
    expect((await cancelReview(ctx.asLucas, other.task.id)).status).toBe(200);
    expect((await completeTask(ctx.asLucas, other.task.id)).status).toBe(200);
    const closed = await readTask(ctx.asLucas, other.task.id);
    expect(closed.isOpen).toBe(false);
    expect(closed.lastApproval).toBeNull();
  });

  test("a request for changes lands on the comment that carries it", async () => {
    const ctx = await scene();
    const task = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Da Ana, pedida pelo Lucas",
      assigneeIds: [ctx.ana.id.toString()],
    });
    await inReview(ctx, task);
    const { comment } = await okJson<{ comment: Comment }>(
      await requestChanges(ctx.asGabriel, task.id, {
        comment: "Falta o anexo do contrato",
      }),
    );
    await dispatch();
    for (const headers of [ctx.asAna, ctx.asLucas]) {
      const said = (await inbox(headers)).filter(
        (row) => row.review?.event === "changes_requested",
      );
      expect(said.map((row) => row.path)).toEqual([
        `/t/${task.id}#c-${comment.id}`,
      ]);
    }
  });
});
