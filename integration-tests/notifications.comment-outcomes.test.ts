import { beforeAll, beforeEach, expect, test } from "bun:test";
import {
  DISPATCH_LOCK_KEY,
  DISPATCH_SEGMENT_LIMIT,
  dispatchBatch,
  dispatchPending,
} from "@/api/features/notifications/notifications.dispatcher";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { registerAppJobs } from "@/api/jobs";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  deleteComment,
  holdTransaction,
  patchComment,
  people,
  postTaskComment,
  waitForLockAttempt,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { toolData } from "./helpers/mcp";
import { createKeyByCookie } from "./helpers/principals";
import { createProject, createTask } from "./helpers/tasks";

// NOTE: fazer-ai/projects#470. Deleting a comment, or editing a mention out of it, answers what that
// write did to each notification the comment caused, and does it in the same write: an agent that
// deleted a comment naming someone can say the unread notification is gone, instead of guessing
// that "the notification already went out and cannot come back".

interface Outcome {
  handle: string;
  channel: "WEB" | null;
  outcome: string;
}

beforeAll(() => {
  registerAppJobs();
});

const activitySequence = async () =>
  (
    await prisma.$queryRaw<{ value: bigint }[]>`
      SELECT last_value AS value FROM activities_id_seq
    `
  )[0]?.value;

const dispatch = () => dispatchPending(new Date());

const sorted = (outcomes: Outcome[]) =>
  [...outcomes].sort((a, b) =>
    `${a.handle}:${a.channel}`.localeCompare(`${b.handle}:${b.channel}`),
  );

async function comment(
  headers: Record<string, string>,
  taskId: string,
  body: string,
): Promise<string> {
  const res = await postTaskComment(headers, taskId, { body });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describeIntegration(
  "a write on a comment answers what it did to the comment's notifications",
  () => {
    beforeEach(async () => {
      await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
    });

    async function scene() {
      const who = await people();
      const project = await createProject(who.asGabriel, { title: "Time" });
      // NOTE: Ana is assigned, so she follows the task on her own; Lucas only hears what names him.
      const task = await createTask(who.asGabriel, {
        projectId: project.id,
        title: "Revisar contrato",
        assigneeIds: [who.ana.id.toString()],
      });
      await dispatch();
      return { ...who, task };
    }

    test("DELETE answers each notification's fate, already applied before the dispatcher runs, and tells their Inbox", async () => {
      const { lucas, ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas @ana veja");
      await dispatch();
      await prisma.notification.updateMany({
        where: { userId: ana.id, kind: "mention", readAt: null },
        data: { readAt: new Date() },
      });

      const events: Array<{ topic: string; type: string }> = [];
      setPublisher((topic, data) => {
        events.push({ topic, type: JSON.parse(data).type });
      });
      let res: Response;
      try {
        res = await deleteComment(asGabriel, id);
      } finally {
        setPublisher(() => undefined);
      }
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        notifications: Outcome[];
      };
      expect(body.success).toBe(true);
      expect(sorted(body.notifications)).toEqual([
        { handle: "ana", channel: "WEB", outcome: "kept_read" },
        { handle: "lucas", channel: "WEB", outcome: "removed" },
      ]);

      // NOTE: no dispatch yet: the answer is what the write already did.
      expect(
        await prisma.notification.count({
          where: { userId: lucas.id, channel: "WEB", kind: "mention" },
        }),
      ).toBe(0);
      const anaWeb = await prisma.notification.findFirst({
        where: { userId: ana.id, channel: "WEB", kind: "mention" },
      });
      expect(anaWeb?.payload).toEqual(
        expect.objectContaining({ commentDeleted: true }),
      );
      expect(anaWeb?.payload).not.toHaveProperty("excerpt");
      expect(events).toContainEqual({
        topic: `org:1:user:${lucas.id}`,
        type: "notifications.changed",
      });
      expect(events).toContainEqual({
        topic: `org:1:user:${ana.id}`,
        type: "notifications.changed",
      });

      // NOTE: the dispatcher's pass for the deletion finds nothing left to change.
      const before = await prisma.notification.findMany({
        orderBy: { id: "asc" },
      });
      await dispatch();
      expect(
        await prisma.notification.findMany({ orderBy: { id: "asc" } }),
      ).toEqual(before);
    });

    test("a comment deleted before the dispatcher reached it answers not_sent for whoever it named, and nobody is notified afterwards", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      const res = await deleteComment(asGabriel, id);
      expect(res.status).toBe(200);
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "lucas", channel: null, outcome: "not_sent" }]);
      await dispatch();
      expect(
        await prisma.notification.count({ where: { userId: lucas.id } }),
      ).toBe(0);
    });

    test("a comment that caused no notification answers an empty list", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "Só meu" });
      const task = await createTask(asGabriel, {
        projectId: project.id,
        title: "Anotação",
      });
      await dispatch();
      const id = await comment(asGabriel, task.id, "nota para mim");
      await dispatch();
      const res = await deleteComment(asGabriel, id);
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([]);
    });

    test("PATCH that edits mentions out answers the comment plus each removed mention's fate; one that removes none answers []", async () => {
      const { lucas, ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas @ana @gabriel veja");
      await dispatch();

      const kept = await patchComment(asGabriel, id, {
        body: "@lucas @ana @gabriel veja a cláusula 4",
      });
      expect(kept.status).toBe(200);
      const keptBody = (await kept.json()) as {
        id: string;
        body: string;
        notifications: Outcome[];
      };
      expect(keptBody.id).toBe(id);
      expect(keptBody.notifications).toEqual([]);

      const res = await patchComment(asGabriel, id, {
        body: "@gabriel veja a cláusula 4",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        id: string;
        body: string;
        notifications: Outcome[];
      };
      expect(body.body).toBe("@gabriel veja a cláusula 4");
      expect(sorted(body.notifications)).toEqual([
        { handle: "ana", channel: "WEB", outcome: "kept_as_comment" },
        { handle: "lucas", channel: "WEB", outcome: "removed" },
      ]);
      // NOTE: already applied, before any dispatch.
      expect(
        await prisma.notification.count({
          where: { userId: lucas.id, channel: "WEB" },
        }),
      ).toBe(0);
      expect(
        (
          await prisma.notification.findMany({
            where: { userId: ana.id, channel: "WEB" },
            orderBy: { id: "asc" },
            select: { kind: true },
          })
        ).map((row) => row.kind),
      ).toEqual(["assignment", "comment"]);
    });

    test("MCP comment_update and comment_delete answer the same notifications", async () => {
      const { lucas, ana, asGabriel, task } = await scene();
      const key = await createKeyByCookie(asGabriel.Cookie as string, {
        name: "agente",
        scopes: ["read", "write"],
      });
      const id = await comment(asGabriel, task.id, "@lucas @ana veja");
      await dispatch();

      const updated = await toolData<{ notifications: Outcome[] }>(
        key.token,
        "comment_update",
        { commentId: id, body: "@ana veja" },
      );
      expect(updated.notifications).toEqual([
        { handle: "lucas", channel: "WEB", outcome: "removed" },
      ]);
      await prisma.notification.updateMany({
        where: { userId: ana.id, readAt: null },
        data: { readAt: new Date() },
      });

      const deleted = await toolData<{
        before: { id: string };
        after: null;
        notifications: Outcome[];
      }>(key.token, "comment_delete", { commentId: id });
      expect(deleted.before.id).toBe(id);
      expect(deleted.after).toBeNull();
      expect(deleted.notifications).toEqual([
        { handle: "ana", channel: "WEB", outcome: "kept_read" },
      ]);
      expect(
        await prisma.notification.count({ where: { userId: lucas.id } }),
      ).toBe(0);
    });

    test("a mention edited out before the dispatcher reached the comment answers not_sent, and nobody is notified afterwards", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas @gabriel veja");
      const res = await patchComment(asGabriel, id, { body: "@gabriel veja" });
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "lucas", channel: null, outcome: "not_sent" }]);
      await dispatch();
      expect(
        await prisma.notification.count({
          where: { userId: lucas.id, kind: "mention" },
        }),
      ).toBe(0);
    });

    test("a deletion waits for a dispatcher pass still writing the comment's notifications, and reports them instead of not_sent", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      // NOTE: a pass that read the comment as live and has not committed its rows yet.
      const pass = holdTransaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DISPATCH_LOCK_KEY}::bigint)`;
        await tx.notification.create({
          data: {
            orgId: 1n,
            userId: lucas.id,
            channel: "WEB",
            kind: "mention",
            dedupeKey: `test:pass:${id}`,
            entityType: "TASK",
            entityId: BigInt(task.id),
            payload: { commentId: id, excerpt: "veja" },
          },
        });
      });
      await pass.held;
      const deleting = deleteComment(asGabriel, id);
      await waitForLockAttempt();
      pass.release();
      await pass.done;
      const res = await deleting;
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "lucas", channel: "WEB", outcome: "removed" }]);
      expect(
        await prisma.notification.count({
          where: { userId: lucas.id, kind: "mention" },
        }),
      ).toBe(0);
    });

    test("the deletion's activity is written after the retraction, not while it waits on a notification", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      await dispatch();
      const reader = holdTransaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM notifications WHERE user_id = ${lucas.id} FOR UPDATE
        `;
      });
      await reader.held;
      const before = await activitySequence();
      const deleting = deleteComment(asGabriel, id);
      await waitForLockWaiters(1);
      // NOTE: an id handed out now would commit after ids a /changes reader may already have passed.
      expect(await activitySequence()).toBe(before);
      reader.release();
      await reader.done;
      expect((await deleting).status).toBe(200);
      expect(await activitySequence()).not.toBe(before);
    });

    test("an assignee whose mention is edited out before the dispatcher reached the comment is told not_sent for the mention, and still gets the comment as a follower", async () => {
      const { ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@ana @gabriel veja");
      const res = await patchComment(asGabriel, id, { body: "@gabriel veja" });
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "ana", channel: null, outcome: "not_sent" }]);
      await dispatch();
      expect(
        (
          await prisma.notification.findMany({
            where: {
              userId: ana.id,
              channel: "WEB",
              entityId: BigInt(task.id),
            },
            orderBy: { id: "asc" },
            select: { kind: true },
          })
        ).map((row) => row.kind),
      ).toEqual(["assignment", "comment"]);
    });

    test("an author who edits out a mention of themselves is told not_sent: nobody notifies their own comment to them", async () => {
      const { asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@gabriel @ana veja");
      const res = await patchComment(asGabriel, id, { body: "@ana veja" });
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "gabriel", channel: null, outcome: "not_sent" }]);
    });

    test("a mention edited out is not written by a dispatcher batch that reaches the comment's creation before the edit", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      // NOTE: enough edits of another comment in between that the first batch stops before the edit.
      const other = await comment(asGabriel, task.id, "outro v0");
      for (let i = 1; i <= DISPATCH_SEGMENT_LIMIT; i++)
        await patchComment(asGabriel, other, { body: `outro v${i}` });
      const res = await patchComment(asGabriel, id, { body: "veja" });
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "lucas", channel: null, outcome: "not_sent" }]);
      const first = await dispatchBatch(new Date());
      expect(first.more).toBe(true);
      expect(
        await prisma.notification.count({
          where: {
            userId: lucas.id,
            payload: { path: ["commentId"], equals: id },
          },
        }),
      ).toBe(0);
      await dispatch();
      expect(
        await prisma.notification.count({
          where: {
            userId: lucas.id,
            payload: { path: ["commentId"], equals: id },
          },
        }),
      ).toBe(0);
    });

    test("someone subscribed by a mention a later edit added and removed is not told of the comment when its creation is dispatched", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja");
      await patchComment(asGabriel, id, { body: "@lucas veja" });
      const res = await patchComment(asGabriel, id, { body: "veja" });
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([{ handle: "lucas", channel: null, outcome: "not_sent" }]);
      await dispatch();
      expect(
        await prisma.notification.count({ where: { userId: lucas.id } }),
      ).toBe(0);
    });

    test("a deletion that cannot take the dispatcher's lock within its wait answers 503 and changes nothing", async () => {
      const { asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      const pass = holdTransaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DISPATCH_LOCK_KEY}::bigint)`;
      });
      await pass.held;
      try {
        const res = await deleteComment(asGabriel, id);
        expect(res.status).toBe(503);
      } finally {
        pass.release();
        await pass.done;
      }
      expect(
        (await prisma.comment.findUniqueOrThrow({ where: { id: BigInt(id) } }))
          .deletedAt,
      ).toBeNull();
    });

    test("someone whose mention is edited out before the dispatcher reads the edit that added it keeps the comment they already had", async () => {
      const { ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja");
      await dispatch();
      await patchComment(asGabriel, id, { body: "@ana veja" });
      const res = await patchComment(asGabriel, id, { body: "veja de novo" });
      expect(
        ((await res.json()) as { notifications: Outcome[] }).notifications,
      ).toEqual([
        { handle: "ana", channel: "WEB", outcome: "kept_as_comment" },
      ]);
      expect(
        await prisma.notification.count({
          where: {
            userId: ana.id,
            kind: "comment",
            payload: { path: ["commentId"], equals: id },
          },
        }),
      ).toBe(1);
    });
  },
);
