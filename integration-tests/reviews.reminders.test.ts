import { expect, test } from "bun:test";
import {
  isolatePlanners,
  runPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { registerReviewJobs } from "@/api/features/tasks/reviews/reviews.jobs";
import { remindReviews } from "@/api/features/tasks/reviews/reviews.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  cancelReview,
  dispatch,
  inReview,
  reviewActivities,
  reviewEnded,
  reviewNotificationsOf,
  reviewOf,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import { agentWithKey, createProject, okJson, TASKS } from "./helpers/tasks";

// NOTE: fazer-ai/projects#259, reminders. While a request sits, the approver is told again every 2
// business days and whoever asked after 5, at the first planner pass from nine in the morning on
// the recipient's own calendar (Monday to Friday). A reminder is an activity (`review.reminded`),
// so it goes out through the dispatcher like everything else about a request: once per person and
// channel, by the `review` preferences, never about a task the recipient cannot see. "Cobrar"
// (`POST /tasks/:id/review/nudge`) is the requester telling the approver again, by hand.
//
// Every person here is on São Paulo's calendar. 2026-10-05 is a Monday.

type Scene = Awaited<ReturnType<typeof scene>>;
const at = (iso: string) => new Date(iso);
const MONDAY = "2026-10-05T10:00:00-03:00";

async function askedAt(ctx: Scene, when: string, approverId?: bigint) {
  const task = await taskOfLucas(ctx);
  const asked = await inReview(ctx, task, approverId);
  const reviewId = asked.review?.id as string;
  await prisma.taskWait.update({
    where: { id: BigInt(reviewId) },
    data: { createdAt: at(when) },
  });
  return { task, reviewId };
}

const reminders = async (taskId: string) =>
  (await reviewActivities(taskId))
    .filter(
      (activity) =>
        activity.action === "review.reminded" ||
        activity.action === "review.nudged",
    )
    .map((activity) => {
      const meta = activity.meta as { event: string; notifyUserIds: string[] };
      return `${meta.event}:${meta.notifyUserIds.join(",")}`;
    });

// NOTE: a zone at a fixed offset where it is now that hour, and a person moved there.
const zoneAt = (hour: number) => {
  const shift = (hour - new Date().getUTCHours() + 24) % 24;
  const offset = shift > 12 ? shift - 24 : shift;
  return offset >= 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
};
const place = (id: bigint, hour: number) =>
  prisma.user.update({ where: { id }, data: { timezone: zoneAt(hour) } });

// NOTE: fazer-ai/projects#1330. The nudge's limit is the approver's day, read from the server's clock and
// from the database's (`task_waits.created_at`), so a clock pinned here would not hold both. A test that
// expects a refusal for the rest of the day puts the approver where it is noon now.
async function sceneAtNoon(): Promise<Scene> {
  const ctx = await scene();
  await place(ctx.gabriel.id, 12);
  return ctx;
}

const nudge = (headers: Record<string, string>, id: string, reviewId: string) =>
  json(`${TASKS}/${id}/review/nudge`, "POST", { reviewId }, headers);

describeIntegration("reminders of a review request that sits", () => {
  test("the approver is told again every 2 business days, from nine, once per window", async () => {
    const ctx = await scene();
    const { task } = await askedAt(ctx, MONDAY);
    const gabriel = ctx.gabriel.id.toString();
    expect(await remindReviews(at("2026-10-06T12:00:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-07T08:55:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-07T09:05:00-03:00"))).toBe(1);
    expect(await reminders(task.id)).toEqual([`reminder:${gabriel}`]);
    // NOTE: the same window, the next pass and the next day: nothing.
    expect(await remindReviews(at("2026-10-07T09:10:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-08T12:00:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-09T09:05:00-03:00"))).toBe(1);
    // NOTE: the weekend is nobody's business day: Friday's reminder is followed on Tuesday.
    expect(await remindReviews(at("2026-10-10T12:00:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-11T12:00:00-03:00"))).toBe(0);
    expect(await reminders(task.id)).toEqual([
      `reminder:${gabriel}`,
      `reminder:${gabriel}`,
    ]);
    // NOTE: each side has its own count: Friday's reminder to the approver does not put off what
    // the requester hears on the fifth business day, and the approver's next one is Tuesday's.
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(1);
    expect((await reminders(task.id)).at(-1)).toBe(`stalled:${ctx.lucas.id}`);
    const [first] = (await reviewActivities(task.id)).filter(
      (activity) => activity.action === "review.reminded",
    );
    expect(first?.actorId).toBeNull();
    expect(first?.actorVia).toBe("SYSTEM");
  });

  test("whoever asked hears after 5 business days, and the two reminders are two activities", async () => {
    const ctx = await scene();
    const { task } = await askedAt(ctx, MONDAY);
    // NOTE: nobody ran the planner all week: the next Monday both are due at once.
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(2);
    expect((await reminders(task.id)).sort()).toEqual([
      `reminder:${ctx.gabriel.id}`,
      `stalled:${ctx.lucas.id}`,
    ]);
    expect(await remindReviews(at("2026-10-13T09:05:00-03:00"))).toBe(0);
    // NOTE: and again 5 business days after that one, while it still sits.
    expect(await remindReviews(at("2026-10-19T09:05:00-03:00"))).toBe(2);
    await dispatch();
    expect(
      (await reviewNotificationsOf(ctx.lucas.id)).map((row) => row.event),
    ).toEqual(["stalled", "stalled"]);
    expect(
      (await reviewNotificationsOf(ctx.gabriel.id)).map((row) => row.event),
    ).toEqual(["requested", "reminder", "reminder"]);
  });

  test("two passes at once write one reminder", async () => {
    const ctx = await scene();
    const { task } = await askedAt(ctx, MONDAY);
    const now = at("2026-10-07T09:05:00-03:00");
    const counts = await Promise.all([
      remindReviews(now),
      remindReviews(now),
      remindReviews(now),
    ]);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await reminders(task.id)).toHaveLength(1);
  });

  test("each is reminded on their own calendar", async () => {
    const ctx = await scene();
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { timezone: "Asia/Tokyo" },
    });
    // NOTE: asked late on Monday in Tokyo, where Gabriel is; Lucas, who asked, is in São Paulo.
    const { task } = await askedAt(ctx, MONDAY);
    // NOTE: Tuesday evening in São Paulo is Wednesday past nine in Tokyo: the approver's second
    // business day.
    expect(await remindReviews(at("2026-10-06T20:55:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-06T21:05:00-03:00"))).toBe(1);
    // NOTE: the next Monday at eight in São Paulo is not yet nine for whoever asked, and is
    // Monday evening for the approver, three business days after the last reminder.
    expect(await remindReviews(at("2026-10-12T08:00:00-03:00"))).toBe(1);
    expect(await reminders(task.id)).toEqual([
      `reminder:${ctx.gabriel.id}`,
      `reminder:${ctx.gabriel.id}`,
    ]);
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(1);
    expect((await reminders(task.id)).at(-1)).toBe(`stalled:${ctx.lucas.id}`);
  });

  test("an agent has no day of its own: it is reminded on its owner's calendar", async () => {
    const ctx = await scene();
    const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    await prisma.user.update({
      where: { id: BigInt(reviewer.id) },
      data: { timezone: "Asia/Tokyo" },
    });
    const { task } = await askedAt(ctx, MONDAY, BigInt(reviewer.id));
    // NOTE: Tuesday evening is Wednesday morning in Tokyo, and one business day for Gabriel.
    expect(await remindReviews(at("2026-10-06T21:05:00-03:00"))).toBe(0);
    expect(await remindReviews(at("2026-10-07T09:05:00-03:00"))).toBe(1);
    expect(await reminders(task.id)).toEqual([`reminder:${ctx.gabriel.id}`]);
  });

  test("a request that no longer stands is reminded of nothing", async () => {
    const ctx = await scene();
    const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    const { task } = await askedAt(ctx, MONDAY, BigInt(reviewer.id));
    await prisma.user.update({
      where: { id: BigInt(reviewer.id) },
      data: { deactivatedAt: new Date() },
    });
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(0);
    expect(await reminders(task.id)).toEqual([]);
  });

  test("a request made to an agent reminds its owner, and one an agent made of its owner tells that person once", async () => {
    const ctx = await scene();
    const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    const toAgent = await askedAt(ctx, MONDAY, BigInt(reviewer.id));
    const asker = await agentWithKey(ctx.asLucas, "lucas-n8n");
    const own = await taskOfLucas(ctx, { title: "Do agente" });
    const { task: after } = await okJson<{ task: { review: { id: string } } }>(
      await json(
        `${TASKS}/${own.id}/review`,
        "POST",
        { approverId: ctx.lucas.id.toString() },
        asker.headers,
      ),
      201,
    );
    await prisma.taskWait.update({
      where: { id: BigInt(after.review.id) },
      data: { createdAt: at(MONDAY) },
    });
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(3);
    expect((await reminders(toAgent.task.id)).sort()).toEqual([
      `reminder:${ctx.gabriel.id}`,
      `stalled:${ctx.lucas.id}`,
    ]);
    // NOTE: Lucas is both sides of this one: the approver's reminder is all he hears.
    expect(await reminders(own.id)).toEqual([`reminder:${ctx.lucas.id}`]);
  });

  test("a person who turned review notifications off hears no reminder", async () => {
    const ctx = await scene();
    await askedAt(ctx, MONDAY);
    await dispatch();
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
    expect(await remindReviews(at("2026-10-07T09:05:00-03:00"))).toBe(1);
    await dispatch();
    expect(
      (await reviewNotificationsOf(ctx.gabriel.id)).map((row) => row.event),
    ).toEqual(["requested"]);
  });
  // NOTE: the planner runs it, after its sweep, in the same pass: a request the sweep ends on that
  // pass is reminded of nothing, and one that stands is.
  test("the planner's pass sweeps and then reminds", async () => {
    const ctx = await scene();
    const stands = await askedAt(ctx, MONDAY);
    const over = await taskOfLucas(ctx, { title: "Fechada por fora" });
    const asked = await inReview(ctx, over);
    await prisma.taskWait.update({
      where: { id: BigInt(asked.review?.id as string) },
      data: { createdAt: at(MONDAY) },
    });
    await prisma.task.update({
      where: { id: BigInt(over.id) },
      data: { doneAt: new Date() },
    });
    const restore = isolatePlanners();
    try {
      registerReviewJobs();
      expect(
        (await runPlanner({ now: at("2026-10-07T09:05:00-03:00") })).ran,
      ).toBe(true);
    } finally {
      restore();
    }
    expect(await reminders(stands.task.id)).toEqual([
      `reminder:${ctx.gabriel.id}`,
    ]);
    expect(await reminders(over.id)).toEqual([]);
    expect(await reviewOf(ctx.asLucas, over.id)).toBeNull();
  });

  // NOTE: what the Inbox reads of a reminder: the event, and the request it is about, which is
  // what "Cobrar" on the notification sends back.
  test("the notification names the event and the request", async () => {
    const ctx = await scene();
    const { reviewId } = await askedAt(ctx, MONDAY);
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(2);
    await dispatch();
    const inbox = await okJson<{
      data: Array<{ kind: string; actor: unknown; review: unknown }>;
    }>(await api("/api/v1/notifications", { headers: ctx.asLucas }));
    expect(inbox.data[0]).toMatchObject({
      kind: "review",
      actor: null,
      review: { event: "stalled", id: reviewId },
    });
  });
});

describeIntegration("Cobrar: whoever asked tells the approver again", () => {
  // NOTE: the request is two days old, so today nothing was said to the approver yet.
  const old = () => new Date(Date.now() - 2 * 86_400_000).toISOString();

  test("it notifies the approver, as the requester, and restarts the approver's reminders", async () => {
    const ctx = await scene();
    const { task, reviewId } = await askedAt(ctx, old());
    await dispatch();
    const res = await nudge(ctx.asLucas, task.id, reviewId);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      task: { id: string; review: unknown };
    };
    expect(body.task.id).toBe(task.id);
    expect(body.task.review).not.toBeNull();
    const [nudged] = (await reviewActivities(task.id)).filter(
      (activity) => activity.action === "review.nudged",
    );
    expect(nudged?.actorId).toBe(ctx.lucas.id);
    expect(nudged?.meta).toMatchObject({
      event: "nudged",
      reviewId,
      notifyUserIds: [ctx.gabriel.id.toString()],
    });
    await dispatch();
    expect(
      (await reviewNotificationsOf(ctx.gabriel.id)).map((row) => row.event),
    ).toEqual(["requested", "nudged"]);
    // NOTE: the approver was told today: no reminder until 2 business days from now.
    expect(await remindReviews(new Date(Date.now() + 3600_000))).toBe(0);
    expect(await reviewOf(ctx.asLucas, task.id)).not.toBeNull();
  });

  test("once a day: a second one, or one on the day the approver already heard, is a 409", async () => {
    const ctx = await sceneAtNoon();
    const fresh = await taskOfLucas(ctx, { title: "De hoje" });
    const today = await inReview(ctx, fresh);
    const sameDay = await nudge(
      ctx.asLucas,
      fresh.id,
      today.review?.id as string,
    );
    expect(sameDay.status).toBe(409);
    const refused = (await sameDay.json()) as {
      error: string;
      nudgeAvailableAt?: string;
    };
    expect(refused.error).toMatch(
      /^(The approver was already told about this request today; try again tomorrow|O aprovador já foi avisado deste pedido hoje; tente de novo amanhã)$/,
    );
    // NOTE: Codex r10: the refusal says until when, the task's own `nudgeAvailableAt`, so a client
    // holds "Cobrar" until then.
    const held = (await reviewOf(ctx.asLucas, fresh.id))?.nudgeAvailableAt;
    expect(held).toBeString();
    expect(refused.nudgeAvailableAt).toBe(held as string);
    const { task, reviewId } = await askedAt(ctx, old());
    expect((await nudge(ctx.asLucas, task.id, reviewId)).status).toBe(200);
    expect((await nudge(ctx.asLucas, task.id, reviewId)).status).toBe(409);
    expect(
      (await reviewActivities(task.id)).filter(
        (activity) => activity.action === "review.nudged",
      ),
    ).toHaveLength(1);
  });

  test("the day is the approver's, not the requester's nor the server's", async () => {
    const ctx = await scene();
    const told = () => new Date(Date.now() - 6 * 3600_000);
    // NOTE: six hours ago was yesterday for an approver at 2 a.m., whatever it was for whoever
    // asked, at 2 p.m.
    await place(ctx.gabriel.id, 2);
    await place(ctx.lucas.id, 14);
    const early = await askedAt(ctx, old());
    await prisma.taskWait.update({
      where: { id: BigInt(early.reviewId) },
      data: { approverToldAt: told() },
    });
    expect(
      (await nudge(ctx.asLucas, early.task.id, early.reviewId)).status,
    ).toBe(200);
    // NOTE: and the other way around: today for the approver, yesterday for whoever asked.
    await place(ctx.gabriel.id, 14);
    await place(ctx.lucas.id, 2);
    const late = await askedAt(ctx, old());
    await prisma.taskWait.update({
      where: { id: BigInt(late.reviewId) },
      data: { approverToldAt: told() },
    });
    expect((await nudge(ctx.asLucas, late.task.id, late.reviewId)).status).toBe(
      409,
    );
  });

  test("who may: the requester's person and their agents; refusals in the order every review write has", async () => {
    const ctx = await scene();
    const { task, reviewId } = await askedAt(ctx, old());
    const lucasAgent = await agentWithKey(ctx.asLucas, "lucas-n8n");
    expect((await nudge(ctx.asAna, task.id, reviewId)).status).toBe(403);
    expect((await nudge(ctx.asGabriel, task.id, reviewId)).status).toBe(403);
    expect((await nudge(ctx.asLucas, task.id, "999999")).status).toBe(409);
    expect((await nudge(ctx.asLucas, "999999", reviewId)).status).toBe(404);
    expect((await nudge(lucasAgent.headers, task.id, reviewId)).status).toBe(
      200,
    );
    const plain = await taskOfLucas(ctx, { title: "Sem pedido" });
    expect((await nudge(ctx.asLucas, plain.id, reviewId)).status).toBe(409);
  });

  test("a request that no longer stands is not nudged", async () => {
    const ctx = await scene();
    const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    const { task, reviewId } = await askedAt(ctx, old(), BigInt(reviewer.id));
    await prisma.user.update({
      where: { id: BigInt(reviewer.id) },
      data: { deactivatedAt: new Date() },
    });
    expect((await nudge(ctx.asLucas, task.id, reviewId)).status).toBe(409);
    expect(
      (await reviewActivities(task.id)).filter(
        (activity) => activity.action === "review.nudged",
      ),
    ).toEqual([]);
    // NOTE: the refusal has the request ended, past its own transaction: waited for here, so it
    // is not still at it when the next test empties the tables.
    expect((await reviewEnded(reviewId)).outcome).toBe("ACCESS_LOST");
  });

  test("the same Idempotency-Key replays the first answer and nudges once", async () => {
    const ctx = await scene();
    const { task, reviewId } = await askedAt(ctx, old());
    const headers = { ...ctx.asLucas, "Idempotency-Key": "cobrar-1" };
    const first = await nudge(headers, task.id, reviewId);
    const second = await nudge(headers, task.id, reviewId);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(
      (await reviewActivities(task.id)).filter(
        (activity) => activity.action === "review.nudged",
      ),
    ).toHaveLength(1);
  });

  test("through MCP: task_review_nudge, with the routes' refusals", async () => {
    const ctx = await sceneAtNoon();
    const { task, reviewId } = await askedAt(ctx, old());
    const key = async (cookie: string) =>
      (
        await createKeyByCookie(cookie, {
          name: "mcp",
          scopes: ["read", "write"],
        })
      ).token;
    const lucas = await key(ctx.asLucas.Cookie as string);
    const ana = await key(ctx.asAna.Cookie as string);
    expect(
      (await toolError(ana, "task_review_nudge", { taskId: task.id, reviewId }))
        .code,
    ).toBe("forbidden");
    const done = await toolData<{
      task: { id: string; review: unknown };
      changed: object;
    }>(lucas, "task_review_nudge", { taskId: task.id, reviewId });
    expect(done.task.id).toBe(task.id);
    expect(done.task.review).not.toBeNull();
    expect(done.changed).toEqual({});
    const refused = (await toolError(lucas, "task_review_nudge", {
      taskId: task.id,
      reviewId,
    })) as { code: string; nudgeAvailableAt?: string };
    expect(refused.code).toBe("conflict");
    const held = (await reviewOf(ctx.asLucas, task.id))?.nudgeAvailableAt;
    expect(held).toBeString();
    expect(refused.nudgeAvailableAt).toBe(held as string);
    // NOTE: a conflict that is not about the day says nothing of it.
    expect((await cancelReview(ctx.asLucas, task.id)).status).toBe(200);
    const over = (await toolError(lucas, "task_review_nudge", {
      taskId: task.id,
      reviewId,
    })) as { code: string; nudgeAvailableAt?: string };
    expect(over.code).toBe("conflict");
    expect(over.nudgeAvailableAt).toBeUndefined();
  });
});

// NOTE: the verifier on fazer-ai/projects#277. A notification about a request names its people
// (who it is with, who asked), whoever the actor is: the planner's reminders have none. And the
// one that tells whoever asked that the request still waits says whether a nudge can go now:
// the reminder to the approver goes out in the same pass, so the button it carries would be
// refused (one signal a day) for the rest of that day.
describeIntegration("what a review notification says about its request", () => {
  interface Listed {
    data: Array<{
      review: {
        event: string;
        id: string | null;
        approver: { id: string; handle: string; name: string | null } | null;
        requestedBy: { id: string; handle: string; name: string | null } | null;
        nudge: string | null;
        nudgeAvailableAt: string | null;
      } | null;
    }>;
  }
  const heard = async (headers: Record<string, string>, event: string) =>
    (
      await okJson<Listed>(await api("/api/v1/notifications", { headers }))
    ).data.find((row) => row.review?.event === event)?.review;
  const toldAt = (reviewId: string, approverToldAt: Date) =>
    prisma.taskWait.update({
      where: { id: BigInt(reviewId) },
      data: { approverToldAt },
    });

  test("both reminders name the two people, and only the requester's says whether a nudge can go", async () => {
    const ctx = await scene();
    const { task, reviewId } = await askedAt(ctx, MONDAY);
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(2);
    await dispatch();
    const people = {
      approver: {
        id: ctx.gabriel.id.toString(),
        handle: ctx.gabriel.handle,
        name: ctx.gabriel.name,
      },
      requestedBy: {
        id: ctx.lucas.id.toString(),
        handle: ctx.lucas.handle,
        name: ctx.lucas.name,
      },
    };
    expect(people.approver.name).not.toBeNull();
    expect(await heard(ctx.asGabriel, "reminder")).toEqual({
      event: "reminder",
      id: reviewId,
      ...people,
      nudge: null,
      nudgeAvailableAt: null,
    });

    const { timezone } = await place(ctx.gabriel.id, 12);
    // NOTE: the approver heard today: the nudge would be refused, and the task says so too.
    await toldAt(reviewId, new Date());
    // NOTE: and when a nudge can go again: the start of the approver's next day (Codex r4 on
    // #277), the same instant on the notification and on the task.
    const next = Temporal.Now.zonedDateTimeISO(timezone)
      .toPlainDate()
      .add({ days: 1 })
      .toZonedDateTime({ timeZone: timezone });
    const nextAt = new Date(next.epochMilliseconds).toISOString();
    expect(await heard(ctx.asLucas, "stalled")).toEqual({
      event: "stalled",
      id: reviewId,
      ...people,
      nudge: "told_today",
      nudgeAvailableAt: nextAt,
    });
    const told = (await reviewOf(ctx.asLucas, task.id)) as unknown as {
      approverToldToday: boolean;
      nudgeAvailableAt: string | null;
    };
    expect(told.approverToldToday).toBe(true);
    expect(told.nudgeAvailableAt).toBe(nextAt);
    expect((await nudge(ctx.asLucas, task.id, reviewId)).status).toBe(409);

    // NOTE: days ago: it can go, and once it went it cannot again today.
    await toldAt(reviewId, new Date(Date.now() - 3 * 86_400_000));
    expect(await heard(ctx.asLucas, "stalled")).toMatchObject({
      nudge: "available",
      nudgeAvailableAt: null,
    });
    expect(
      (await reviewOf(ctx.asLucas, task.id)) as unknown as object,
    ).toMatchObject({ approverToldToday: false, nudgeAvailableAt: null });
    const sent = await okJson<{
      task: { review: { approverToldToday: boolean } };
    }>(await nudge(ctx.asLucas, task.id, reviewId));
    expect(sent.task.review.approverToldToday).toBe(true);
    expect((await heard(ctx.asLucas, "stalled"))?.nudge).toBe("told_today");

    // NOTE: a request that is over has nothing to nudge.
    await toldAt(reviewId, new Date(Date.now() - 3 * 86_400_000));
    expect(
      (
        await api(`${TASKS}/${task.id}/review`, {
          method: "DELETE",
          headers: ctx.asLucas,
        })
      ).status,
    ).toBe(200);
    expect((await heard(ctx.asLucas, "stalled"))?.nudge).toBeNull();
  });

  test("the day of the nudge's limit is the approver's, in the notification as in the route", async () => {
    const ctx = await scene();
    const { reviewId } = await askedAt(ctx, MONDAY);
    expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(2);
    await dispatch();
    await toldAt(reviewId, new Date(Date.now() - 6 * 3600_000));
    await place(ctx.gabriel.id, 2);
    await place(ctx.lucas.id, 14);
    expect((await heard(ctx.asLucas, "stalled"))?.nudge).toBe("available");
    await place(ctx.gabriel.id, 14);
    await place(ctx.lucas.id, 2);
    expect((await heard(ctx.asLucas, "stalled"))?.nudge).toBe("told_today");
  });

  test("a refused nudge is said in the reader's language", async () => {
    const ctx = await sceneAtNoon();
    const task = await taskOfLucas(ctx);
    const asked = await inReview(ctx, task);
    const refused = await nudge(
      { ...ctx.asLucas, "accept-language": "pt-BR" },
      task.id,
      asked.review?.id as string,
    );
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "O aprovador já foi avisado deste pedido hoje; tente de novo amanhã",
    );
  });
});

// NOTE: a nudge and a reminder to the approver change what the task says of its request
// (`review.approverToldToday`), so each tells the tabs showing the task: that is what turns a
// panel's "Cobrar" into the disabled one with its reason. A reminder only to whoever asked changes
// nothing the task says, and a pass that writes nothing publishes nothing.
describeIntegration("what a nudge and a reminder tell the tabs", () => {
  async function publishedFor(taskId: string, run: () => Promise<unknown>) {
    const published: Array<{ type: string; taskId?: string; action?: string }> =
      [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data));
    });
    try {
      await run();
    } finally {
      setPublisher(() => undefined);
    }
    return published
      .filter(
        (event) => event.type === "tasks.changed" && event.taskId === taskId,
      )
      .map((event) => event.action);
  }

  test("a nudge publishes the task as changed, and a refused one does not", async () => {
    const ctx = await sceneAtNoon();
    const { task, reviewId } = await askedAt(ctx, MONDAY);
    expect(
      await publishedFor(task.id, async () => {
        expect((await nudge(ctx.asLucas, task.id, reviewId)).status).toBe(200);
      }),
    ).toContain("updated");
    expect(
      await publishedFor(task.id, async () => {
        expect((await nudge(ctx.asLucas, task.id, reviewId)).status).toBe(409);
      }),
    ).toEqual([]);
  });

  test("a reminder pass publishes the tasks it reminded of, and nothing when it wrote nothing", async () => {
    const ctx = await scene();
    const { task } = await askedAt(ctx, MONDAY);
    expect(
      await publishedFor(task.id, async () => {
        expect(await remindReviews(at("2026-10-06T12:00:00-03:00"))).toBe(0);
      }),
    ).toEqual([]);
    expect(
      await publishedFor(task.id, async () => {
        expect(await remindReviews(at("2026-10-07T09:05:00-03:00"))).toBe(1);
      }),
    ).toContain("updated");
    expect(
      await publishedFor(task.id, async () => {
        expect(await remindReviews(at("2026-10-07T09:10:00-03:00"))).toBe(0);
      }),
    ).toEqual([]);
    // NOTE: a reminder only to whoever asked changes nothing the task says, and tells nobody.
    await prisma.taskWait.updateMany({
      where: { taskId: BigInt(task.id) },
      data: { approverToldAt: at("2026-10-09T09:05:00-03:00") },
    });
    expect(
      await publishedFor(task.id, async () => {
        expect(await remindReviews(at("2026-10-12T09:05:00-03:00"))).toBe(1);
      }),
    ).toEqual([]);
    // NOTE: due when read, and found over under the lock: nothing written, nothing told.
    const reviewer = await agentWithKey(ctx.asGabriel, "gabriel-revisor");
    const gone = await askedAt(ctx, MONDAY, BigInt(reviewer.id));
    await prisma.user.update({
      where: { id: BigInt(reviewer.id) },
      data: { deactivatedAt: new Date() },
    });
    expect(
      await publishedFor(gone.task.id, async () => {
        await remindReviews(at("2026-10-07T09:20:00-03:00"));
      }),
    ).toEqual([]);
  });

  // NOTE: Codex r3 on #277. The pass reads the open requests with no lock and takes each task's
  // lock afterwards; a task that moved meanwhile is told to the readers of where it is now, read
  // under that lock, never to those of the project it was in when the pass began.
  test("a task moved into a private project while the pass waited for it is told only to its new readers", async () => {
    const ctx = await scene();
    const { task } = await askedAt(ctx, MONDAY);
    const hidden = await createProject(ctx.asGabriel, {
      title: "Reservado",
      isPrivate: true,
    });
    const topics: string[] = [];
    const events: Array<{ type: string; taskId?: string; projectId?: string }> =
      [];
    setPublisher((topic, data) => {
      topics.push(topic);
      events.push(JSON.parse(data));
    });
    try {
      // NOTE: the pass starts only once the holder has the row, so it is the pass that waits. Started
      // right after the transaction, it could reach the task first and finish before the holder's
      // `FOR UPDATE`, and nothing would ever wait (#322).
      let locked!: () => void;
      const holderHasLock = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let release: () => void = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${BigInt(task.id)} FOR UPDATE`;
          locked();
          await held;
          await tx.task.update({
            where: { id: BigInt(task.id) },
            data: { projectId: BigInt(hidden.id) },
          });
        },
        { timeout: 20_000 },
      );
      await holderHasLock;
      // NOTE: the pass has read the request (in the public project) and waits for the task.
      const pass = remindReviews(at("2026-10-07T09:05:00-03:00"));
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
        `;
        if ((row?.waiting ?? 0) >= 1) break;
        if (Date.now() > deadline) throw new Error("the pass never waited");
        await Bun.sleep(20);
      }
      release();
      await holder;
      expect(await pass).toBe(1);
    } finally {
      setPublisher(() => undefined);
    }
    const told = events.filter(
      (event) => event.type === "tasks.changed" && event.taskId === task.id,
    );
    expect(told.length).toBeGreaterThan(0);
    expect(told.every((event) => event.projectId === hidden.id)).toBe(true);
    // NOTE: a private project's event goes to its people's own topics, never the public one.
    expect(topics).not.toContain("org:1:tasks");
  });
});
