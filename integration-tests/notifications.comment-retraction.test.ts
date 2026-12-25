import { beforeEach, expect, test } from "bun:test";
import { ofComment } from "@/api/features/notifications/comment-retraction";
import {
  DISPATCH_LOCK_KEY,
  DISPATCH_SEGMENT_LIMIT,
  dispatchBatch,
  dispatchPending,
} from "@/api/features/notifications/notifications.dispatcher";
import { setPublisher } from "@/api/features/realtime/realtime.service";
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
import { api, createKeyByCookie } from "./helpers/principals";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: fazer-ai/projects#267. A comment deleted, or a mention edited out of it, takes its
// notifications along: unread ones go, read ones stay without the excerpt, a delivery not sent yet
// never goes out, and someone who follows the task for another reason keeps a `comment` instead of
// the mention. An edit shows the current text on what is still unread, and a mention added back
// notifies again only whoever lost theirs.

interface Item {
  id: string;
  kind: string;
  excerpt: string | null;
  commentDeleted: boolean;
}

const list = async (headers: Record<string, string>) =>
  (
    await okJson<{ data: Item[]; unread: number }>(
      await api("/api/v1/notifications", { headers }),
    )
  ).data;

const unread = async (headers: Record<string, string>) =>
  (
    await okJson<{ unread: number }>(
      await api("/api/v1/notifications/counts", { headers }),
    )
  ).unread;

const dispatch = () => dispatchPending(new Date());

async function comment(
  headers: Record<string, string>,
  taskId: string,
  body: string,
): Promise<string> {
  const res = await postTaskComment(headers, taskId, { body });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function rowsOf(userId: bigint) {
  return prisma.notification.findMany({
    where: { userId, channel: "WEB" },
    orderBy: { id: "asc" },
    select: { id: true, kind: true, readAt: true, payload: true },
  });
}

async function markRead(userId: bigint) {
  await prisma.notification.updateMany({
    where: { userId, readAt: null },
    data: { readAt: new Date() },
  });
}

describeIntegration("a comment's notifications follow the comment", () => {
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

  test("deleting a comment removes its unread notifications, live, and leaves the read ones without the excerpt", async () => {
    const { lucas, ana, asGabriel, asLucas, asAna, task } = await scene();
    const id = await comment(
      asGabriel,
      task.id,
      "@lucas @ana veja a cláusula 4",
    );
    await dispatch();
    expect((await rowsOf(lucas.id)).map((row) => row.kind)).toEqual([
      "mention",
    ]);
    // NOTE: Ana's assignment, then the comment's mention.
    expect((await rowsOf(ana.id)).map((row) => row.kind)).toEqual([
      "assignment",
      "mention",
    ]);
    await markRead(ana.id);
    expect(await unread(asLucas)).toBe(1);

    const res = await deleteComment(asGabriel, id);
    expect(res.status).toBe(200);
    await dispatch();

    expect(await rowsOf(lucas.id)).toEqual([]);
    expect(await unread(asLucas)).toBe(0);
    const anas = await list(asAna);
    expect(anas.map((item) => item.kind)).toEqual(["mention", "assignment"]);
    expect(anas[0]).toEqual(
      expect.objectContaining({ excerpt: null, commentDeleted: true }),
    );
    // NOTE: the assignment on the same task is untouched.
    expect(anas[1]).toEqual(expect.objectContaining({ commentDeleted: false }));
  });

  test("MCP's notifications_list answers the same as the Inbox after a deletion", async () => {
    const { ana, asGabriel, asAna, task } = await scene();
    const id = await comment(asGabriel, task.id, "@ana pode ver?");
    await dispatch();
    await markRead(ana.id);
    await deleteComment(asGabriel, id);
    await dispatch();
    const key = await createKeyByCookie(asAna.Cookie as string, {
      name: "leitor",
      scopes: ["read"],
    });
    const tool = await toolData<{ data: Item[] }>(
      key.token,
      "notifications_list",
      {},
    );
    const rest = await list(asAna);
    expect(tool.data.map((item) => [item.id, item.commentDeleted])).toEqual(
      rest.map((item) => [item.id, item.commentDeleted]),
    );
    expect(tool.data[0]?.commentDeleted).toBe(true);
  });

  test("a mention edited out goes as a deletion for someone who only heard of it by that mention, and becomes a comment for someone who follows the task", async () => {
    const { lucas, ana, asGabriel, task } = await scene();
    const id = await comment(
      asGabriel,
      task.id,
      "@lucas @ana veja a cláusula 4",
    );
    await dispatch();
    const res = await patchComment(asGabriel, id, {
      body: "veja a cláusula 4",
    });
    expect(res.status).toBe(200);
    await dispatch();

    expect(await rowsOf(lucas.id)).toEqual([]);
    const anas = await rowsOf(ana.id);
    expect(anas.map((row) => row.kind)).toEqual(["assignment", "comment"]);
    expect(anas[1]?.payload).toEqual(
      expect.objectContaining({ excerpt: "veja a cláusula 4" }),
    );
  });

  test("a mention edited out of a comment the person already read keeps it, without the excerpt", async () => {
    const { lucas, asGabriel, asLucas, task } = await scene();
    const id = await comment(asGabriel, task.id, "@lucas veja");
    await dispatch();
    await markRead(lucas.id);
    await patchComment(asGabriel, id, { body: "veja" });
    await dispatch();
    expect(await list(asLucas)).toEqual([
      expect.objectContaining({
        kind: "mention",
        excerpt: null,
        commentDeleted: true,
      }),
    ]);
  });

  test("marked unread again, a notification without its excerpt never gets the text of a later edit", async () => {
    const { lucas, asGabriel, asLucas, task } = await scene();
    const id = await comment(asGabriel, task.id, "@lucas veja");
    await dispatch();
    await markRead(lucas.id);
    await patchComment(asGabriel, id, { body: "veja" });
    await dispatch();
    await prisma.notification.updateMany({
      where: { userId: lucas.id },
      data: { readAt: null },
    });
    await patchComment(asGabriel, id, { body: "veja isto" });
    await dispatch();
    expect(await list(asLucas)).toEqual([
      expect.objectContaining({ excerpt: null, commentDeleted: true }),
    ]);
  });

  test("an edit shows the current text on unread notifications, and a read one keeps what was read", async () => {
    const { lucas, ana, asGabriel, task } = await scene();
    const id = await comment(asGabriel, task.id, "@lucas @ana primeira versão");
    await dispatch();
    await markRead(ana.id);
    await patchComment(asGabriel, id, { body: "@lucas @ana segunda versão" });
    await dispatch();
    const lucasRow = (await rowsOf(lucas.id))[0];
    expect(lucasRow?.payload).toEqual(
      expect.objectContaining({ excerpt: "@lucas @ana segunda versão" }),
    );
    const anaRow = (await rowsOf(ana.id)).find((row) => row.kind === "mention");
    expect(anaRow?.payload).toEqual(
      expect.objectContaining({ excerpt: "@lucas @ana primeira versão" }),
    );
    // NOTE: nobody already notified is notified again by the edit.
    expect(await rowsOf(lucas.id)).toHaveLength(1);
  });

  test("a mention added back notifies again only whoever lost their notification", async () => {
    const { lucas, ana, asGabriel, task } = await scene();
    const id = await comment(asGabriel, task.id, "@lucas @ana veja");
    await dispatch();
    // NOTE: Ana read hers, so it stays; Lucas had not, so his goes.
    await markRead(ana.id);
    await patchComment(asGabriel, id, { body: "veja" });
    await dispatch();
    expect(await rowsOf(lucas.id)).toEqual([]);

    await patchComment(asGabriel, id, { body: "@lucas @ana veja de novo" });
    await dispatch();
    expect((await rowsOf(lucas.id)).map((row) => row.kind)).toEqual([
      "mention",
    ]);
    expect(
      (await rowsOf(ana.id)).filter((row) => row.kind === "mention"),
    ).toHaveLength(1);
  });

  test("a comment created and deleted before the dispatcher runs notifies nobody", async () => {
    const { lucas, asGabriel, task } = await scene();
    const id = await comment(asGabriel, task.id, "@lucas veja");
    await deleteComment(asGabriel, id);
    await dispatch();
    expect(await rowsOf(lucas.id)).toEqual([]);
  });

  test("a mention edited out in the same batch as the comment is gone too", async () => {
    const { lucas, asGabriel, task } = await scene();
    const id = await comment(asGabriel, task.id, "@lucas veja");
    await patchComment(asGabriel, id, { body: "veja" });
    await dispatch();
    expect(await rowsOf(lucas.id)).toEqual([]);
  });
});

// NOTE: Codex r1 on #429.
describeIntegration(
  "a comment's notifications, in the order things happened",
  () => {
    beforeEach(async () => {
      await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
    });

    async function scene() {
      const who = await people();
      const project = await createProject(who.asGabriel, { title: "Time" });
      const task = await createTask(who.asGabriel, {
        projectId: project.id,
        title: "Revisar contrato",
        assigneeIds: [who.ana.id.toString()],
      });
      await dispatch();
      return { ...who, task };
    }

    test("a mention removed and added back before the dispatcher runs is still notified", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      await dispatch();
      await patchComment(asGabriel, id, { body: "veja" });
      await patchComment(asGabriel, id, { body: "@lucas veja de novo" });
      await dispatch();
      expect((await rowsOf(lucas.id)).map((row) => row.kind)).toEqual([
        "mention",
      ]);
    });

    test("a mention created, removed and added back in one batch is notified once", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      await patchComment(asGabriel, id, { body: "veja" });
      await patchComment(asGabriel, id, { body: "@lucas veja de novo" });
      await dispatch();
      const rows = await rowsOf(lucas.id);
      expect(rows.map((row) => row.kind)).toEqual(["mention"]);
      expect(rows[0]?.payload).toEqual(
        expect.objectContaining({ excerpt: "@lucas veja de novo" }),
      );
    });

    test("a first mention of someone who only had an unread comment replaces it with a mention of its own, by whoever added it", async () => {
      const { ana, admin, asAdmin, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja a cláusula 4");
      await dispatch();
      const before = await rowsOf(ana.id);
      expect(before.map((row) => row.kind)).toEqual(["assignment", "comment"]);
      // NOTE: Codex r5 on #429. An admin adds the mention to Gabriel's comment: the Inbox names the
      // admin, as it would for a mention written in that edit to anyone else.
      await patchComment(asAdmin, id, { body: "@ana veja a cláusula 4" });
      await dispatch();
      const after = await rowsOf(ana.id);
      expect(after.map((row) => row.kind)).toEqual(["assignment", "mention"]);
      expect(after[1]?.id).not.toBe(before[1]?.id);
      const [mention] = await prisma.notification.findMany({
        where: { id: after[1]?.id },
        select: { actorId: true },
      });
      expect(mention?.actorId).toBe(admin.id);
    });

    // NOTE: Codex r6 on #429. The mention that replaced an unread comment of a follower goes back to
    // being that comment when the mention is edited out again.
    test("a mention added and then removed gives a follower their unread comment back", async () => {
      const { ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja a cláusula 4");
      await dispatch();
      await patchComment(asGabriel, id, { body: "@ana veja a cláusula 4" });
      await dispatch();
      await patchComment(asGabriel, id, { body: "veja a cláusula 4" });
      await dispatch();
      expect(
        (await rowsOf(ana.id)).map((row) => [row.kind, row.readAt]),
      ).toEqual([
        ["assignment", null],
        ["comment", null],
      ]);
    });

    test("a mention an admin added and then removed gives the comment back under its own author", async () => {
      const { ana, gabriel, asAdmin, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja a cláusula 4");
      await dispatch();
      const [original] = await prisma.notification.findMany({
        where: { userId: ana.id, channel: "WEB", kind: "comment" },
        select: { actorId: true, activityId: true },
      });
      expect(original?.actorId).toBe(gabriel.id);
      await patchComment(asAdmin, id, { body: "@ana veja a cláusula 4" });
      await dispatch();
      await patchComment(asAdmin, id, { body: "veja a cláusula 4" });
      await dispatch();
      const rows = await prisma.notification.findMany({
        where: { userId: ana.id, channel: "WEB", kind: "comment" },
        select: { actorId: true, activityId: true, payload: true },
      });
      expect(rows.map((row) => [row.actorId, row.activityId])).toEqual([
        [gabriel.id, original?.activityId ?? null],
      ]);
      expect(rows[0]?.payload).not.toHaveProperty("replacedComment");
    });

    test("a first mention does not replace the comment on a channel that does not take mentions", async () => {
      const { ana, asGabriel, task } = await scene();
      await prisma.notificationPreference.create({
        data: {
          userId: ana.id,
          webKinds: ["assignment", "comment"],
        },
      });
      const id = await comment(asGabriel, task.id, "veja a cláusula 4");
      await dispatch();
      await patchComment(asGabriel, id, { body: "@ana veja a cláusula 4" });
      await dispatch();
      expect((await rowsOf(ana.id)).map((row) => row.kind)).toEqual([
        "assignment",
        "comment",
      ]);
    });

    test("the mention that replaces an unread comment is announced under its own new id, so the browser raises it", async () => {
      const { ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja a cláusula 4");
      await dispatch();
      const [row] = (await rowsOf(ana.id)).filter((r) => r.kind === "comment");
      await patchComment(asGabriel, id, { body: "@ana veja a cláusula 4" });
      const events: Array<{ type: string; created?: string[] }> = [];
      setPublisher((topic, data) => {
        if (topic === `org:1:user:${ana.id}`) events.push(JSON.parse(data));
      });
      try {
        await dispatch();
      } finally {
        setPublisher(() => undefined);
      }
      const [mention] = (await rowsOf(ana.id)).filter(
        (r) => r.kind === "mention",
      );
      expect(mention?.id).not.toBe(row?.id);
      expect(events).toContainEqual({
        type: "notifications.changed",
        created: [String(mention?.id)],
      });
    });

    test("a first mention of someone who already read the comment is a new mention", async () => {
      const { ana, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "veja a cláusula 4");
      await dispatch();
      await markRead(ana.id);
      await patchComment(asGabriel, id, { body: "@ana veja a cláusula 4" });
      await dispatch();
      expect((await rowsOf(ana.id)).map((row) => row.kind)).toEqual([
        "assignment",
        "comment",
        "mention",
      ]);
    });

    test("the lookups by comment can use the partial index", async () => {
      const plan = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
        return tx.$queryRaw<{ "QUERY PLAN": string }[]>`
        EXPLAIN SELECT n.id FROM notifications n WHERE ${ofComment("1")}
      `;
      });
      expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
        "notifications_comment_id_idx",
      );
    });

    // NOTE: Codex r5 on #429. A pass still writing a comment's creation while another claims the
    // edit that removed its mention: the second waits for the first, or it retracts nothing and the
    // creation then writes a mention that is no longer in the comment.
    test("two dispatcher passes take turns, so a mention removed right after its comment is never left behind", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      const first = holdTransaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DISPATCH_LOCK_KEY}::bigint)`;
        await tx.$queryRaw`
          SELECT id FROM activities WHERE dispatched_at IS NULL ORDER BY id FOR UPDATE
        `;
      });
      await first.held;
      // NOTE: the edit takes the same lock since fazer-ai/projects#470, so it waits for the pass too.
      const editing = patchComment(asGabriel, id, { body: "veja" });
      await waitForLockAttempt();
      const second = dispatch();
      await Promise.race([
        second,
        waitForLockWaiters(1, 2_000).catch(() => undefined),
      ]);
      first.release();
      await first.done;
      expect((await editing).status).toBe(200);
      await second;
      await dispatch();
      expect(
        (await rowsOf(lucas.id)).filter((row) => row.kind === "mention"),
      ).toEqual([]);
    });

    // NOTE: Codex r7 on #429. Every edit costs its own round trips, so a long run of them is cut into
    // passes that each fit the transaction's budget, in order, and the run still drains.
    test("a run of comment edits is dispatched a bounded number of segments at a time, in order", async () => {
      const { lucas, asGabriel, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas v0");
      await dispatch();
      const edits = DISPATCH_SEGMENT_LIMIT + 4;
      for (let i = 1; i <= edits; i++)
        await patchComment(asGabriel, id, { body: `@lucas v${i}` });
      const first = await dispatchBatch(new Date());
      expect(first.activities).toBe(DISPATCH_SEGMENT_LIMIT);
      expect(first.more).toBe(true);
      expect(
        await prisma.activity.count({ where: { dispatchedAt: null } }),
      ).toBe(edits - DISPATCH_SEGMENT_LIMIT);
      await dispatch();
      expect(
        await prisma.activity.count({ where: { dispatchedAt: null } }),
      ).toBe(0);
      const rows = await rowsOf(lucas.id);
      expect(rows.map((row) => row.kind)).toEqual(["mention"]);
      expect(rows[0]?.payload).toEqual(
        expect.objectContaining({ excerpt: `@lucas v${edits}` }),
      );
    });

    // NOTE: the deletion classifies in its own write since fazer-ai/projects#470, so that write is
    // what the read races against, and its answer says what it found.
    test("a notification read while the deletion is classifying stays, without the excerpt", async () => {
      const { lucas, asGabriel, asLucas, task } = await scene();
      const id = await comment(asGabriel, task.id, "@lucas veja");
      await dispatch();
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => {};
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      // NOTE: the read holds the row's lock until the dispatcher is seen waiting on a lock.
      const reading = prisma.$transaction(
        async (tx) => {
          await tx.notification.updateMany({
            where: { userId: lucas.id, readAt: null },
            data: { readAt: new Date() },
          });
          locked();
          await held;
        },
        { timeout: 30_000 },
      );
      await isLocked;
      const deleting = deleteComment(asGabriel, id);
      for (;;) {
        const waiting = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
      `;
        if ((waiting[0]?.n ?? 0n) > 0n) break;
        await Bun.sleep(10);
      }
      release();
      await reading;
      const res = await deleting;
      expect(res.status).toBe(200);
      expect(
        ((await res.json()) as { notifications: unknown[] }).notifications,
      ).toContainEqual({
        handle: "lucas",
        channel: "WEB",
        outcome: "kept_read",
      });
      await dispatch();
      expect(await list(asLucas)).toEqual([
        expect.objectContaining({ kind: "mention", commentDeleted: true }),
      ]);
    });
  },
);
