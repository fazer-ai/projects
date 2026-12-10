import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  type Comment,
  deleteComment,
  patchComment,
  people,
  postProjectComment,
  postTaskComment,
  projectComments,
  reactTo,
  taskComments,
  unsubscribe,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import {
  agentWithKey,
  createProject,
  createTask,
  okJson,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#458. Replies one level deep: a page counts roots, each with its newest
// replies and how many it has; a reply to a reply joins the root; a deleted root with replies stays
// as a placeholder; a reply notifies the people in its thread.

type Reply = Comment & { parentId: string | null };
type Root = Reply & {
  replies: Reply[];
  repliesCount: number;
  deleted: boolean;
};
type Page<T> = { data: T[]; total: number; limit: number; offset: number };

const reply = (headers: Record<string, string>, id: string, body: string) =>
  json(`/api/v1/comments/${id}/replies`, "POST", { body }, headers);
const replies = (headers: Record<string, string>, id: string, query = "") =>
  api(`/api/v1/comments/${id}/replies${query}`, { headers });

async function threadOf(headers: Record<string, string>, taskId: string) {
  return okJson<Page<Root>>(await taskComments(headers, taskId), 200);
}

async function setup() {
  const who = await people();
  const project = await createProject(who.asGabriel, { title: "Time" });
  await json(
    `/api/v1/projects/${project.id}/members`,
    "POST",
    { userId: who.lucas.id.toString() },
    who.asGabriel,
  );
  await json(
    `/api/v1/projects/${project.id}/members`,
    "POST",
    { userId: who.ana.id.toString() },
    who.asGabriel,
  );
  const task = await createTask(who.asGabriel, {
    title: "Contrato",
    projectId: project.id,
  });
  return { ...who, project, task };
}

describeIntegration("comment replies", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });
  afterAll(resetTaskFixtures);

  test("a reply sits under its root, a reply to a reply joins the same root, and the page counts roots while the task counts every comment", async () => {
    const { asGabriel, asLucas, asAna, task } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "dois pontos" }),
      201,
    );
    expect(root.parentId).toBeNull();
    const first = await okJson<Reply>(
      await reply(asLucas, root.id, "sobre o primeiro"),
      201,
    );
    expect(first.parentId).toBe(root.id);
    const nested = await okJson<Reply>(
      await reply(asAna, first.id, "@lucas e o segundo?"),
      201,
    );
    expect(nested.parentId).toBe(root.id);
    expect(nested.mentionedHandles).toEqual(["lucas"]);
    await okJson(
      await postTaskComment(asAna, task.id, { body: "outra raiz" }),
      201,
    );

    const page = await threadOf(asGabriel, task.id);
    expect(page.total).toBe(2);
    expect(page.data.map((c) => [c.body, c.repliesCount, c.deleted])).toEqual([
      ["dois pontos", 2, false],
      ["outra raiz", 0, false],
    ]);
    expect(page.data[0]?.replies.map((r) => r.body)).toEqual([
      "sobre o primeiro",
      "@lucas e o segundo?",
    ]);
    expect((await readTask(asGabriel, task.id)).commentsCount).toBe(4);
  });

  test("a root carries its newest three replies, oldest first, and the rest come from its replies route", async () => {
    const { asGabriel, asLucas, task } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    for (const n of [1, 2, 3, 4, 5])
      await okJson(await reply(asLucas, root.id, `r${n}`), 201);

    const [shown] = (await threadOf(asGabriel, task.id)).data;
    expect(shown?.repliesCount).toBe(5);
    expect(shown?.replies.map((r) => r.body)).toEqual(["r3", "r4", "r5"]);

    const all = await okJson<Page<Reply>>(
      await replies(asGabriel, root.id),
      200,
    );
    expect(all.total).toBe(5);
    expect(all.data.map((r) => r.body)).toEqual(["r1", "r2", "r3", "r4", "r5"]);
    const second = await okJson<Page<Reply>>(
      await replies(asGabriel, root.id, "?limit=2&offset=2"),
      200,
    );
    expect(second.data.map((r) => r.body)).toEqual(["r3", "r4"]);
    // NOTE: the replies route is a root's: a reply has none.
    const firstReply = all.data[0] as Reply;
    expect((await replies(asGabriel, firstReply.id)).status).toBe(404);
  });

  test("a root deleted with replies stays as a placeholder with no body, and goes once its last reply does", async () => {
    const { asGabriel, asLucas, task } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "@lucas segredo" }),
      201,
    );
    const answer = await okJson<Reply>(
      await reply(asLucas, root.id, "resposta"),
      201,
    );
    await okJson(await reactTo(asLucas, root.id, "👍"), 200);
    expect((await deleteComment(asGabriel, root.id)).status).toBe(200);

    const page = await threadOf(asLucas, task.id);
    expect(page.total).toBe(1);
    const [placeholder] = page.data;
    expect(placeholder).toMatchObject({
      id: root.id,
      deleted: true,
      body: "",
      mentionUserIds: [],
      mentionedHandles: [],
      reactions: [],
      repliesCount: 1,
    });
    expect(placeholder?.replies.map((r) => r.body)).toEqual(["resposta"]);
    // NOTE: holdout s8 on #488. The thread goes on: the placeholder and its replies are answered,
    // each reply filed under the placeholder; the root is no comment to edit.
    const onRoot = await okJson<Reply>(
      await reply(asLucas, root.id, "ainda?"),
      201,
    );
    const onReply = await okJson<Reply>(
      await reply(asGabriel, answer.id, "sigo aqui"),
      201,
    );
    expect([onRoot.parentId, onReply.parentId]).toEqual([root.id, root.id]);
    expect(
      (await patchComment(asGabriel, root.id, { body: "de novo" })).status,
    ).toBe(404);
    // NOTE: a deleted reply takes none.
    expect((await deleteComment(asGabriel, onReply.id)).status).toBe(200);
    expect((await reply(asLucas, onReply.id, "e esta?")).status).toBe(404);

    for (const left of [answer, onRoot])
      expect((await deleteComment(asLucas, left.id)).status).toBe(200);
    expect((await threadOf(asLucas, task.id)).data).toEqual([]);
    expect((await replies(asLucas, root.id)).status).toBe(404);
    expect((await reply(asLucas, root.id, "e agora?")).status).toBe(404);
  });

  // NOTE: holdout s4 on #488. A comment on a task or a project is a root; one that names a parent
  // is refused, not filed as a root.
  test("a new comment that names a parent is refused, not filed as a root", async () => {
    const { asGabriel, task, project } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    for (const field of ["parentId", "replyToCommentId"]) {
      const onTask = await postTaskComment(asGabriel, task.id, {
        body: "sou resposta?",
        [field]: root.id,
      } as never);
      expect(onTask.status).toBe(422);
      expect(await onTask.json()).toEqual({
        error: `The field "${field}" is invalid`,
      });
      const onProject = await json(
        `/api/v1/projects/${project.id}/comments`,
        "POST",
        { body: "sou resposta?", [field]: root.id },
        asGabriel,
      );
      expect(onProject.status).toBe(422);
    }
    expect((await threadOf(asGabriel, task.id)).total).toBe(1);
  });

  test("a reply is refused for a comment that is gone or on an entity the caller cannot see, and for a blank body", async () => {
    const { asGabriel, asLucas, task, gabriel } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    expect((await reply(asLucas, "999999", "oi")).status).toBe(404);
    expect((await reply(asLucas, root.id, "   ")).status).toBe(422);

    const hidden = await createProject(asGabriel, {
      title: "Só meu",
      isPrivate: true,
    });
    const privateTask = await createTask(asGabriel, {
      title: "privado",
      projectId: hidden.id,
    });
    const secret = await okJson<Reply>(
      await postTaskComment(asGabriel, privateTask.id, { body: "privado" }),
      201,
    );
    expect((await reply(asLucas, secret.id, "posso?")).status).toBe(404);
    expect((await replies(asLucas, secret.id)).status).toBe(404);
    expect(gabriel.id).toBeDefined();
  });

  test("the database refuses a reply to a reply and a reply on another entity", async () => {
    const { asGabriel, asLucas, task, project } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    const answer = await okJson<Reply>(
      await reply(asLucas, root.id, "resposta"),
      201,
    );
    const author = BigInt(root.authorId);
    await expect(
      (async () =>
        prisma.comment.create({
          data: {
            orgId: 1n,
            entityType: "TASK",
            entityId: BigInt(task.id),
            authorId: author,
            authorVia: "WEB",
            body: "neta",
            parentId: BigInt(answer.id),
          },
        }))(),
    ).rejects.toThrow();
    await expect(
      (async () =>
        prisma.comment.create({
          data: {
            orgId: 1n,
            entityType: "PROJECT",
            entityId: BigInt(project.id),
            authorId: author,
            authorVia: "WEB",
            body: "em outro lugar",
            parentId: BigInt(root.id),
          },
        }))(),
    ).rejects.toThrow();
  });

  test("a reply notifies the root's author and whoever replied, followers or not, and never the replier", async () => {
    const { gabriel, lucas, ana, asGabriel, asLucas, asAna, task } =
      await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    await okJson(await reply(asLucas, root.id, "primeira"), 201);
    await dispatchPending(new Date());
    // NOTE: both left the task's followers: only the thread brings them the reply.
    expect((await unsubscribe(asGabriel, task.id)).status).toBeLessThan(300);
    expect((await unsubscribe(asLucas, task.id)).status).toBeLessThan(300);
    await prisma.notification.deleteMany();

    const answer = await okJson<Reply>(
      await reply(asAna, root.id, "segunda"),
      201,
    );
    await dispatchPending(new Date());
    const heard = await prisma.notification.findMany({
      where: { channel: "WEB" },
      select: { userId: true, kind: true, actorId: true },
      orderBy: { userId: "asc" },
    });
    expect(heard).toEqual([
      { userId: gabriel.id, kind: "comment", actorId: ana.id },
      { userId: lucas.id, kind: "comment", actorId: ana.id },
    ]);
    const activity = await prisma.activity.findFirstOrThrow({
      where: { action: "comment.created", entityId: BigInt(task.id) },
      orderBy: { id: "desc" },
      select: { meta: true },
    });
    expect(activity.meta).toMatchObject({
      commentId: answer.id,
      parentId: root.id,
    });
  });

  test("a project's thread takes replies the same way", async () => {
    const { asGabriel, asLucas, project } = await setup();
    const root = await okJson<Reply>(
      await postProjectComment(asGabriel, project.id, { body: "no projeto" }),
      201,
    );
    const answer = await okJson<Reply>(
      await reply(asLucas, root.id, "respondido"),
      201,
    );
    expect(answer).toMatchObject({
      entityType: "PROJECT",
      entityId: project.id,
      parentId: root.id,
    });
    const page = await okJson<Page<Root>>(
      await projectComments(asGabriel, project.id),
      200,
    );
    expect(
      page.data.map((c) => [c.body, c.replies.map((r) => r.body)]),
    ).toEqual([["no projeto", ["respondido"]]]);
  });

  test("through MCP, task_comment answers a comment with replyToCommentId and comment_replies reads the whole thread", async () => {
    const { asGabriel, asLucas, task, project } = await setup();
    const bot = await agentWithKey(asLucas, "lucasbot");
    const token = (bot.headers.Authorization ?? "").replace(/^Bearer /, "");
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    const answered = await toolData<{ created: Reply }>(token, "task_comment", {
      taskId: task.id,
      body: "pelo agente",
      replyToCommentId: root.id,
    });
    expect(answered.created).toMatchObject({
      parentId: root.id,
      authorVia: "MCP",
    });
    const nested = await toolData<{ created: Reply }>(token, "task_comment", {
      taskId: task.id,
      body: "na mesma conversa",
      replyToCommentId: answered.created.id,
    });
    expect(nested.created.parentId).toBe(root.id);

    const listed = await toolData<Page<Root>>(token, "task_comments", {
      taskId: task.id,
    });
    expect(listed.data.map((c) => [c.id, c.repliesCount])).toEqual([
      [root.id, 2],
    ]);
    const thread = await toolData<Page<Reply>>(token, "comment_replies", {
      commentId: root.id,
    });
    expect(thread.data.map((r) => r.body)).toEqual([
      "pelo agente",
      "na mesma conversa",
    ]);

    // NOTE: a comment on another task, or one that is gone, is not_found.
    const other = await createTask(asGabriel, {
      title: "outra",
      projectId: project.id,
    });
    expect(
      (
        await toolError(token, "task_comment", {
          taskId: other.id,
          body: "fora do lugar",
          replyToCommentId: root.id,
        })
      ).code,
    ).toBe("not_found");
    expect(
      (await toolError(token, "comment_replies", { commentId: "999999" })).code,
    ).toBe("not_found");
  });

  test("an Idempotency-Key replays the same reply instead of writing two", async () => {
    const { asGabriel, asLucas, task } = await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "raiz" }),
      201,
    );
    const headers = { ...asLucas, "idempotency-key": "reply-once" };
    const first = await okJson<Reply>(
      await reply(headers, root.id, "uma"),
      201,
    );
    const again = await okJson<Reply>(
      await reply(headers, root.id, "uma"),
      201,
    );
    expect(again.id).toBe(first.id);
    expect(
      await prisma.comment.count({ where: { parentId: BigInt(root.id) } }),
    ).toBe(1);
  });

  // NOTE: fazer-ai/projects#490. Someone in the thread hears of a reply as a `comment` whether they
  // follow the task or not, so a mention of them edited out of the reply keeps their notification as
  // a `comment`, as it does for a follower. Someone who is only in another thread of the task is not.
  async function threadWithMentions() {
    const { asGabriel, asLucas, asAna, ana, gabriel, lucas, task } =
      await setup();
    const root = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "dois pontos" }),
      201,
    );
    await okJson(
      await postTaskComment(asLucas, task.id, { body: "outra raiz" }),
      201,
    );
    await dispatchPending(new Date());
    expect((await unsubscribe(asGabriel, task.id)).status).toBeLessThan(300);
    expect((await unsubscribe(asLucas, task.id)).status).toBeLessThan(300);
    await prisma.notification.deleteMany();
    return { asAna, ana, gabriel, lucas, root, task };
  }

  const webKinds = async () =>
    prisma.notification.findMany({
      where: { channel: "WEB" },
      select: { userId: true, kind: true },
      orderBy: { userId: "asc" },
    });

  test("a mention edited out of a reply keeps the root author's notification as a comment, though they left the task's followers", async () => {
    const { asAna, gabriel, lucas, root } = await threadWithMentions();
    const answer = await okJson<Reply>(
      await reply(asAna, root.id, "@gabriel @lucas vejam"),
      201,
    );
    await dispatchPending(new Date());
    expect(await webKinds()).toEqual([
      { userId: gabriel.id, kind: "mention" },
      { userId: lucas.id, kind: "mention" },
    ]);

    const res = await patchComment(asAna, answer.id, { body: "vejam" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      notifications: { handle: string; channel: string; outcome: string }[];
    };
    expect(
      [...body.notifications].sort((a, b) => a.handle.localeCompare(b.handle)),
    ).toEqual([
      { handle: "gabriel", channel: "WEB", outcome: "kept_as_comment" },
      { handle: "lucas", channel: "WEB", outcome: "removed" },
    ]);
    await dispatchPending(new Date());
    expect(await webKinds()).toEqual([{ userId: gabriel.id, kind: "comment" }]);
  });

  test("a mention edited out before the dispatcher reaches the reply leaves the root author a comment of it", async () => {
    const { asAna, gabriel, root } = await threadWithMentions();
    const answer = await okJson<Reply>(
      await reply(asAna, root.id, "@gabriel @lucas vejam"),
      201,
    );
    expect(
      (await patchComment(asAna, answer.id, { body: "vejam" })).status,
    ).toBe(200);
    await dispatchPending(new Date());
    expect(await webKinds()).toEqual([{ userId: gabriel.id, kind: "comment" }]);
  });

  // NOTE: the dispatcher's own pass over the edit, which the write leaves nothing to do in the usual
  // order: here the comment is changed and its `comment.updated` recorded without the write, so the
  // pass is the one that finds the mentions to take back.
  test("the dispatcher's pass over an edit that removed the mentions keeps the root author's as a comment", async () => {
    const { asAna, ana, gabriel, lucas, root, task } =
      await threadWithMentions();
    const answer = await okJson<Reply>(
      await reply(asAna, root.id, "@gabriel @lucas vejam"),
      201,
    );
    await dispatchPending(new Date());
    await prisma.comment.update({
      where: { id: BigInt(answer.id) },
      data: { body: "vejam", mentionUserIds: [] },
    });
    await prisma.activity.create({
      data: {
        orgId: 1n,
        entityType: "TASK",
        entityId: BigInt(task.id),
        actorId: ana.id,
        actorVia: "WEB",
        action: "comment.updated",
        before: {
          body: "@gabriel @lucas vejam",
          mentionUserIds: [gabriel.id.toString(), lucas.id.toString()],
        },
        after: { body: "vejam", mentionUserIds: [] },
        meta: { commentId: answer.id, mentionedUserIds: [], excerpt: "vejam" },
      },
    });
    await dispatchPending(new Date());
    expect(await webKinds()).toEqual([{ userId: gabriel.id, kind: "comment" }]);
  });

  // NOTE: fazer-ai/projects#501. An agent in the thread stands for its owner: agents are never
  // recipients, so a thread its agent opened told the owner of no reply. The actor rule holds: the
  // owner's default agent is the owner, any other agent of theirs is a separate actor.
  test("a thread an agent opened or replied in tells its owner of the replies, and only the owner's default agent counts as the owner replying", async () => {
    const { gabriel, ana, asGabriel, asAna, task } = await setup();
    const bot = await agentWithKey(asGabriel, "gabrielbot");
    const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "padrao",
      scopes: ["read", "write"],
    });
    const asDefault = { Authorization: `Bearer ${token}` };
    const root = await okJson<Reply>(
      await postTaskComment(bot.headers, task.id, { body: "pelo robô" }),
      201,
    );
    await dispatchPending(new Date());
    expect((await unsubscribe(asGabriel, task.id)).status).toBeLessThan(300);
    const webOf = (userId: bigint) =>
      prisma.notification.findMany({
        where: { channel: "WEB", userId },
        select: { kind: true, actorId: true },
      });

    await prisma.notification.deleteMany();
    await okJson(await reply(asAna, root.id, "da Ana"), 201);
    await dispatchPending(new Date());
    expect(await webOf(gabriel.id)).toEqual([
      { kind: "comment", actorId: ana.id },
    ]);
    const activity = await prisma.activity.findFirstOrThrow({
      where: { action: "comment.created", entityId: BigInt(task.id) },
      orderBy: { id: "desc" },
      select: { meta: true },
    });
    expect(
      (activity.meta as { threadUserIds: string[] }).threadUserIds,
    ).toEqual([gabriel.id.toString()]);

    // NOTE: the owner replying in their agent's thread is not in it twice.
    await okJson(await reply(asGabriel, root.id, "do Gabriel"), 201);
    const own = await prisma.activity.findFirstOrThrow({
      where: { action: "comment.created", entityId: BigInt(task.id) },
      orderBy: { id: "desc" },
      select: { meta: true },
    });
    expect((own.meta as { threadUserIds: string[] }).threadUserIds).toEqual([
      ana.id.toString(),
    ]);
    await dispatchPending(new Date());
    expect((await unsubscribe(asGabriel, task.id)).status).toBeLessThan(300);

    // NOTE: the owner's default agent replying is the owner replying.
    await prisma.notification.deleteMany();
    await okJson(await reply(asDefault, root.id, "pelo padrão"), 201);
    await dispatchPending(new Date());
    expect(await webOf(gabriel.id)).toEqual([]);

    // NOTE: another agent of theirs is a separate actor, and its owner hears it.
    const other = await okJson<Reply>(
      await postTaskComment(asDefault, task.id, { body: "outra raiz" }),
      201,
    );
    await dispatchPending(new Date());
    expect((await unsubscribe(asGabriel, task.id)).status).toBeLessThan(300);
    await prisma.notification.deleteMany();
    await okJson(await reply(bot.headers, other.id, "pelo robô"), 201);
    await dispatchPending(new Date());
    expect(await webOf(gabriel.id)).toEqual([
      { kind: "comment", actorId: BigInt(bot.id) },
    ]);
    expect(
      await prisma.notification.count({ where: { userId: BigInt(bot.id) } }),
    ).toBe(0);

    // NOTE: and so is that agent replying in its own thread.
    await prisma.notification.deleteMany();
    await okJson(await reply(bot.headers, root.id, "de novo o robô"), 201);
    await dispatchPending(new Date());
    expect(await webOf(gabriel.id)).toEqual([
      { kind: "comment", actorId: BigInt(bot.id) },
    ]);
  });

  // NOTE: fazer-ai/projects#501. An agent that only replied is in the thread for its owner too.
  test("an agent that replied in a thread tells its owner of the replies after it", async () => {
    const { gabriel, lucas, asGabriel, asAna, asLucas, task } = await setup();
    const bot = await agentWithKey(asGabriel, "gabrielbot");
    const root = await okJson<Reply>(
      await postTaskComment(asAna, task.id, { body: "da Ana" }),
      201,
    );
    await okJson(await reply(bot.headers, root.id, "pelo robô"), 201);
    await dispatchPending(new Date());
    expect((await unsubscribe(asGabriel, task.id)).status).toBeLessThan(300);
    await prisma.notification.deleteMany();
    await okJson(await reply(asLucas, root.id, "do Lucas"), 201);
    await dispatchPending(new Date());
    expect(
      await prisma.notification.findMany({
        where: { channel: "WEB", userId: gabriel.id },
        select: { kind: true, actorId: true },
      }),
    ).toEqual([{ kind: "comment", actorId: lucas.id }]);
  });
});
