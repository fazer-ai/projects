import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  activitiesOf,
  type Comment,
  commentList,
  deleteComment,
  holdTransaction,
  people,
  postProjectComment,
  postTaskComment,
  reactTo,
  unreact,
  waitForLockWaiters,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, withBearer } from "./helpers/principals";
import { dispatch } from "./helpers/reviews";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#407: reactions on a comment. Anyone who sees the comment reacts as
// themselves, once per emoji (any one emoji since #460); adding one already there or removing one that is not
// writes nothing; every change is recorded for `/changes`, stays out of the task's history and
// notifies nobody; REST and MCP answer the same comment.

async function keyOf(cookie: string, scopes = ["read", "write"]) {
  const { token } = await createKeyByCookie(cookie, { name: "claude", scopes });
  return { token, bearer: withBearer(token) };
}

const summary = (comment: Comment) =>
  comment.reactions.map((reaction) => ({
    emoji: reaction.emoji,
    count: reaction.count,
    handles: reaction.users.map((user) => user.handle),
  }));

async function commented(headers: Record<string, string>, taskId: string) {
  return okJson<Comment>(
    await postTaskComment(headers, taskId, { body: "pode olhar?" }),
    201,
  );
}

describeIntegration("comment reactions", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("people add and take back reactions; repeats change nothing; the list carries them in the order each emoji was first used, with who reacted, oldest first", async () => {
    const { asGabriel, asLucas, asAna } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await commented(asGabriel, task.id);
    expect(comment.reactions).toEqual([]);

    await okJson(await reactTo(asLucas, comment.id, "🎉"));
    await okJson(await reactTo(asLucas, comment.id, "👍"));
    const both = await okJson<Comment>(await reactTo(asAna, comment.id, "👍"));
    // NOTE: fazer-ai/projects#460. 🎉 was used first, so it comes first.
    expect(summary(both)).toEqual([
      { emoji: "🎉", count: 1, handles: ["lucas"] },
      { emoji: "👍", count: 2, handles: ["lucas", "ana"] },
    ]);
    const again = await okJson<Comment>(await reactTo(asAna, comment.id, "👍"));
    expect(summary(again)).toEqual(summary(both));

    const taken = await okJson<Comment>(
      await unreact(asLucas, comment.id, "👍"),
    );
    expect(summary(taken)).toEqual([
      { emoji: "🎉", count: 1, handles: ["lucas"] },
      { emoji: "👍", count: 1, handles: ["ana"] },
    ]);
    await okJson(await unreact(asLucas, comment.id, "👍"));
    await okJson(await unreact(asGabriel, comment.id, "❤️"));

    const {
      data: [listed],
    } = await commentList(asGabriel, task.id);
    expect(summary(listed as Comment)).toEqual(summary(taken));

    const recorded = (await activitiesOf("TASK", task.id))
      .filter(
        (row) =>
          row.action.startsWith("comment.") && row.action.endsWith("reacted"),
      )
      .map((row) => [row.action, row.meta]);
    expect(recorded).toEqual([
      ["comment.reacted", { commentId: comment.id, emoji: "🎉" }],
      ["comment.reacted", { commentId: comment.id, emoji: "👍" }],
      ["comment.reacted", { commentId: comment.id, emoji: "👍" }],
      ["comment.unreacted", { commentId: comment.id, emoji: "👍" }],
    ]);

    const history = await okJson<{ data: { action: string }[] }>(
      await api(`/api/v1/tasks/${task.id}/activity`, { headers: asGabriel }),
    );
    expect(
      history.data.filter((row) => row.action.endsWith("reacted")),
    ).toEqual([]);
  });

  test("anything but one emoji is a 422; a comment the caller cannot see, or a deleted one, is a 404; a read key is refused", async () => {
    const { asGabriel, asLucas } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const task = await createTask(asGabriel, {
      title: "h",
      projectId: secret.id,
    });
    const comment = await commented(asGabriel, task.id);

    for (const notOne of ["", "ok", "👍👍", "👍 ", "🏽", "❤"])
      expect((await reactTo(asGabriel, comment.id, notOne)).status).toBe(422);
    expect(await prisma.commentReaction.count()).toBe(0);
    expect((await reactTo(asLucas, comment.id, "👍")).status).toBe(404);
    expect((await unreact(asLucas, comment.id, "👍")).status).toBe(404);
    expect((await reactTo(asGabriel, "999999999", "👍")).status).toBe(404);

    const reader = await keyOf(asGabriel.Cookie as string, ["read"]);
    expect((await reactTo(reader.bearer, comment.id, "👍")).status).toBe(403);

    expect((await deleteComment(asGabriel, comment.id)).status).toBe(200);
    expect((await reactTo(asGabriel, comment.id, "👍")).status).toBe(404);
    expect(await prisma.commentReaction.count()).toBe(0);
  });

  // NOTE: a client that sends no body with a DELETE names the emoji in the query, and a deleted
  // comment takes its reactions with it.
  test("a reaction is taken back with the emoji in the query, and deleting the comment deletes its reactions", async () => {
    const { asGabriel, asLucas } = await people();
    const task = await createTask(asGabriel, { title: "t" });
    const comment = await commented(asGabriel, task.id);
    await okJson(await reactTo(asGabriel, comment.id, "👍"));
    const taken = await okJson<Comment>(
      await api(
        `/api/v1/comments/${comment.id}/reactions?emoji=${encodeURIComponent("👍")}`,
        { method: "DELETE", headers: asGabriel },
      ),
    );
    expect(taken.reactions).toEqual([]);
    const none = await api(`/api/v1/comments/${comment.id}/reactions`, {
      method: "DELETE",
      headers: asGabriel,
    });
    expect(none.status).toBe(422);

    await okJson(await reactTo(asGabriel, comment.id, "🎉"));
    expect(
      await prisma.commentReaction.count({
        where: { commentId: BigInt(comment.id) },
      }),
    ).toBe(1);
    expect((await deleteComment(asGabriel, comment.id)).status).toBe(200);
    expect(
      await prisma.commentReaction.count({
        where: { commentId: BigInt(comment.id) },
      }),
    ).toBe(0);
    expect((await reactTo(asLucas, comment.id, "🎉")).status).toBe(404);
  });

  test("a project's comment takes reactions too", async () => {
    const { asGabriel, asAna } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const comment = await okJson<Comment>(
      await postProjectComment(asGabriel, project.id, { body: "no projeto" }),
      201,
    );
    const after = await okJson<Comment>(await reactTo(asAna, comment.id, "👀"));
    expect(summary(after)).toEqual([
      { emoji: "👀", count: 1, handles: ["ana"] },
    ]);
    const [row] = await activitiesOf("PROJECT", project.id, "comment.reacted");
    expect(row?.meta).toEqual({ commentId: comment.id, emoji: "👀" });
  });

  test("comment_react answers what the REST route answers, as the agent itself, and remove takes it back", async () => {
    const { asGabriel } = await people();
    const key = await keyOf(asGabriel.Cookie as string);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await commented(asGabriel, task.id);

    const added = await toolData<{ before: Comment; after: Comment }>(
      key.token,
      "comment_react",
      { commentId: comment.id, emoji: "✅" },
    );
    expect(added.before.reactions).toEqual([]);
    expect(added.after.reactions).toHaveLength(1);
    const [reaction] = added.after.reactions;
    expect(reaction?.users.map((user) => user.kind)).toEqual(["AGENT"]);
    const {
      data: [listed],
    } = await commentList(asGabriel, task.id);
    expect((listed as Comment).reactions).toEqual(added.after.reactions);

    const removed = await toolData<{ before: Comment; after: Comment }>(
      key.token,
      "comment_react",
      { commentId: comment.id, emoji: "✅", remove: true },
    );
    expect(removed.after.reactions).toEqual([]);
    expect(
      (
        await toolError(key.token, "comment_react", {
          commentId: comment.id,
          emoji: "não",
        })
      ).code,
    ).toBe("invalid_arguments");
  });

  // NOTE: fazer-ai/projects#460. Any one emoji is a reaction, the composed ones included, on REST
  // and on MCP, stored and answered exactly as sent.
  test("any one emoji is a reaction: a sequence, a skin tone, a flag and a keycap, on REST and MCP", async () => {
    const { asGabriel, asLucas } = await people();
    const key = await keyOf(asGabriel.Cookie as string);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await commented(asGabriel, task.id);
    const composed = ["🙃", "👨‍👩‍👧", "👍🏽", "🇧🇷", "1️⃣"];
    for (const emoji of composed.slice(0, 4))
      await okJson(await reactTo(asLucas, comment.id, emoji));
    const viaTool = await toolData<{ after: Comment }>(
      key.token,
      "comment_react",
      { commentId: comment.id, emoji: "1️⃣" },
    );
    expect(viaTool.after.reactions.map((reaction) => reaction.emoji)).toEqual(
      composed,
    );
    const stored = await prisma.commentReaction.findMany({
      orderBy: { createdAt: "asc" },
      select: { emoji: true },
    });
    expect(stored.map((row) => row.emoji)).toEqual(composed);
    const taken = await okJson<Comment>(
      await unreact(asLucas, comment.id, "👨‍👩‍👧"),
    );
    expect(taken.reactions.map((reaction) => reaction.emoji)).toEqual([
      "🙃",
      "👍🏽",
      "🇧🇷",
      "1️⃣",
    ]);
  });

  // NOTE: fazer-ai/projects#460. The database holds a short non-empty value, not the six.
  test("the database refuses an empty or overlong emoji written past the API", async () => {
    const { asGabriel, gabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await commented(asGabriel, task.id);
    // NOTE: `.then` turns Prisma's lazy promise into one `rejects` can await.
    for (const emoji of ["", "x".repeat(41)])
      await expect(
        prisma.commentReaction
          .create({
            data: {
              commentId: BigInt(comment.id),
              userId: BigInt(gabriel.id),
              emoji,
            },
          })
          .then((row) => row),
      ).rejects.toThrow();
    await prisma.commentReaction.create({
      data: {
        orgId: 1n,
        commentId: BigInt(comment.id),
        userId: BigInt(gabriel.id),
        emoji: "🦜",
      },
    });
  });

  // NOTE: Codex r1 on #436. A second add of the same reaction that read the list before the first
  // committed waits on it, inserts nothing, and still answers the list with the reaction in it.
  test("an add that loses the race to the same add answers the reaction that is there", async () => {
    const { asGabriel, lucas, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await commented(asGabriel, task.id);
    const first = holdTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO comment_reactions (org_id, comment_id, user_id, emoji)
        VALUES (1, ${BigInt(comment.id)}, ${lucas.id}, '👍')
      `;
    });
    await first.held;
    const second = reactTo(asLucas, comment.id, "👍");
    await waitForLockWaiters(1, 5_000);
    first.release();
    await first.done;
    expect(summary(await okJson<Comment>(await second))).toEqual([
      { emoji: "👍", count: 1, handles: ["lucas"] },
    ]);
  });

  test("the same Idempotency-Key replays the first answer, and a reaction notifies nobody", async () => {
    const { asGabriel, asLucas, gabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const comment = await commented(asGabriel, task.id);
    await dispatch();
    const before = await prisma.notification.count({
      where: { userId: gabriel.id },
    });

    const keyed = { ...asLucas, "Idempotency-Key": "react-1" };
    const first = await okJson<Comment>(await reactTo(keyed, comment.id, "❤️"));
    await okJson(await unreact(asLucas, comment.id, "❤️"));
    const replay = await reactTo(keyed, comment.id, "❤️");
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(summary(await okJson<Comment>(replay))).toEqual(summary(first));
    const {
      data: [listed],
    } = await commentList(asGabriel, task.id);
    expect((listed as Comment).reactions).toEqual([]);

    await dispatch();
    expect(
      await prisma.notification.count({ where: { userId: gabriel.id } }),
    ).toBe(before);
  });
});
