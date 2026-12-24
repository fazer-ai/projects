import { beforeEach, expect, test } from "bun:test";
import {
  remindReviews,
  sweepReviews,
} from "@/api/features/tasks/reviews/reviews.service";
import { REVIEW_EVENTS } from "@/shared/notifications";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  approveReview,
  cancelReview,
  dispatch,
  inReview,
  requestChanges,
  reviewEnded,
  reviewNotificationsOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  agentWithKey,
  completeTask,
  createTask,
  okJson,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#259. Who hears about a review request, through the dispatcher every other
// notification goes through: the approver when it is made and when it stops being needed, the
// requester and the assignees when it is answered, and the requester when the approver loses the
// task. Never the person who did it, and never someone who cannot see the task.

interface InboxItem {
  kind: string;
  review: { event: string } | null;
  actor: { handle: string } | null;
  task: { id: string; title: string } | null;
  excerpt: string | null;
  path: string | null;
}

async function inbox(headers: Record<string, string>) {
  return okJson<{ data: InboxItem[]; unread: number }>(
    await api("/api/v1/notifications", { headers }),
  );
}

const events = async (userId: bigint) =>
  (await reviewNotificationsOf(userId)).map(
    (row) => `${row.kind}:${row.event}`,
  );

describeIntegration("review request notifications", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("the approver hears about the request, once, and the requester does not", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await dispatch();
    await prisma.notification.deleteMany();
    await inReview(ctx, task);
    await dispatch();
    expect(await events(ctx.gabriel.id)).toEqual(["review:requested"]);
    expect(await events(ctx.lucas.id)).toEqual([]);
    expect(await events(ctx.ana.id)).toEqual([]);
    await dispatch();
    expect(await prisma.notification.count()).toBe(1);

    const { data, unread } = await inbox(ctx.asGabriel);
    expect(unread).toBe(1);
    expect(data[0]).toMatchObject({
      kind: "review",
      review: { event: "requested" },
      actor: { handle: "lucas" },
      task: { id: task.id, title: "Fechar a proposta" },
      path: `/t/${task.id}#revisao`,
    });
    const filtered = await okJson<{ data: InboxItem[] }>(
      await api("/api/v1/notifications?kind=review", {
        headers: ctx.asGabriel,
      }),
    );
    expect(filtered.data).toHaveLength(1);
  });

  test("asking for changes tells the assignees and the requester, once each, with the comment", async () => {
    const ctx = await scene();
    const task = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Da Ana, pedida pelo Lucas",
      assigneeIds: [ctx.ana.id.toString()],
    });
    await inReview(ctx, task);
    await dispatch();
    await prisma.notification.deleteMany();
    expect(
      (
        await requestChanges(ctx.asGabriel, task.id, {
          comment: "Falta o anexo do contrato",
        })
      ).status,
    ).toBe(200);
    await dispatch();
    expect(await events(ctx.ana.id)).toEqual(["review:changes_requested"]);
    expect(await events(ctx.lucas.id)).toEqual(["review:changes_requested"]);
    expect(await events(ctx.gabriel.id)).toEqual([]);
    const { data } = await inbox(ctx.asAna);
    expect(data[0]).toMatchObject({
      kind: "review",
      review: { event: "changes_requested" },
      actor: { handle: "gabriel" },
      excerpt: "Falta o anexo do contrato",
    });
  });

  // NOTE: Codex r7 on #262. The text is a comment like any other, mentions included: someone
  // mentioned who is neither assigned nor the requester hears the mention, and someone the
  // comment reaches for two reasons (assigned and mentioned) hears it once, as the review.
  test("a mention in the changes comment notifies like any comment's, and nobody hears the same comment twice", async () => {
    const ctx = await scene();
    const task = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Do Lucas",
      assigneeIds: [ctx.lucas.id.toString()],
    });
    await inReview(ctx, task);
    await dispatch();
    await prisma.notification.deleteMany();
    expect(
      (
        await requestChanges(ctx.asGabriel, task.id, {
          comment: "@lucas falta o anexo; @ana confere o valor",
        })
      ).status,
    ).toBe(200);
    await dispatch();
    const kinds = async (userId: bigint) =>
      (
        await prisma.notification.findMany({
          where: { userId, channel: "WEB" },
          orderBy: { id: "asc" },
          select: { kind: true },
        })
      ).map((row) => row.kind);
    expect(await kinds(ctx.ana.id)).toEqual(["mention"]);
    expect(await kinds(ctx.lucas.id)).toEqual(["review"]);
    expect(await kinds(ctx.gabriel.id)).toEqual([]);
  });

  // NOTE: fazer-ai/projects#260. A notification belongs to a person, and an agent reads its
  // owner's: an assignee that is an agent is told through the person it works for.
  test("asking for changes reaches an assignee that is an agent, in its owner's notifications", async () => {
    const ctx = await scene();
    const agent = await agentWithKey(ctx.asAna, "ana-executora");
    const task = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Do agente da Ana",
      assigneeIds: [agent.id],
    });
    await inReview(ctx, task);
    await dispatch();
    await prisma.notification.deleteMany();
    expect(
      (
        await requestChanges(ctx.asGabriel, task.id, {
          comment: "Falta o anexo do contrato",
        })
      ).status,
    ).toBe(200);
    await dispatch();
    expect(await events(ctx.ana.id)).toEqual(["review:changes_requested"]);
    expect(await events(ctx.lucas.id)).toEqual(["review:changes_requested"]);
    const { data } = await inbox(agent.headers);
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      kind: "review",
      review: { event: "changes_requested" },
      actor: { handle: "gabriel" },
      task: { id: task.id },
    });
  });

  // NOTE: the approver's own agent doing the work is the approver again: nothing to tell them.
  test("asking for changes on a task assigned to the approver's own agent tells the approver nothing", async () => {
    const ctx = await scene();
    const agent = await agentWithKey(ctx.asGabriel, "gabriel-executor");
    const task = await createTask(ctx.asLucas, {
      projectId: ctx.projectId,
      title: "Do agente do Gabriel",
      assigneeIds: [agent.id],
    });
    await inReview(ctx, task);
    await dispatch();
    await prisma.notification.deleteMany();
    expect(
      (await requestChanges(ctx.asGabriel, task.id, { comment: "Refazer" }))
        .status,
    ).toBe(200);
    await dispatch();
    expect(await events(ctx.gabriel.id)).toEqual([]);
    expect(await events(ctx.lucas.id)).toEqual(["review:changes_requested"]);
  });

  test("an approval tells the requester, a cancellation and a completion by hand tell the approver", async () => {
    const ctx = await scene();
    const approved = await taskOfLucas(ctx, { title: "Aprovada" });
    const cancelled = await taskOfLucas(ctx, { title: "Cancelada" });
    const byHand = await taskOfLucas(ctx, { title: "Concluída à mão" });
    for (const task of [approved, cancelled, byHand]) {
      await inReview(ctx, task);
    }
    await dispatch();
    await prisma.notification.deleteMany();

    expect((await approveReview(ctx.asGabriel, approved.id)).status).toBe(200);
    await dispatch();
    expect(await events(ctx.lucas.id)).toEqual(["review:approved"]);
    expect(await events(ctx.gabriel.id)).toEqual([]);
    await prisma.notification.deleteMany();

    expect((await cancelReview(ctx.asLucas, cancelled.id)).status).toBe(200);
    expect((await completeTask(ctx.asLucas, byHand.id)).status).toBe(200);
    await dispatch();
    expect(await events(ctx.gabriel.id)).toEqual([
      "review:canceled",
      "review:no_longer_needed",
    ]);
    expect(await events(ctx.lucas.id)).toEqual([]);
  });

  test("the requester hears when the approver loses the task, and the approver hears nothing about a task they no longer see", async () => {
    const ctx = await scene();
    const task = await taskOfLucas(ctx);
    await inReview(ctx, task);
    await dispatch();
    await prisma.notification.deleteMany();
    expect(
      (
        await json(
          `/api/v1/projects/${ctx.projectId}`,
          "PATCH",
          {
            isPrivate: true,
            memberIds: [ctx.gabriel.id.toString(), ctx.lucas.id.toString()],
          },
          ctx.asGabriel,
        )
      ).status,
    ).toBe(200);
    // NOTE: Gabriel owns the project and stays; the request with Ana is the one that goes.
    const other = await taskOfLucas(ctx, { title: "Com a Ana" });
    await prisma.projectMember.create({
      data: { orgId: 1n, projectId: BigInt(ctx.projectId), userId: ctx.ana.id },
    });
    await inReview(ctx, other, ctx.ana.id);
    await dispatch();
    await prisma.notification.deleteMany();
    expect(
      (
        await json(
          `/api/v1/projects/${ctx.projectId}`,
          "PATCH",
          { removeMemberIds: [ctx.ana.id.toString()] },
          ctx.asGabriel,
        )
      ).status,
    ).toBe(200);
    await dispatch();
    expect(await events(ctx.lucas.id)).toEqual(["review:access_lost"]);
    expect(await events(ctx.ana.id)).toEqual([]);
    expect(await events(ctx.gabriel.id)).toEqual([]);
  });

  test("a request made to an agent reaches its owner", async () => {
    const ctx = await scene();
    const agent = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    const task = await taskOfLucas(ctx);
    await dispatch();
    await prisma.notification.deleteMany();
    await inReview(ctx, task, BigInt(agent.id));
    await dispatch();
    expect(await events(ctx.gabriel.id)).toEqual(["review:requested"]);
  });

  test("reviews are an event a person chooses channels for, on by default", async () => {
    const ctx = await scene();
    const prefs = await okJson<{
      channels: Record<
        string,
        { web: boolean; push: boolean; email?: boolean }
      >;
    }>(
      await api("/api/v1/me/notification-preferences", {
        headers: ctx.asGabriel,
      }),
    );
    // NOTE: push is off by default for every event (fazer-ai/projects#705).
    expect(prefs.channels.review).toEqual({
      web: true,
      push: false,
      email: false,
    });

    expect(
      (
        await json(
          "/api/v1/me/notification-preferences",
          "PATCH",
          { channels: { review: { web: false } } },
          ctx.asGabriel,
        )
      ).status,
    ).toBe(200);
    const task = await taskOfLucas(ctx);
    await dispatch();
    await prisma.notification.deleteMany();
    await inReview(ctx, task);
    await dispatch();
    expect(await events(ctx.gabriel.id)).toEqual([]);
  });

  // NOTE: Codex r1 on fazer-ai/projects#277. Every review notification names its request,
  // whatever recorded it: `review.id` is null only on rows from before the id was kept. One case
  // per event, read as the Inbox reads it and as `notifications_list` does.
  type Scene = Awaited<ReturnType<typeof scene>>;
  type Told = { reviewId: string; to: "gabriel" | "lucas" };
  const asked = async (ctx: Scene, approverId?: bigint) => {
    const task = await taskOfLucas(ctx);
    const after = await inReview(ctx, task, approverId);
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
  const EVENTS: Array<[string, (ctx: Scene) => Promise<Told>]> = [
    [
      "requested",
      async (ctx) => ({ reviewId: (await asked(ctx)).reviewId, to: "gabriel" }),
    ],
    [
      "approved",
      async (ctx) => {
        const { task, reviewId } = await asked(ctx);
        expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
        return { reviewId, to: "lucas" };
      },
    ],
    [
      "returned",
      async (ctx) => {
        const task = await taskOfLucas(ctx);
        const after = await inReview(ctx, task, undefined, undefined, "return");
        expect((await approveReview(ctx.asGabriel, task.id)).status).toBe(200);
        return { reviewId: after.review?.id as string, to: "lucas" };
      },
    ],
    [
      "changes_requested",
      async (ctx) => {
        const { task, reviewId } = await asked(ctx);
        expect(
          (await requestChanges(ctx.asGabriel, task.id, { comment: "Rever" }))
            .status,
        ).toBe(200);
        return { reviewId, to: "lucas" };
      },
    ],
    [
      "canceled",
      async (ctx) => {
        const { task, reviewId } = await asked(ctx);
        expect((await cancelReview(ctx.asLucas, task.id)).status).toBe(200);
        return { reviewId, to: "gabriel" };
      },
    ],
    [
      "no_longer_needed",
      async (ctx) => {
        const { task, reviewId } = await asked(ctx);
        expect((await completeTask(ctx.asLucas, task.id)).status).toBe(200);
        return { reviewId, to: "gabriel" };
      },
    ],
    [
      "access_lost",
      async (ctx) => {
        const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
        const { reviewId } = await asked(ctx, BigInt(reviewer.id));
        await prisma.user.update({
          where: { id: BigInt(reviewer.id) },
          data: { deactivatedAt: new Date() },
        });
        await sweepReviews({});
        await reviewEnded(reviewId);
        return { reviewId, to: "lucas" };
      },
    ],
    [
      "reminder",
      async (ctx) => {
        const { reviewId } = await backdated(
          ctx,
          new Date("2026-10-05T10:00:00-03:00"),
        );
        expect(await remindReviews(new Date("2026-10-07T09:05:00-03:00"))).toBe(
          1,
        );
        return { reviewId, to: "gabriel" };
      },
    ],
    [
      "stalled",
      async (ctx) => {
        const { reviewId } = await backdated(
          ctx,
          new Date("2026-10-05T10:00:00-03:00"),
        );
        expect(await remindReviews(new Date("2026-10-12T09:05:00-03:00"))).toBe(
          2,
        );
        return { reviewId, to: "lucas" };
      },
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
        return { reviewId, to: "gabriel" };
      },
    ],
  ];

  // NOTE: one case per event the API can send (fazer-ai/projects#336 added `returned`).
  test("the cases cover every review event", () => {
    expect(EVENTS.map(([event]) => event).sort()).toEqual(
      [...REVIEW_EVENTS].sort(),
    );
  });

  test.each(EVENTS)(
    "a %s notification names its request, by REST and by MCP",
    async (event, make) => {
      const ctx = await scene();
      const { reviewId, to } = await make(ctx);
      await dispatch();
      const headers = to === "gabriel" ? ctx.asGabriel : ctx.asLucas;
      const key = await createKeyByCookie(headers.Cookie as string, {
        name: "mcp",
        scopes: ["read"],
      });
      type Listed = {
        data: Array<{
          kind: string;
          review: {
            event: string;
            id: unknown;
            approver: { handle: string } | null;
            requestedBy: { handle: string } | null;
          } | null;
        }>;
      };
      const rest = await okJson<Listed>(
        await api("/api/v1/notifications", { headers }),
      );
      const mcp = await toolData<Listed>(key.token, "notifications_list", {});
      for (const listed of [rest, mcp]) {
        const reviews = listed.data
          .filter((row) => row.kind === "review")
          .map((row) => row.review);
        const said = reviews.filter((review) => review?.event === event);
        expect(said.map((review) => review?.id)).toEqual([reviewId]);
        // NOTE: and who it is with and who asked (the verifier on fazer-ai/projects#277).
        expect(said[0]?.approver?.handle).toMatch(/^gabriel/);
        expect(said[0]?.requestedBy?.handle).toBe("lucas");
        // NOTE: and nothing else this person heard about a request came without one.
        expect(reviews.every((review) => typeof review?.id === "string")).toBe(
          true,
        );
      }
    },
  );
});
