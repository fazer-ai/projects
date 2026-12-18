import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { toolData } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  patchTask,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1238 (docs/collaboration.md, "What changed on a linked task"). The scenario
// of phase 0 of #1770: a subtask that reads as complete, and a newer comment on its parent that
// changes what it asks. A model that never opens the parent delivers the old version; the read of the
// subtask now carries the parent's news, and a session that read the subtask is told when the parent
// changes later.

const SESSION = "5d2dafb1-a66e-4194-9662-bd4121918f59";

interface LinkNews {
  comments: Array<{ by: string; body: string; truncated: boolean }>;
  commentsCount: number;
  changed: Array<{ what: string; by: string; at: string }>;
}

interface LinkView {
  task: { id: string; news?: LinkNews };
}

async function team() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const bruno = await createHuman({
    email: "bruno@example.com",
    handle: "bruno",
    name: "Bruno",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  const brunoCookie = await sessionCookieFor(bruno);
  const asGabriel = withCookie(gabrielCookie);
  const asBruno = withCookie(brunoCookie);
  const token = (
    await createKeyByCookie(gabrielCookie, {
      name: "claude",
      scopes: ["read", "write"],
    })
  ).token;
  const brunoToken = (
    await createKeyByCookie(brunoCookie, {
      name: "claude",
      scopes: ["read", "write"],
    })
  ).token;
  const project = await createProject(asGabriel, { title: "Site" });
  const parent = await createTask(asGabriel, {
    title: "Black Friday no site",
    projectId: project.id,
  });
  const child = await createTask(asGabriel, {
    title: "Banner da home",
    projectId: project.id,
    description: 'Texto: "Até 30% off". Botão para /ofertas.',
  });
  await toolData(token, "task_link", {
    taskId: child.id,
    kind: "SUBTASK_OF",
    toTaskId: parent.id,
  });
  return { asGabriel, asBruno, token, brunoToken, project, parent, child };
}

const comment = (headers: Record<string, string>, id: string, body: string) =>
  json(`/api/v1/tasks/${id}/comments`, "POST", { body }, headers);

function newsOn(task: { links: LinkView[] }, id: string): LinkNews | undefined {
  return task.links.find((link) => link.task.id === id)?.task.news;
}

const touch = (taskId: string) => ({
  client: "claude-code",
  session: SESSION,
  cwd: "/home/gabriel/site",
  tool: "mcp__projects__task_get",
  input: JSON.stringify({ taskId }),
  response: JSON.stringify([{ type: "text", text: "{}" }]),
});

const news = (event: string, extra: Record<string, unknown> = {}) => ({
  client: "claude-code",
  session: SESSION,
  event,
  ...extra,
});

function contextOf(answer: Record<string, unknown>): string | undefined {
  const out = answer.hookSpecificOutput as
    | { hookEventName: string; additionalContext: string }
    | undefined;
  return out?.additionalContext;
}

describeIntegration("news of linked tasks (fazer-ai/projects#1238)", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("reading a subtask shows the newer comment on its parent inline, over REST and MCP", async () => {
    const { asGabriel, asBruno, token, parent, child } = await team();
    const res = await comment(
      asBruno,
      parent.id,
      "Mudou: desconto máximo agora é 40%, botão para /black-friday.",
    );
    expect(res.status).toBe(201);
    const rest = (await readTask(asGabriel, child.id)) as unknown as {
      links: LinkView[];
    };
    expect(newsOn(rest, parent.id)).toMatchObject({
      commentsCount: 1,
      comments: [
        {
          by: "@bruno",
          body: "Mudou: desconto máximo agora é 40%, botão para /black-friday.",
          truncated: false,
        },
      ],
    });
    const viaMcp = (await toolData(token, "task_get", {
      taskId: child.id,
    })) as unknown as { links: LinkView[] };
    expect(newsOn(viaMcp, parent.id)?.comments[0]?.body).toContain("40%");
  });

  test("what came before the subtask's last change, and the reader's own comment, are no news", async () => {
    const { asGabriel, asBruno, parent, child } = await team();
    await comment(asBruno, parent.id, "Antes da subtarefa mudar.");
    await comment(asGabriel, parent.id, "Comentário do próprio leitor.");
    const read = (await readTask(asGabriel, child.id)) as unknown as {
      links: LinkView[];
    };
    expect(newsOn(read, parent.id)?.comments.map((c) => c.body)).toEqual([
      "Antes da subtarefa mudar.",
    ]);
    // NOTE: the subtask changes after both: nothing on the parent is newer than it now.
    expect((await patchTask(asGabriel, child.id, { priority: 2 })).status).toBe(
      200,
    );
    const after = (await readTask(asGabriel, child.id)) as unknown as {
      links: LinkView[];
    };
    expect(newsOn(after, parent.id)).toBeUndefined();
  });

  test("a long comment comes cut, and a field change is named, on a blocker too", async () => {
    const { asGabriel, asBruno, brunoToken, project, child } = await team();
    const blocker = await createTask(asGabriel, {
      title: "Revisão jurídica",
      projectId: project.id,
    });
    await toolData(brunoToken, "task_link", {
      taskId: blocker.id,
      kind: "BLOCKS",
      toTaskId: child.id,
    });
    await patchTask(asGabriel, child.id, { priority: 1 });
    await comment(asBruno, blocker.id, "x".repeat(450));
    await toolData(brunoToken, "task_update", {
      taskId: blocker.id,
      title: "Revisão jurídica dos termos",
    });
    const read = (await readTask(asGabriel, child.id)) as unknown as {
      links: LinkView[];
    };
    const found = newsOn(read, blocker.id);
    expect(found?.comments[0]?.body).toHaveLength(400);
    expect(found?.comments[0]?.truncated).toBe(true);
    expect(found?.changed.map((change) => change.what)).toContain("title");
    const title = found?.changed.find((change) => change.what === "title");
    expect(title?.by).toContain("(agent of @bruno)");
    expect(Number.isNaN(Date.parse(title?.at ?? ""))).toBe(false);
  });

  test("a session that read the subtask is told once of a later comment on its parent, by whoever wrote it", async () => {
    const { token, brunoToken, parent, child } = await team();
    await toolData(token, "agent_session_touch", touch(child.id));
    expect(
      await toolData(token, "agent_session_news", news("UserPromptSubmit")),
    ).toEqual({});
    await toolData(brunoToken, "task_comment", {
      taskId: parent.id,
      body: "Mudou: botão para /black-friday.",
    });
    const told = await toolData(
      token,
      "agent_session_news",
      news("UserPromptSubmit"),
    );
    expect(
      (told.hookSpecificOutput as { hookEventName: string }).hookEventName,
    ).toBe("UserPromptSubmit");
    const text = contextOf(told) ?? "";
    expect(text).toContain(`#${parent.id}`);
    expect(text).toContain("Mudou: botão para /black-friday.");
    expect(text).toMatch(/@\S+ \(agent of @bruno\)/);
    expect(
      await toolData(token, "agent_session_news", news("UserPromptSubmit")),
    ).toEqual({});
  });

  test("a change on a grandparent reaches a session that read only the grandchild", async () => {
    const { asGabriel, token, brunoToken, project, parent, child } =
      await team();
    const epic = await createTask(asGabriel, {
      title: "Campanhas do trimestre",
      projectId: project.id,
    });
    await toolData(token, "task_link", {
      taskId: parent.id,
      kind: "SUBTASK_OF",
      toTaskId: epic.id,
    });
    await toolData(token, "agent_session_touch", touch(child.id));
    await toolData(brunoToken, "task_comment", {
      taskId: epic.id,
      body: "Todas as campanhas pausadas até segunda.",
    });
    const text =
      contextOf(
        await toolData(token, "agent_session_news", news("UserPromptSubmit")),
      ) ?? "";
    expect(text).toContain(`#${epic.id}`);
    expect(text).toContain("Todas as campanhas pausadas até segunda.");
  });

  test("a task the session never touched, nor any neighbor of one, is never news; nor its own writes", async () => {
    const { asGabriel, token, brunoToken, project, parent, child } =
      await team();
    const elsewhere = await createTask(asGabriel, {
      title: "Outra coisa",
      projectId: project.id,
    });
    await toolData(token, "agent_session_touch", touch(child.id));
    await toolData(brunoToken, "task_comment", {
      taskId: elsewhere.id,
      body: "Nada a ver com o banner.",
    });
    await toolData(token, "task_comment", {
      taskId: parent.id,
      body: "Escrito pelo próprio agente.",
    });
    expect(
      await toolData(token, "agent_session_news", news("UserPromptSubmit")),
    ).toEqual({});
  });

  test("a write-only key's write response carries no linked task's comments, even a no-op write", async () => {
    const { asGabriel, asBruno, parent, child } = await team();
    await comment(asBruno, parent.id, "Mudou: agora é 40%.");
    const writeOnly = (
      await createKeyByCookie(asGabriel.Cookie as string, {
        name: "so-escrita",
        scopes: ["write"],
      })
    ).token;
    const res = await json(
      `/api/v1/tasks/${child.id}`,
      "PATCH",
      { title: child.title },
      withBearer(writeOnly),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { links: LinkView[] };
    expect(body.links.length).toBe(1);
    expect(newsOn(body, parent.id)).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("40%");
  });

  test("a parent reached only through a private task in between is never told", async () => {
    const { asGabriel, asBruno, token, brunoToken, project, parent } =
      await team();
    const hidden = await createProject(asBruno, {
      title: "Privado do Bruno",
      isPrivate: true,
    });
    const middle = await createTask(asBruno, {
      title: "Meio privado",
      projectId: hidden.id,
    });
    const leaf = await createTask(asGabriel, {
      title: "Folha",
      projectId: project.id,
    });
    await toolData(brunoToken, "task_link", {
      taskId: leaf.id,
      kind: "SUBTASK_OF",
      toTaskId: middle.id,
    });
    await toolData(brunoToken, "task_link", {
      taskId: middle.id,
      kind: "SUBTASK_OF",
      toTaskId: parent.id,
    });
    await toolData(token, "agent_session_touch", touch(leaf.id));
    await comment(
      asBruno,
      parent.id,
      "Só quem vê o meio pode ligar isto à folha.",
    );
    expect(
      await toolData(token, "agent_session_news", news("UserPromptSubmit")),
    ).toEqual({});
  });

  test("the session's notice names who moved a field and when, not only who commented", async () => {
    const { token, brunoToken, parent, child } = await team();
    await toolData(token, "agent_session_touch", touch(child.id));
    await toolData(brunoToken, "task_update", {
      taskId: parent.id,
      title: "Black Friday adiada",
    });
    const text =
      contextOf(
        await toolData(token, "agent_session_news", news("UserPromptSubmit")),
      ) ?? "";
    expect(text).toMatch(
      /changed: title by @[a-z0-9-]+ \(agent of @bruno\) at \d{4}-\d{2}-\d{2}T/,
    );
  });

  test("two hooks of the same session at once tell a change once", async () => {
    const { asBruno, token, parent, child } = await team();
    await toolData(token, "agent_session_touch", touch(child.id));
    await comment(asBruno, parent.id, "Contado uma vez só.");
    const answers = await Promise.all(
      [0, 1, 2].map(() =>
        toolData(token, "agent_session_news", news("UserPromptSubmit")),
      ),
    );
    const told = answers.filter((answer) =>
      (contextOf(answer) ?? "").includes("Contado uma vez só."),
    );
    expect(told.length).toBe(1);
  });

  test("a linked task in a project the agent's person cannot see is never told, nor shown", async () => {
    const { asBruno, token, brunoToken, child } = await team();
    const hidden = await createProject(asBruno, {
      title: "Privado do Bruno",
      isPrivate: true,
    });
    const secret = await createTask(asBruno, {
      title: "Segredo",
      projectId: hidden.id,
    });
    await toolData(brunoToken, "task_link", {
      taskId: secret.id,
      kind: "RELATED",
      toTaskId: child.id,
    });
    await toolData(token, "agent_session_touch", touch(child.id));
    await toolData(brunoToken, "task_comment", {
      taskId: secret.id,
      body: "Conteúdo privado.",
    });
    expect(
      await toolData(token, "agent_session_news", news("UserPromptSubmit")),
    ).toEqual({});
  });

  test("on PostToolUse, the task the call just read is left out and the rest is told", async () => {
    const { asGabriel, token, brunoToken, project, parent, child } =
      await team();
    const sibling = await createTask(asGabriel, {
      title: "Faixa do topo",
      projectId: project.id,
    });
    await toolData(token, "task_link", {
      taskId: sibling.id,
      kind: "RELATED",
      toTaskId: child.id,
    });
    await toolData(token, "agent_session_touch", touch(child.id));
    await toolData(brunoToken, "task_comment", {
      taskId: parent.id,
      body: "Novo na mãe.",
    });
    await toolData(brunoToken, "task_comment", {
      taskId: sibling.id,
      body: "Novo na vizinha.",
    });
    const told = await toolData(
      token,
      "agent_session_news",
      news("PostToolUse", {
        tool: "mcp__projects__task_get",
        input: JSON.stringify({ taskId: parent.id }),
        response: JSON.stringify([{ type: "text", text: "{}" }]),
      }),
    );
    const text = contextOf(told) ?? "";
    expect(text).toContain("Novo na vizinha.");
    expect(text).not.toContain("Novo na mãe.");
  });

  test("a hook with no event gets {}, so a plugin from before it never fails", async () => {
    const { token, brunoToken, parent, child } = await team();
    await toolData(token, "agent_session_touch", touch(child.id));
    await toolData(brunoToken, "task_comment", {
      taskId: parent.id,
      body: "Novo.",
    });
    expect(
      await toolData(token, "agent_session_news", {
        client: "claude-code",
        session: SESSION,
      }),
    ).toEqual({});
  });
});
