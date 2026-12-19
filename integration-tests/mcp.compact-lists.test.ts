import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { postLink } from "./helpers/collaboration";
import { callTool, toolData } from "./helpers/mcp";
import {
  createAgentFor,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { pinClock, releaseClock, viewOk } from "./helpers/search";
import {
  createLabel,
  createProject,
  createTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#395. An agent in Claude Code got `result (236,072 characters) exceeds
// maximum allowed tokens` from views_mine: every row was the full task_get shape. The list tools
// answer a compact row now, and task_get reads one task in full.

// NOTE: about what Claude Code takes from one tool call (25k tokens) at three characters a token
// of JSON, with room to spare.
const FITS = 50_000;
// NOTE: the groups and Today read the API's clock, so it is pinned: a due date of 1 December stays
// `later` whatever day the suite runs on (Codex r1 on #396).
const NOW = "2026-10-13T12:00:00-03:00";
const PICTURE = `https://lh3.googleusercontent.com/a/${"x".repeat(1900)}=s96-c`;
const DESCRIPTION = `${"Contexto da tarefa, com bastante detalhe. ".repeat(70)}`;

const LIST_TOOLS: Array<[string, Record<string, unknown>]> = [
  ["tasks_search", {}],
  ["views_mine", {}],
  ["views_today", {}],
  ["views_upcoming", {}],
  ["views_reviews", { waitingOn: "others" }],
  ["person_tasks", { handle: "gabriel" }],
  ["person_tasks", { handle: "gabriel", view: "today" }],
  ["person_tasks", { handle: "gabriel", view: "upcoming" }],
  ["person_tasks", { handle: "gabriel", view: "completed" }],
];

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  await prisma.user.updateMany({
    where: { id: { in: [gabriel.id, ana.id] } },
    data: { googlePictureUrl: PICTURE },
  });
  const helper = await createAgentFor(gabriel.id, {
    handle: "gabriel-ajudante",
  });
  const cookie = await sessionCookieFor(gabriel);
  const { token } = await createKeyByCookie(cookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  return { gabriel, ana, helper, asGabriel: withCookie(cookie), token };
}

// NOTE: every task in the answer, wherever the view puts it.
function rowsIn(answer: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(answer)) return answer.flatMap(rowsIn);
  if (answer === null || typeof answer !== "object") return [];
  const record = answer as Record<string, unknown>;
  if (typeof record.title === "string" && "isOpen" in record) return [record];
  return Object.values(record).flatMap(rowsIn);
}

describeIntegration("MCP list tools answer compact rows (#395)", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  test("views_mine's default page of 50 heavy tasks fits in an agent's context, one compact row each", async () => {
    const { gabriel, ana, helper, asGabriel, token } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const label = await createLabel(asGabriel, { title: "cliente" });
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const task = await createTask(asGabriel, {
        title: `Tarefa ${i}`,
        projectId: project.id,
        description: DESCRIPTION,
        dueAt: "2026-12-01",
        assigneeIds: [String(gabriel.id), String(ana.id), String(helper.id)],
        labelIds: [label.id],
      });
      ids.push(task.id);
    }
    for (let i = 1; i < ids.length; i++) {
      const res = await postLink(asGabriel, ids[i] as string, {
        kind: "RELATED",
        toTaskId: ids[i - 1],
      });
      expect(res.status).toBe(201);
    }

    const result = await callTool(token, "views_mine", {});
    expect(result.isError).toBeFalsy();
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text.length).toBeLessThan(FITS);
    const mine = result.structuredContent as {
      data: Array<Record<string, unknown>>;
      total: number;
    };
    expect(mine.data).toHaveLength(50);
    expect(mine.total).toBe(50);

    const row = mine.data.find((r) => r.id === ids[10]) as Record<
      string,
      unknown
    >;
    const full = await toolData<Record<string, unknown>>(token, "task_get", {
      taskId: ids[10],
    });
    expect(full.description).toBe(DESCRIPTION);
    expect((full.links as unknown[]).length).toBe(2);
    expect(row).toEqual({
      id: ids[10],
      title: "Tarefa 10",
      project: { id: project.id, title: "Operação", kind: "STANDARD" },
      status: {
        id: (full.status as { id: string }).id,
        name: (full.status as { name: string }).name,
        category: (full.status as { category: string }).category,
      },
      priority: full.priority,
      startAt: null,
      dueAt: full.dueAt,
      allDay: true,
      timezone: full.timezone,
      isOpen: true,
      doneAt: null,
      assignees: [
        { id: String(ana.id), handle: "ana", kind: "HUMAN" },
        { id: String(gabriel.id), handle: "gabriel", kind: "HUMAN" },
        { id: String(helper.id), handle: "gabriel-ajudante", kind: "AGENT" },
      ],
      labels: ["cliente"],
      recurrence: null,
      review: null,
      hasDescription: true,
      commentsCount: 0,
      attachmentsCount: 0,
      linksCount: 2,
      updatedAt: full.updatedAt,
      due: "later",
      overdue: false,
      reason: "due",
    });
  });

  test("every list tool and every task write answer compact rows, and task_get and REST keep the full shape", async () => {
    const { gabriel, asGabriel, token } = await people();
    const mine = [String(gabriel.id)];
    const project = await createProject(asGabriel, { title: "Operação" });
    const today = await createTask(asGabriel, {
      title: "Hoje, com descrição",
      projectId: project.id,
      assigneeIds: mine,
      description: DESCRIPTION,
      dueAt: "hoje",
    });
    await createTask(asGabriel, {
      title: "Amanhã",
      projectId: project.id,
      assigneeIds: mine,
      description: DESCRIPTION,
      dueAt: "amanhã",
    });
    await createTask(asGabriel, {
      title: "Hoje, sem revisão",
      projectId: project.id,
      assigneeIds: mine,
      dueAt: "hoje",
    });
    await createTask(asGabriel, {
      title: "Sem data",
      projectId: project.id,
      assigneeIds: mine,
    });
    // NOTE: fazer-ai/projects#1239. A write answers the compact row too, its long description only
    // as hasDescription; task_get still reads the whole task.
    const { task: reviewed } = await toolData<{
      task: Record<string, unknown>;
    }>(token, "task_review_request", {
      taskId: today.id,
      approverHandle: "ana",
      onApprove: "return",
    });
    expect(reviewed.hasDescription).toBe(true);
    expect("description" in reviewed).toBe(false);
    expect(
      (
        await toolData<{ description: string }>(token, "task_get", {
          taskId: today.id,
        })
      ).description,
    ).toBe(DESCRIPTION);
    const done = await createTask(asGabriel, {
      title: "Feita",
      projectId: project.id,
      assigneeIds: mine,
      description: DESCRIPTION,
    });
    expect(
      (await callTool(token, "task_complete", { taskId: done.id })).isError,
    ).toBeFalsy();

    for (const [name, args] of LIST_TOOLS) {
      const answer = await toolData(token, name, args);
      const rows = rowsIn(answer);
      expect({ name, args, rows: rows.length > 0 }).toEqual({
        name,
        args,
        rows: true,
      });
      for (const row of rows) {
        for (const dropped of [
          "description",
          "descriptionText",
          "links",
          "mentionUserIds",
          "sortOrder",
          "createdBy",
          "externalId",
        ]) {
          expect({ name, dropped, has: dropped in row }).toEqual({
            name,
            dropped,
            has: false,
          });
        }
        expect(typeof row.hasDescription).toBe("boolean");
        for (const person of row.assignees as Array<Record<string, unknown>>)
          expect(Object.keys(person).sort()).toEqual(["handle", "id", "kind"]);
      }
    }

    const waiting = await toolData<{ data: Array<Record<string, unknown>> }>(
      token,
      "views_reviews",
      { waitingOn: "others" },
    );
    const review = (reviewed.review as { id: string; requestedAt: string }).id;
    expect(waiting.data[0]?.review).toEqual({
      id: review,
      approver: "ana",
      requestedBy: "gabriel-agente",
      requestedAt: (reviewed.review as { requestedAt: string }).requestedAt,
      note: null,
      onApprove: "return",
    });

    // NOTE: a task with no description says so, and the rule is one string: the shorthand when the
    // task has one, the RRULE when it was written raw (mutations on #396 survived without these).
    const shorthand = await toolData<{ task: { id: string } }>(
      token,
      "task_create",
      {
        title: "Semanal",
        projectId: project.id,
        assigneeHandles: ["gabriel"],
        dueAt: "amanhã",
        recurrence: "weekly:seg",
      },
    );
    const raw = await toolData<{ task: { id: string } }>(token, "task_create", {
      title: "Mensal",
      projectId: project.id,
      assigneeHandles: ["gabriel"],
      dueAt: "amanhã",
      recurrence: "FREQ=MONTHLY;BYMONTHDAY=15",
    });
    const rows = await toolData<{ data: Array<Record<string, unknown>> }>(
      token,
      "views_mine",
      { limit: 200 },
    );
    const rowOf = (title: string) =>
      rows.data.find((row) => row.title === title) as Record<string, unknown>;
    expect(rowOf("Sem data").hasDescription).toBe(false);
    expect(rowOf("Amanhã").hasDescription).toBe(true);
    expect(rowOf("Semanal").recurrence).toBe("weekly:seg");
    const rawFull = await toolData<{ recurrence: { rrule: string } }>(
      token,
      "task_get",
      { taskId: raw.task.id },
    );
    expect(rowOf("Mensal").recurrence).toBe(rawFull.recurrence.rrule);
    expect(rowOf("Mensal").recurrence).toContain("FREQ=MONTHLY");
    expect(shorthand.task.id).not.toBe(raw.task.id);

    const full = await toolData<Record<string, unknown>>(token, "task_get", {
      taskId: today.id,
    });
    expect(full.description).toBe(DESCRIPTION);
    expect(full.links).toEqual([]);
    const rest = await viewOk<{ data: Array<Record<string, unknown>> }>(
      asGabriel,
      "mine",
    );
    const restRow = rest.data.find((row) => row.id === today.id);
    expect(restRow?.description).toBe(DESCRIPTION);
    expect(restRow?.links).toEqual([]);
  });
});
