import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { type Comment, people, postTaskComment } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  createAgentFor,
  createKeyByCookie,
  json,
  withBearer,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#454. A box of a task list is ticked by naming it as the caller saw it; the
// server reads the markdown again under the lock, flips that one character, and answers 409 when the
// item is no longer there as seen. The description: anyone who may edit the task. A comment: whoever
// may edit it.

const DESCRIPTION = [
  "Antes do lançamento:",
  "",
  "- [ ] revisar contrato",
  "- [x] enviar proposta",
  "  - [ ] anexar planilha",
  "",
  "```",
  "- [ ] isto é código",
  "```",
  "",
  "> - [X] citado",
].join("\n");

const tickTask = (
  headers: Record<string, string>,
  id: string,
  body: unknown,
  extra: Record<string, string> = {},
) =>
  json(`/api/v1/tasks/${id}/description/checkbox`, "POST", body, {
    ...headers,
    ...extra,
  });

const tickComment = (
  headers: Record<string, string>,
  id: string,
  body: unknown,
) => json(`/api/v1/comments/${id}/checkbox`, "POST", body, headers);

async function scene(description = DESCRIPTION) {
  const who = await people();
  const project = await createProject(who.asGabriel, { title: "Time" });
  const task = await createTask(who.asGabriel, {
    title: "Lançamento",
    projectId: project.id,
    description,
  });
  return { ...who, project, task };
}

async function descriptionOf(id: string): Promise<string | null> {
  return (
    await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(id) },
      select: { description: true },
    })
  ).description;
}

describeIntegration("ticking a task list box", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a box flips only its own character and records task.updated with the description before and after", async () => {
    const { asLucas, task } = await scene();
    const updated = await okJson<Task>(
      await tickTask(asLucas, task.id, {
        index: 0,
        checked: false,
        text: "revisar contrato",
      }),
    );
    const expected = DESCRIPTION.replace(
      "- [ ] revisar contrato",
      "- [x] revisar contrato",
    );
    expect(updated.description).toBe(expected);
    expect(await descriptionOf(task.id)).toBe(expected);

    const [activity] = await taskActivities(task.id, "task.updated");
    expect(activity?.before).toEqual({ description: DESCRIPTION });
    expect(activity?.after).toEqual({ description: expected });

    const back = await okJson<Task>(
      await tickTask(asLucas, task.id, {
        index: 0,
        checked: true,
        text: "revisar contrato",
      }),
    );
    expect(back.description).toBe(DESCRIPTION);
  });

  test("the index follows the parser: code is not an item, a nested item and a quoted [X] are", async () => {
    const { asGabriel, task } = await scene();
    const nested = await okJson<Task>(
      await tickTask(asGabriel, task.id, {
        index: 2,
        checked: false,
        text: "anexar planilha",
      }),
    );
    expect(nested.description).toContain("  - [x] anexar planilha");
    expect(nested.description).toContain("- [ ] isto é código");
    const quoted = await okJson<Task>(
      await tickTask(asGabriel, task.id, {
        index: 3,
        checked: true,
        text: "citado",
      }),
    );
    expect(quoted.description).toContain("> - [ ] citado");
    expect(quoted.description).toContain("- [ ] isto é código");
  });

  test("a stale state, a stale text or an item that is gone is a 409 with current, and writes nothing", async () => {
    const { asGabriel, asLucas, task } = await scene();
    await okJson<Task>(
      await tickTask(asLucas, task.id, {
        index: 0,
        checked: false,
        text: "revisar contrato",
      }),
    );
    const before = (await taskActivities(task.id)).length;
    const after = await descriptionOf(task.id);
    for (const body of [
      { index: 0, checked: false, text: "revisar contrato" },
      { index: 1, checked: true, text: "enviar a proposta" },
      { index: 9, checked: false, text: "nada" },
    ]) {
      const res = await tickTask(asGabriel, task.id, body);
      expect(res.status).toBe(409);
      const answer = (await res.json()) as { error: string; current: Task };
      expect(answer.error).toBeString();
      expect(answer.current.id).toBe(task.id);
      expect(answer.current.description).toBe(after);
    }
    expect(await descriptionOf(task.id)).toBe(after);
    expect((await taskActivities(task.id)).length).toBe(before);
  });

  test("an edit in between is never overwritten: the box names the old text and is refused", async () => {
    const { asGabriel, asLucas, task } = await scene();
    const edited = DESCRIPTION.replace("revisar contrato", "revisar minuta");
    await okJson<Task>(
      await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { description: edited },
        asLucas,
      ),
    );
    const res = await tickTask(asGabriel, task.id, {
      index: 0,
      checked: false,
      text: "revisar contrato",
    });
    expect(res.status).toBe(409);
    expect(await descriptionOf(task.id)).toBe(edited);
  });

  test("two people ticking different boxes at the same time both land", async () => {
    const { asGabriel, asLucas, task } = await scene();
    for (let round = 0; round < 5; round += 1) {
      const [first, second] = await Promise.all([
        tickTask(asGabriel, task.id, {
          index: 0,
          checked: round % 2 === 1,
          text: "revisar contrato",
        }),
        tickTask(asLucas, task.id, {
          index: 1,
          checked: round % 2 === 0,
          text: "enviar proposta",
        }),
      ]);
      expect([first.status, second.status]).toEqual([200, 200]);
      const now = await descriptionOf(task.id);
      expect(now).toContain(
        round % 2 === 0 ? "- [x] revisar contrato" : "- [ ] revisar contrato",
      );
      expect(now).toContain(
        round % 2 === 0 ? "- [ ] enviar proposta" : "- [x] enviar proposta",
      );
    }
  });

  test("the same Idempotency-Key replays the answer and flips nothing again", async () => {
    const { asGabriel, task } = await scene();
    const body = { index: 0, checked: false, text: "revisar contrato" };
    const key = { "Idempotency-Key": "tick-1" };
    const first = await tickTask(asGabriel, task.id, body, key);
    expect(first.status).toBe(200);
    const again = await tickTask(asGabriel, task.id, body, key);
    expect(again.status).toBe(200);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(((await again.json()) as Task).description).toContain(
      "- [x] revisar contrato",
    );
    expect(await descriptionOf(task.id)).toContain("- [x] revisar contrato");
    expect((await taskActivities(task.id, "task.updated")).length).toBe(1);
  });

  test("ticking a box in a description that mentions someone does not notify them again", async () => {
    const { asGabriel, lucas, task } = await scene(
      "@lucas confere?\n\n- [ ] item",
    );
    await dispatchPending(new Date());
    const count = () =>
      prisma.notification.count({ where: { userId: lucas.id } });
    const before = await count();
    expect(before).toBeGreaterThan(0);
    await okJson<Task>(
      await tickTask(asGabriel, task.id, {
        index: 0,
        checked: false,
        text: "item",
      }),
    );
    await dispatchPending(new Date());
    expect(await count()).toBe(before);
  });

  test("a read key gets a 403, and a task the caller cannot see is a 404", async () => {
    const { asGabriel, asLucas, task } = await scene();
    const { token } = await createKeyByCookie(asLucas.Cookie as string, {
      name: "leitor",
      scopes: ["read"],
    });
    const body = { index: 0, checked: false, text: "revisar contrato" };
    expect((await tickTask(withBearer(token), task.id, body)).status).toBe(403);
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "h",
      projectId: secret.id,
      description: "- [ ] revisar contrato",
    });
    const unseen = await tickTask(asLucas, hidden.id, body);
    expect(unseen.status).toBe(404);
    expect(await unseen.json()).not.toHaveProperty("current");
    expect(await descriptionOf(hidden.id)).toBe("- [ ] revisar contrato");
  });

  test("a comment's boxes are its author's: they tick them (comment.updated), anyone else gets a 403", async () => {
    const { asGabriel, asLucas, task } = await scene("sem lista");
    const comment = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, {
        body: "- [ ] ligar\n- [ ] escrever",
      }),
      201,
    );
    const refused = await tickComment(asLucas, comment.id, {
      index: 0,
      checked: false,
      text: "ligar",
    });
    expect(refused.status).toBe(403);
    const ticked = await okJson<Comment>(
      await tickComment(asGabriel, comment.id, {
        index: 1,
        checked: false,
        text: "escrever",
      }),
    );
    expect(ticked.body).toBe("- [ ] ligar\n- [x] escrever");
    expect(ticked.editedAt).not.toBeNull();
    const [activity] = await taskActivities(task.id, "comment.updated");
    expect(activity?.before).toEqual({ body: "- [ ] ligar\n- [ ] escrever" });
    expect(activity?.after).toEqual({ body: "- [ ] ligar\n- [x] escrever" });
    const stale = await tickComment(asGabriel, comment.id, {
      index: 1,
      checked: false,
      text: "escrever",
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { current: Comment }).current.body).toBe(
      "- [ ] ligar\n- [x] escrever",
    );
  });

  // NOTE: Codex r16 on #459. A comment's revision only moves forward, whatever the writer's clock
  // says, so the client can weigh a tick's answer against a reread by it.
  test("a comment's updatedAt advances on every write, even one stamped with the same or an earlier instant", async () => {
    const { asGabriel, task } = await scene("sem lista");
    const posted = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "- [ ] a" }),
      201,
    );
    const id = BigInt(posted.id);
    const seen = new Date(posted.updatedAt);
    await prisma.$executeRaw`UPDATE comments SET body = 'mesmo ms', updated_at = ${seen} WHERE id = ${id}`;
    const same = await prisma.comment.findUniqueOrThrow({
      where: { id },
      select: { updatedAt: true },
    });
    expect(same.updatedAt.getTime()).toBe(seen.getTime() + 1);
    await prisma.$executeRaw`UPDATE comments SET body = 'relógio atrás', updated_at = ${new Date(seen.getTime() - 60_000)} WHERE id = ${id}`;
    const back = await prisma.comment.findUniqueOrThrow({
      where: { id },
      select: { updatedAt: true },
    });
    expect(back.updatedAt.getTime()).toBe(same.updatedAt.getTime() + 1);
  });

  test("a person ticks the boxes of their own agent's comment", async () => {
    const { gabriel, asGabriel, task } = await scene("sem lista");
    const agent = await createAgentFor(gabriel.id, { handle: "robo" });
    const { token } = await createKeyByCookie(
      asGabriel.Cookie as string,
      { name: "robo", scopes: ["read", "write"] },
      agent.id,
    );
    const comment = await okJson<Comment>(
      await postTaskComment(withBearer(token), task.id, {
        body: "- [ ] rodar",
      }),
      201,
    );
    const ticked = await okJson<Comment>(
      await tickComment(asGabriel, comment.id, {
        index: 0,
        checked: false,
        text: "rodar",
      }),
    );
    expect(ticked.body).toBe("- [x] rodar");
  });

  test("MCP: task_checklist_toggle and comment_checklist_toggle tick a box, and a stale one is conflict", async () => {
    const { asGabriel, task } = await scene();
    const { token } = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const result = await toolData<{
      task: { id: string };
      changed: { description: unknown };
    }>(token, "task_checklist_toggle", {
      taskId: task.id,
      index: 0,
      checked: false,
      text: "revisar contrato",
    });
    expect(result.task.id).toBe(task.id);
    expect(result.changed.description).toEqual({
      before: { length: DESCRIPTION.length },
      after: { length: DESCRIPTION.length },
    });
    const read = await toolData<Task>(token, "task_get", { taskId: task.id });
    expect(read.description).toContain("- [x] revisar contrato");
    const stale = await toolError(token, "task_checklist_toggle", {
      taskId: task.id,
      index: 0,
      checked: false,
      text: "revisar contrato",
    });
    expect(stale.code).toBe("conflict");

    const comment = await okJson<Comment>(
      await postTaskComment(asGabriel, task.id, { body: "- [ ] ok" }),
      201,
    );
    const onComment = await toolData<{ before: Comment; after: Comment }>(
      token,
      "comment_checklist_toggle",
      { commentId: comment.id, index: 0, checked: false, text: "ok" },
    );
    expect(onComment.before.body).toBe("- [ ] ok");
    expect(onComment.after.body).toBe("- [x] ok");
  });
});
