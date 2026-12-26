import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  activitiesOf,
  type Comment,
  commentList,
  deleteComment,
  patchComment,
  people,
  postTaskComment,
  reasonsByHandle,
} from "./helpers/collaboration";
import { toolData, toolError, withoutAvatars } from "./helpers/mcp";
import {
  createKeyByCookie,
  defaultAgentOf,
  withBearer,
} from "./helpers/principals";
import {
  adminKeyOf,
  agentWithKey,
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#265: reading, editing and deleting comments through MCP, with the same
// payloads and refusals as the REST routes, and the rule of who may change a comment: its author,
// the person who owns the agent that wrote it, the agent of the person who wrote it, or an admin,
// never a sibling agent of the same person.

interface Page {
  data: Comment[];
  total: number;
  limit: number;
  offset: number;
}

interface Updated {
  before: Comment;
  after: Comment;
  mentionedHandles: string[];
}

const tokenOf = (headers: Record<string, string>) =>
  (headers.Authorization ?? "").replace(/^Bearer /, "");

async function keyOf(cookie: string, scopes = ["read", "write"]) {
  const { token } = await createKeyByCookie(cookie, { name: "claude", scopes });
  return { token, bearer: withBearer(token) };
}

describeIntegration(
  "comments through MCP and between a person and their agents",
  () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("task_comments answers what GET /tasks/:id/comments answers, paginated, and not_found for a task the key cannot see", async () => {
      const { asGabriel, asAna } = await people();
      const gabrielKey = await keyOf(asGabriel.Cookie as string);
      const anaKey = await keyOf(asAna.Cookie as string);
      const open = await createProject(asGabriel, { title: "Aberto" });
      const secret = await createProject(asGabriel, {
        title: "Segredo",
        isPrivate: true,
      });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: open.id,
      });
      const hidden = await createTask(asGabriel, {
        title: "h",
        projectId: secret.id,
      });
      for (const body of ["um", "dois", "três"]) {
        await okJson(await postTaskComment(asGabriel, task.id, { body }), 201);
      }
      await okJson(
        await postTaskComment(asGabriel, hidden.id, { body: "x" }),
        201,
      );

      const all = await toolData<Page>(gabrielKey.token, "task_comments", {
        taskId: `#${task.id}`,
      });
      expect(all).toEqual(await commentList(gabrielKey.bearer, task.id));
      expect(all.data.map((c) => c.body)).toEqual(["um", "dois", "três"]);
      expect(all.data[0]?.editedBy).toBeNull();

      const second = await toolData<Page>(gabrielKey.token, "task_comments", {
        taskId: task.id,
        limit: 1,
        offset: 1,
      });
      expect(second).toEqual(
        await commentList(gabrielKey.bearer, task.id, "?limit=1&offset=1"),
      );
      expect(second.data.map((c) => c.body)).toEqual(["dois"]);
      // NOTE: the offset is capped like the REST route's, so a huge one is refused by the schema
      // instead of reaching the database.
      for (const offset of [MAX_PAGINATION_OFFSET + 1, 1e30]) {
        expect(
          (
            await toolError(gabrielKey.token, "task_comments", {
              taskId: task.id,
              offset,
            })
          ).code,
        ).toBe("invalid_arguments");
      }
      const last = await toolData<Page>(gabrielKey.token, "task_comments", {
        taskId: task.id,
        offset: MAX_PAGINATION_OFFSET,
      });
      expect(last.data).toEqual([]);
      expect(last.total).toBe(3);

      expect(
        (await toolError(anaKey.token, "task_comments", { taskId: hidden.id }))
          .code,
      ).toBe("not_found");
    });

    test("comment_update returns before, after and mentionedHandles, notifies only an added mention, a replay writes once and the same body is no edit", async () => {
      const { gabriel, lucas, ana, asGabriel } = await people();
      const { token } = await keyOf(asGabriel.Cookie as string);
      const agent = await defaultAgentOf(gabriel.id);
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const { created } = await toolData<{ created: Comment }>(
        token,
        "task_comment",
        { taskId: task.id, body: "oi @lucas" },
      );

      const args = {
        commentId: `#${created.id}`,
        body: "oi @lucas e @ana",
        idempotencyKey: "edit-1",
      };
      const edited = await toolData<Updated>(token, "comment_update", args);
      expect(edited.before).toEqual(created);
      expect(edited.after.body).toBe("oi @lucas e @ana");
      expect(edited.after.editedAt).not.toBeNull();
      expect(edited.after.editedBy).toEqual({
        id: agent.id.toString(),
        handle: agent.handle,
        name: agent.name,
        kind: "AGENT",
      });
      expect(edited.mentionedHandles).toEqual(["lucas", "ana"]);
      expect(edited.after.mentionUserIds).toEqual([
        lucas.id.toString(),
        ana.id.toString(),
      ]);

      expect(await toolData<Updated>(token, "comment_update", args)).toEqual(
        edited,
      );
      const updates = await activitiesOf("TASK", task.id, "comment.updated");
      expect(updates).toHaveLength(1);
      expect(updates[0]?.actorId).toBe(agent.id);
      expect(updates[0]?.actorVia).toBe("MCP");
      expect(updates[0]?.meta).toMatchObject({
        commentId: created.id,
        mentionedUserIds: [ana.id.toString()],
      });
      expect((await reasonsByHandle(asGabriel, task.id)).ana).toEqual([
        "MENTIONED",
      ]);

      const same = await toolData<Updated>(token, "comment_update", {
        commentId: created.id,
        body: "oi @lucas e @ana",
      });
      expect(same.before).toEqual(edited.after);
      expect(same.after).toEqual(edited.after);
      expect(
        await activitiesOf("TASK", task.id, "comment.updated"),
      ).toHaveLength(1);
    });

    test("comment_delete returns before and after null; a deleted comment is not_found on both tools and a 404 on REST", async () => {
      const { asGabriel } = await people();
      const { token, bearer } = await keyOf(asGabriel.Cookie as string);
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const keep = await okJson<Comment>(
        await postTaskComment(asGabriel, task.id, { body: "fica" }),
        201,
      );
      // NOTE: a post answers `withoutAccess` beside the comment (fazer-ai/projects#1126).
      const { withoutAccess: _, ...gone } = await okJson<
        Comment & { withoutAccess: unknown[] }
      >(await postTaskComment(asGabriel, task.id, { body: "sai" }), 201);

      const removed = await toolData<{
        before: Comment;
        after: null;
        notifications: unknown[];
      }>(token, "comment_delete", { commentId: gone.id });
      expect(removed).toEqual({
        before: withoutAvatars(gone),
        after: null,
        notifications: [],
      });
      const row = await prisma.comment.findUniqueOrThrow({
        where: { id: BigInt(gone.id) },
      });
      expect(row.deletedAt).not.toBeNull();
      expect(row.body).toBe("sai");
      expect(
        (await activitiesOf("TASK", task.id, "comment.deleted")).map(
          (a) => a.actorVia,
        ),
      ).toEqual(["MCP"]);
      expect(
        (await commentList(bearer, task.id)).data.map((c) => c.id),
      ).toEqual([keep.id]);

      for (const [name, args] of [
        ["comment_update", { commentId: gone.id, body: "x" }],
        ["comment_delete", { commentId: gone.id }],
        ["comment_update", { commentId: "999999999999", body: "x" }],
      ] as const) {
        const refused = await toolError(token, name, args);
        expect(`${name}: ${refused.code}`).toBe(`${name}: not_found`);
      }
      expect((await patchComment(bearer, gone.id, { body: "x" })).status).toBe(
        404,
      );
    });

    test("a person edits and deletes their own agent's comment, the agent edits its owner's, and editedBy names who did it while the author stays", async () => {
      const { gabriel, asGabriel } = await people();
      const { token, bearer } = await keyOf(asGabriel.Cookie as string);
      const agent = await defaultAgentOf(gabriel.id);
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const byAgent = await okJson<Comment>(
        await postTaskComment(bearer, task.id, { body: "do agente" }),
        201,
      );
      expect(byAgent.author.ownerId).toBe(gabriel.id.toString());
      const byPerson = await okJson<Comment>(
        await postTaskComment(asGabriel, task.id, { body: "da pessoa" }),
        201,
      );
      expect(byPerson.author.ownerId).toBeNull();

      // NOTE: the person, through the web session, on the agent's comment.
      // NOTE: PATCH answers the comment plus `notifications` (fazer-ai/projects#470) and
      // `withoutAccess` (fazer-ai/projects#1126), which the list does not carry.
      const { notifications, withoutAccess, ...fixed } = await okJson<
        Comment & { notifications: unknown[]; withoutAccess: unknown[] }
      >(
        await patchComment(asGabriel, byAgent.id, {
          body: "do agente, revisado",
        }),
      );
      expect(notifications).toEqual([]);
      expect(withoutAccess).toEqual([]);
      expect(fixed.authorId).toBe(agent.id.toString());
      expect(fixed.editedBy).toEqual({
        id: gabriel.id.toString(),
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
      });
      const row = await prisma.comment.findUniqueOrThrow({
        where: { id: BigInt(byAgent.id) },
      });
      expect(row.editedById).toBe(gabriel.id);

      // NOTE: the agent, through MCP, on its owner's comment.
      const viaAgent = await toolData<Updated>(token, "comment_update", {
        commentId: byPerson.id,
        body: "da pessoa, revisado pelo agente",
      });
      expect(viaAgent.after.authorId).toBe(gabriel.id.toString());
      expect(viaAgent.after.editedBy?.id).toBe(agent.id.toString());
      // NOTE: a page of the thread carries each root's replies (fazer-ai/projects#458).
      const root = { replies: [], repliesCount: 0, deleted: false };
      expect(
        withoutAvatars((await commentList(asGabriel, task.id)).data),
      ).toEqual(
        withoutAvatars([
          { ...fixed, ...root },
          { ...viaAgent.after, ...root },
        ]),
      );

      // NOTE: the author editing again takes the mark back.
      const own = await okJson<Comment>(
        await patchComment(asGabriel, byPerson.id, {
          body: "da pessoa de novo",
        }),
      );
      expect(own.editedBy?.id).toBe(gabriel.id.toString());

      expect((await deleteComment(asGabriel, byAgent.id)).status).toBe(200);
      expect(
        (await toolData(token, "comment_delete", { commentId: byPerson.id }))
          .after,
      ).toBeNull();
      expect((await commentList(asGabriel, task.id)).total).toBe(0);
    });

    test("a sibling agent of the same person, another person and their agent are refused on REST and MCP, and nothing changes", async () => {
      const { lucas, asGabriel, asLucas } = await people();
      const first = await keyOf(asGabriel.Cookie as string);
      const sibling = await agentWithKey(asGabriel, "gabriel-ops");
      const lucasKey = await keyOf(asLucas.Cookie as string);
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const byAgent = await okJson<Comment>(
        await postTaskComment(first.bearer, task.id, { body: "do agente" }),
        201,
      );
      const byPerson = await okJson<Comment>(
        await postTaskComment(asGabriel, task.id, { body: "da pessoa" }),
        201,
      );
      const byLucas = await okJson<Comment>(
        await postTaskComment(asLucas, task.id, { body: "do lucas" }),
        201,
      );
      expect(byLucas.author.id).toBe(lucas.id.toString());

      const siblingToken = tokenOf(sibling.headers);
      const restRefusal = await patchComment(sibling.headers, byAgent.id, {
        body: "x",
      });
      expect(restRefusal.status).toBe(403);
      // NOTE: the refusal names who may change a comment, the same words on REST and MCP.
      const { error } = (await restRefusal.json()) as { error: string };
      expect(error).toContain("the person who owns the agent that wrote it");
      expect((await deleteComment(sibling.headers, byAgent.id)).status).toBe(
        403,
      );
      for (const [name, args] of [
        ["comment_update", { commentId: byAgent.id, body: "x" }],
        ["comment_delete", { commentId: byAgent.id }],
      ] as const) {
        const refused = await toolError(siblingToken, name, args);
        expect(`${name}: ${refused.code}`).toBe(`${name}: forbidden`);
        expect(refused.message).toBe(error);
      }
      for (const id of [byAgent.id, byPerson.id]) {
        expect((await patchComment(asLucas, id, { body: "x" })).status).toBe(
          403,
        );
        const refused = await toolError(lucasKey.token, "comment_update", {
          commentId: id,
          body: "x",
        });
        expect(refused.code).toBe("forbidden");
        expect(
          (await toolError(lucasKey.token, "comment_delete", { commentId: id }))
            .code,
        ).toBe("forbidden");
      }
      // NOTE: gabriel's agent does not reach lucas's comment either.
      expect(
        (
          await toolError(first.token, "comment_update", {
            commentId: byLucas.id,
            body: "x",
          })
        ).code,
      ).toBe("forbidden");

      const rows = await prisma.comment.findMany({
        where: {
          id: { in: [byAgent.id, byPerson.id, byLucas.id].map(BigInt) },
        },
        orderBy: { id: "asc" },
      });
      expect(rows.map((r) => [r.body, r.editedAt, r.deletedAt])).toEqual([
        ["do agente", null, null],
        ["da pessoa", null, null],
        ["do lucas", null, null],
      ]);
    });

    test("an admin-scope key moderates through MCP, the same admin's key without the scope cannot, and a read-only key cannot write", async () => {
      const { admin, asGabriel, asAdmin } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const comment = await okJson<Comment>(
        await postTaskComment(asGabriel, task.id, { body: "original" }),
        201,
      );
      const narrow = await keyOf(asAdmin.Cookie as string);
      const readOnly = await keyOf(asGabriel.Cookie as string, ["read"]);

      expect(
        (
          await toolError(narrow.token, "comment_update", {
            commentId: comment.id,
            body: "x",
          })
        ).code,
      ).toBe("forbidden");
      expect(
        (
          await toolError(readOnly.token, "comment_update", {
            commentId: comment.id,
            body: "x",
          })
        ).code,
      ).toBe("forbidden");
      expect(
        (
          await toolError(readOnly.token, "comment_delete", {
            commentId: comment.id,
          })
        ).code,
      ).toBe("forbidden");

      const adminToken = tokenOf(await adminKeyOf(asAdmin));
      const adminAgent = await defaultAgentOf(admin.id);
      const moderated = await toolData<Updated>(adminToken, "comment_update", {
        commentId: comment.id,
        body: "[removido]",
      });
      expect(moderated.after.authorId).toBe(comment.authorId);
      expect(moderated.after.editedBy?.id).toBe(adminAgent.id.toString());
      expect(
        (
          await toolData(adminToken, "comment_delete", {
            commentId: comment.id,
          })
        ).before,
      ).toEqual(moderated.after);
    });
  },
);
