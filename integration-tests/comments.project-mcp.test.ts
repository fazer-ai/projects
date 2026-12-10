import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  type Comment,
  people,
  postProjectComment,
  postTaskComment,
  projectComments,
  unsubscribeFromProject,
} from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { createKeyByCookie, withBearer } from "./helpers/principals";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#495. A project's thread through MCP, replies included, with the same
// answers and refusals as GET and POST /projects/:id/comments and POST /comments/:id/replies.

type Reply = Comment & { parentId: string | null };
type Root = Reply & {
  replies: Reply[];
  repliesCount: number;
  deleted: boolean;
};
type Page = { data: Root[]; total: number; limit: number; offset: number };
type Created = { created: Reply; mentionedHandles: string[] };

async function keyOf(cookie: string, scopes = ["read", "write"]) {
  const { token } = await createKeyByCookie(cookie, { name: "claude", scopes });
  return { token, bearer: withBearer(token) };
}

describeIntegration("a project's comments through MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("project_comments answers what GET /projects/:id/comments answers, replies included, and not_found for a project the key cannot see", async () => {
    const { asGabriel, asAna } = await people();
    const gabrielKey = await keyOf(asGabriel.Cookie as string);
    const anaKey = await keyOf(asAna.Cookie as string);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const first = await okJson<Reply>(
      await postProjectComment(asGabriel, open.id, { body: "um" }),
      201,
    );
    await okJson(
      await postProjectComment(asGabriel, open.id, { body: "dois" }),
      201,
    );
    await toolData<Created>(gabrielKey.token, "project_comment", {
      projectId: open.id,
      body: "resposta",
      replyToCommentId: first.id,
    });

    const all = await toolData<Page>(gabrielKey.token, "project_comments", {
      projectId: `#${open.id}`,
    });
    expect(all).toEqual(
      await okJson<Page>(await projectComments(gabrielKey.bearer, open.id)),
    );
    expect(all.total).toBe(2);
    expect(
      all.data.map((c) => [c.body, c.parentId, c.repliesCount, c.deleted]),
    ).toEqual([
      ["um", null, 1, false],
      ["dois", null, 0, false],
    ]);
    expect(all.data[0]?.replies.map((r) => [r.body, r.parentId])).toEqual([
      ["resposta", first.id],
    ]);

    const second = await toolData<Page>(gabrielKey.token, "project_comments", {
      projectId: open.id,
      limit: 1,
      offset: 1,
    });
    expect(second.data.map((c) => c.body)).toEqual(["dois"]);
    expect(second.total).toBe(2);

    expect(
      (
        await toolError(anaKey.token, "project_comments", {
          projectId: secret.id,
        })
      ).code,
    ).toBe("not_found");
    expect(
      (
        await toolError(gabrielKey.token, "project_comments", {
          projectId: "999999",
        })
      ).code,
    ).toBe("not_found");
  });

  test("project_comment writes a root or a reply in the project's thread, the thread hears of a reply, and a comment elsewhere is not_found", async () => {
    const { asGabriel, asLucas, gabriel } = await people();
    const gabrielKey = await keyOf(asGabriel.Cookie as string);
    const project = await createProject(asGabriel, { title: "Time" });
    const other = await createProject(asGabriel, { title: "Outro" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const root = await toolData<Created>(gabrielKey.token, "project_comment", {
      projectId: project.id,
      body: "@lucas o que acha?",
    });
    expect(root.created).toMatchObject({
      entityType: "PROJECT",
      entityId: project.id,
      parentId: null,
      authorVia: "MCP",
    });
    expect(root.mentionedHandles).toEqual(["lucas"]);

    // NOTE: a person's root, answered by an agent through MCP: the root's author hears of the reply
    // as one in their thread, after leaving the project's followers.
    const human = await okJson<Reply>(
      await postProjectComment(asGabriel, project.id, { body: "raiz" }),
      201,
    );
    await dispatchPending(new Date());
    expect(
      (await unsubscribeFromProject(asGabriel, project.id)).status,
    ).toBeLessThan(300);
    await prisma.notification.deleteMany();
    const lucasKey = await keyOf(asLucas.Cookie as string);
    const answer = await toolData<Created>(lucasKey.token, "project_comment", {
      projectId: project.id,
      body: "concordo",
      replyToCommentId: `#${human.id}`,
    });
    expect(answer.created.parentId).toBe(human.id);
    // NOTE: a reply to a reply joins the same root.
    const nested = await toolData<Created>(
      gabrielKey.token,
      "project_comment",
      {
        projectId: project.id,
        body: "fechado",
        replyToCommentId: answer.created.id,
      },
    );
    expect(nested.created.parentId).toBe(human.id);
    await dispatchPending(new Date());
    expect(
      await prisma.notification.findMany({
        where: { channel: "WEB", userId: gabriel.id },
        select: { kind: true, payload: true },
      }),
    ).toMatchObject([
      { kind: "comment", payload: { commentId: answer.created.id } },
    ]);

    const onTask = await okJson<Reply>(
      await postTaskComment(asGabriel, task.id, { body: "na tarefa" }),
      201,
    );
    const elsewhere = await okJson<Reply>(
      await postProjectComment(asGabriel, other.id, { body: "no outro" }),
      201,
    );
    for (const replyToCommentId of [onTask.id, elsewhere.id, "999999"])
      expect(
        (
          await toolError(gabrielKey.token, "project_comment", {
            projectId: project.id,
            body: "x",
            replyToCommentId,
          })
        ).code,
      ).toBe("not_found");
    // NOTE: and a task comment does not take a project's reply through task_comment either.
    expect(
      (
        await toolError(gabrielKey.token, "task_comment", {
          taskId: task.id,
          body: "x",
          replyToCommentId: root.created.id,
        })
      ).code,
    ).toBe("not_found");
  });

  test("project_comment needs the write scope, and a project the key cannot see is not_found", async () => {
    const { asGabriel, asAna } = await people();
    const reader = await keyOf(asGabriel.Cookie as string, ["read"]);
    const anaKey = await keyOf(asAna.Cookie as string);
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    expect(
      (
        await toolError(reader.token, "project_comment", {
          projectId: secret.id,
          body: "x",
        })
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await toolError(anaKey.token, "project_comment", {
          projectId: secret.id,
          body: "x",
        })
      ).code,
    ).toBe("not_found");
    expect(
      await prisma.comment.count({ where: { entityType: "PROJECT" } }),
    ).toBe(0);
  });
});
