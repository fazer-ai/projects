import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  type CompactTask,
  compactTasksIn,
} from "@/api/features/mcp/tools/compact-task";

type Row = CompactTask;

// NOTE: a REST task through the same compaction as a list row or a task write's `task`.
const rowOf = (task: Task) => compactTasksIn(task) as unknown as Row;

interface Written {
  task: Row;
  changed: Record<string, { before: unknown; after: unknown } | undefined>;
}

// NOTE: fazer-ai/projects#1239. A REST task as MCP's task_get reads it.
function forModel(task: Task) {
  const { descriptionText: _plain, ...rest } = withoutAvatars(task) as Task & {
    descriptionText?: unknown;
  };
  return rest;
}

import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { holdMidday, todayOf } from "./helpers/clock";
import type { Change, Comment, Link } from "./helpers/collaboration";
import { callTool, toolData, toolError, withoutAvatars } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  json,
  sessionCookieFor,
  setRole,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  createLabel,
  createProject,
  createTask,
  type Headers,
  okJson,
  type Recurrence,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
  TASKS,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: The domain tools of the MCP server against their REST twins, through the real app. Each tool
// is compared with the route that calls the same service, with the same key, so the two transports
// cannot drift apart in what they answer or in what a key may see.

const TZ = "America/Sao_Paulo";
const today = () => todayOf(TZ);
// NOTE: São Paulo has had no daylight saving since 2019, so its noon is always -03:00.
const noon = (date: Temporal.PlainDate) => `${date.toString()}T12:00:00-03:00`;

interface Project {
  id: string;
  title: string;
  parentId: string | null;
  isPrivate: boolean;
  archivedAt: string | null;
  mergedIntoId: string | null;
  path: Array<{ id: string; title: string }>;
}

interface BeforeAfter<T> {
  before: T;
  after: T;
}

async function rest<T = Record<string, unknown>>(
  headers: Headers,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const res =
    body === undefined
      ? await api(path, { method, headers })
      : await json(path, method, body, headers);
  return okJson<T>(res, res.status === 201 ? 201 : 200);
}

// NOTE: gabriel and ana are plain users (visibility is not bypassed by an admin role), lucas is
// someone to assign. Every MCP key is minted through the REST route, like a person would.
async function team() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    timezone: TZ,
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  const anaCookie = await sessionCookieFor(ana);
  const gabrielKey = await createKeyByCookie(gabrielCookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  const anaKey = await createKeyByCookie(anaCookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  return {
    gabriel,
    lucas,
    ana,
    asGabriel: withCookie(gabrielCookie),
    asAna: withCookie(anaCookie),
    token: gabrielKey.token,
    bearer: withBearer(gabrielKey.token),
    anaToken: anaKey.token,
    anaBearer: withBearer(anaKey.token),
    gabrielCookie,
  };
}

async function changes(headers: Headers): Promise<Change[]> {
  return (
    await rest<{ data: Change[] }>(headers, "/api/v1/changes?since=0&limit=500")
  ).data;
}

describeIntegration("the MCP domain tools against their REST twins", () => {
  holdMidday();
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a read-only key searches but cannot create: forbidden, and nothing is written", async () => {
    const { gabrielCookie, asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "Operação" });
    await createTask(asGabriel, { title: "existente", projectId: project.id });
    const ro = await createKeyByCookie(gabrielCookie, {
      name: "ro",
      scopes: ["read"],
    });

    const found = await toolData<{ data: Task[] }>(ro.token, "tasks_search", {
      filter: { field: "project", op: "eq", value: project.id },
    });
    expect(found.data.map((t) => t.title)).toEqual(["existente"]);

    const tasksBefore = await prisma.task.count();
    const activitiesBefore = await prisma.activity.count();
    for (const [name, args] of [
      ["task_create", { title: "nova" }],
      ["project_create", { title: "novo" }],
    ] as const) {
      const refused = await toolError(ro.token, name, args);
      expect(`${name}: ${refused.code}`).toBe(`${name}: forbidden`);
    }
    expect(await prisma.task.count()).toBe(tasksBefore);
    expect(await prisma.activity.count()).toBe(activitiesBefore);
  });

  test("task_create with due amanhã, an assignee by handle and an idempotencyKey, twice, creates one task at tomorrow 12:00 in the caller's zone, recorded via MCP", async () => {
    const { token, bearer, lucas } = await team();
    const args = {
      title: "Ligar para o cliente",
      due: "amanhã",
      assigneeHandles: ["lucas"],
      idempotencyKey: "k1",
    };

    const first = await toolData<{ task: Row }>(token, "task_create", args);
    const second = await callTool(token, "task_create", args);
    expect(second.structuredContent).toEqual(first);
    expect(second._meta).toEqual({ idempotentReplayed: true });

    const created = first.task;
    expect(
      await prisma.task.count({ where: { title: "Ligar para o cliente" } }),
    ).toBe(1);
    expect(created.assignees.map((a) => a.id)).toEqual([lucas.id.toString()]);
    expect(created.dueAt).toBe(noon(today().add({ days: 1 })));
    expect(created.allDay).toBe(true);
    const read = await readTask(bearer, created.id);
    expect(read.createdVia).toBe("MCP");
    // NOTE: without a project, a person's task lands in their personal project, as through REST.
    expect(created.project.title).toBe("Pessoal");
    expect(rowOf(read)).toEqual(created);

    await ageChanges();
    const createdRows = (await changes(bearer)).filter(
      (c) => c.action === "task.created" && c.entityId === created.id,
    );
    expect(createdRows.map((c) => c.via)).toEqual(["MCP"]);
  });

  // NOTE: moved here from mcp.test.ts, where it revoked a sibling key: a key may only revoke itself
  // now (fazer-ai/projects#80), which ends the session before any retry.
  test("idempotencyKey replays the first result, writes once, and refuses the same key for a different call", async () => {
    const { token } = await team();
    const first = await callTool(token, "task_create", {
      title: "uma vez",
      idempotencyKey: "k1",
    });
    const second = await callTool(token, "task_create", {
      title: "uma vez",
      idempotencyKey: "k1",
    });
    expect(first.isError).toBeUndefined();
    expect(second.structuredContent).toEqual(first.structuredContent);
    expect(second._meta).toMatchObject({ idempotentReplayed: true });
    expect(first._meta?.idempotentReplayed).toBeUndefined();

    const reused = await toolError(token, "task_create", {
      title: "outra",
      idempotencyKey: "k1",
    });
    expect(reused.code).toBe("unprocessable");
    expect(
      await prisma.task.count({
        where: { title: { in: ["uma vez", "outra"] } },
      }),
    ).toBe(1);
  });

  test("project_merge refuses without confirm and merges nothing; with confirm: true it merges, and REST shows mergedIntoId", async () => {
    const { token, bearer, asGabriel } = await team();
    const source = await createProject(asGabriel, { title: "Antigo" });
    const target = await createProject(asGabriel, { title: "Novo" });
    const moved = await createTask(asGabriel, {
      title: "vai junto",
      projectId: source.id,
    });

    const refused = await toolError(token, "project_merge", {
      projectId: source.id,
      intoId: target.id,
    });
    expect(refused.code).toBe("confirmation_required");
    const untouched = await rest<Project>(
      bearer,
      `/api/v1/projects/${source.id}`,
    );
    expect(untouched.mergedIntoId).toBeNull();
    expect((await readTask(bearer, moved.id)).projectId).toBe(source.id);

    const merged = await toolData<BeforeAfter<Project>>(
      token,
      "project_merge",
      { projectId: source.id, intoId: Number(target.id), confirm: true },
    );
    expect(merged.before.mergedIntoId).toBeNull();
    expect(merged.after.mergedIntoId).toBe(target.id);
    const afterRest = await rest<Project>(
      bearer,
      `/api/v1/projects/${source.id}`,
    );
    expect(afterRest.mergedIntoId).toBe(target.id);
    expect(merged.after).toEqual(afterRest);
    expect((await readTask(bearer, moved.id)).projectId).toBe(target.id);
    const activity = await prisma.activity.findFirstOrThrow({
      where: { action: "project.merged", entityId: BigInt(source.id) },
    });
    expect(activity.actorVia).toBe("MCP");
  });

  test("a recurring task: task_complete rolls it and returns rolled.nextDueAt; the preview of monthly-last has five dates; changes_since from 0 has a nextCursor", async () => {
    const { token, bearer, asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "Rotina" });
    const { task: created } = await toolData<{ task: Row }>(
      token,
      "task_create",
      {
        title: "Relatório",
        projectId: project.id,
        due: "hoje",
        recurrence: "daily",
      },
    );
    expect(created.recurrence).toBe("daily");
    expect(rowOf(await readTask(bearer, created.id))).toEqual(created);

    const completed = await toolData<{
      task: Row;
      changed: Record<string, { before: unknown; after: unknown }>;
      rolled: { previousDueAt: string; nextDueAt: string } | null;
    }>(token, "task_complete", { taskId: `#${created.id}`, note: "feito" });
    expect(completed.changed.dueAt?.before).toBe(noon(today()));
    expect(completed.rolled?.previousDueAt).toBe(noon(today()));
    expect(completed.rolled?.nextDueAt).toBe(noon(today().add({ days: 1 })));
    expect(completed.task.dueAt).toBe(completed.rolled?.nextDueAt ?? "");
    expect(completed.task.doneAt).toBeNull();
    expect(completed.changed.doneAt).toBeUndefined();

    const preview = await toolData<{ next: string[] }>(
      token,
      "task_recurrence_preview",
      { spec: "monthly-last" },
    );
    expect(preview.next).toHaveLength(5);
    expect(preview).toEqual(
      await rest(bearer, "/api/v1/recurrence/preview", "POST", {
        spec: "monthly-last",
      }),
    );

    await ageChanges();
    const feed = await toolData<{ nextCursor: string; data: Change[] }>(
      token,
      "changes_since",
      { since: 0 },
    );
    expect(feed.nextCursor).toMatch(/^[0-9]+$/);
    expect(feed.data.some((c) => c.action === "task.rolled")).toBe(true);
  });

  test("the recurrence tools answer what their routes answer, and set/remove return the rule before and after", async () => {
    const { token, bearer, asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "Rotina" });
    const task = await createTask(asGabriel, {
      title: "semanal",
      projectId: project.id,
      dueAt: today().toString(),
    });

    const set = await toolData<{
      before: Recurrence | null;
      after: Recurrence & { next: string[] };
    }>(token, "task_recurrence_set", { taskId: task.id, spec: "weekly" });
    expect(set.before).toBeNull();
    expect(set.after).toMatchObject({ shorthand: "weekly" });
    expect(set.after.next).toHaveLength(5);

    expect(
      await toolData(token, "task_recurrence_preview", {
        taskId: task.id,
        count: 3,
      }),
    ).toEqual(
      await rest(bearer, `${TASKS}/${task.id}/recurrence/preview?count=3`),
    );

    await toolData(token, "task_complete", { taskId: task.id });
    expect(
      await toolData(token, "task_completions", { taskId: task.id }),
    ).toEqual(await rest(bearer, `${TASKS}/${task.id}/completions`));

    const replaced = await toolData<{
      before: Recurrence;
      after: Recurrence;
    }>(token, "task_recurrence_set", { taskId: task.id, spec: "daily" });
    expect(replaced.before.shorthand).toBe("weekly");
    expect(replaced.after.shorthand).toBe("daily");

    const removed = await toolData<{ before: Recurrence; after: null }>(
      token,
      "task_recurrence_remove",
      { taskId: task.id },
    );
    expect(removed.before.shorthand).toBe("daily");
    expect(removed.after).toBeNull();
    expect((await readTask(bearer, task.id)).recurrence).toBeNull();

    const noRule = await toolError(token, "task_recurrence_preview", {
      taskId: task.id,
    });
    expect(noRule.code).toBe("not_found");
  });

  test("the project tools answer what the project routes answer", async () => {
    const { token, bearer, gabriel } = await team();

    const tree = await toolData(token, "projects_tree");
    expect(tree).toEqual(await rest(bearer, "/api/v1/projects/tree"));

    const parent = await toolData<{ created: Project }>(
      token,
      "project_create",
      { title: "Clientes", color: "#112233" },
    );
    expect(parent.created).toEqual(
      await rest(bearer, `/api/v1/projects/${parent.created.id}`),
    );
    const child = await toolData<{ created: Project }>(
      token,
      "project_create",
      {
        title: "Acme",
        parentId: Number(parent.created.id),
        isPrivate: true,
      },
    );
    expect(child.created.path.map((p) => p.title)).toEqual(["Clientes"]);
    expect(child.created.isPrivate).toBe(true);

    const renamed = await toolData<BeforeAfter<Project & { color: string }>>(
      token,
      "project_update",
      { projectId: child.created.id, title: "Acme Corp", color: null },
    );
    expect(renamed.before.title).toBe("Acme");
    expect(renamed.after.title).toBe("Acme Corp");
    expect(renamed.after).toEqual(
      await rest(bearer, `/api/v1/projects/${child.created.id}`),
    );

    const movedOut = await toolData<BeforeAfter<Project>>(
      token,
      "project_move",
      { projectId: child.created.id, parentId: null },
    );
    expect(movedOut.before.parentId).toBe(parent.created.id);
    expect(movedOut.after.parentId).toBeNull();
    expect(movedOut.after.path).toEqual([]);

    const archived = await toolData<BeforeAfter<Project>>(
      token,
      "project_archive",
      { projectId: child.created.id, confirm: true },
    );
    expect(archived.before.archivedAt).toBeNull();
    expect(typeof archived.after.archivedAt).toBe("string");
    const visible = await toolData<{ data: Array<{ id: string }> }>(
      token,
      "projects_tree",
    );
    expect(visible.data.map((p) => p.id)).not.toContain(child.created.id);
    const all = await toolData<{ data: Array<{ id: string }> }>(
      token,
      "projects_tree",
      { includeArchived: true },
    );
    expect(all.data.map((p) => p.id)).toContain(child.created.id);
    expect(all).toEqual(
      await rest(bearer, "/api/v1/projects/tree?includeArchived=true"),
    );

    const activity = await prisma.activity.findFirstOrThrow({
      where: { action: "project.created", entityId: BigInt(parent.created.id) },
    });
    expect(activity.actorVia).toBe("MCP");
    // NOTE: authored by the agent the key belongs to, not by the person who owns it.
    expect(activity.actorId).toBe((await defaultAgentOf(gabriel.id)).id);

    const inbox = (
      tree as { data: Array<{ id: string; kind: string }> }
    ).data.find((p) => p.kind === "PERSONAL")?.id;
    const locked = await toolError(token, "project_archive", {
      projectId: inbox,
      confirm: true,
    });
    expect(locked.code).toBe("unprocessable");
  });

  test("the task tools answer what the task routes answer: task_get whole for a model, every write { task, changed }", async () => {
    const { token, bearer, asGabriel, lucas, ana } = await team();
    const project = await createProject(asGabriel, { title: "Operação" });
    const other = await createProject(asGabriel, { title: "Outro" });
    await createLabel(asGabriel, { title: "Urgente" });
    const task = await createTask(asGabriel, {
      title: "revisar",
      projectId: project.id,
    });

    // NOTE: task_get is the task route plus the task's files (fazer-ai/projects#210), without the
    // avatars and the plain-text copy of the description (fazer-ai/projects#1239).
    const { attachments, ...got } = await toolData<
      Task & { attachments: unknown[] }
    >(token, "task_get", {
      taskId: `#${task.id}`,
    });
    expect(got as unknown).toEqual(forModel(await readTask(bearer, task.id)));
    expect(attachments).toEqual([]);

    const restBefore = await readTask(bearer, task.id);
    const updated = await toolData<Written>(token, "task_update", {
      taskId: Number(task.id),
      labels: ["urgente"],
      addAssigneeHandles: ["@Lucas", "ana"],
      priority: 4,
      dueAt: "2026-12-01",
    });
    const restAfter = await readTask(bearer, task.id);
    expect(updated.task).toEqual(rowOf(restAfter));
    expect(Object.keys(updated.changed).sort()).toEqual(
      ["allDay", "assignees", "dueAt", "labels", "priority"].sort(),
    );
    expect(updated.changed.priority).toEqual({
      before: restBefore.priority,
      after: 4,
    });
    expect(updated.changed.labels).toEqual({ before: [], after: ["Urgente"] });
    expect(updated.task.assignees.map((a) => a.id).sort()).toEqual(
      [lucas.id.toString(), ana.id.toString()].sort(),
    );
    const [assignedActivity] = await taskActivities(task.id, "task.assigned");
    expect(assignedActivity?.actorVia).toBe("MCP");

    const cleared = await toolData<Written>(token, "task_update", {
      taskId: task.id,
      due: null,
      removeAssigneeHandles: ["ana"],
    });
    expect(cleared.changed.dueAt).toEqual({
      before: "2026-12-01T12:00:00-03:00",
      after: null,
    });
    expect(cleared.task.dueAt).toBeNull();
    expect(cleared.task.assignees.map((a) => a.handle)).toEqual(["lucas"]);

    const done = await toolData<Written & { rolled: null }>(
      token,
      "task_complete",
      { taskId: task.id },
    );
    expect(done.changed.doneAt?.before).toBeNull();
    expect(typeof done.task.doneAt).toBe("string");
    expect(done.rolled).toBeNull();
    expect(done.task.status.id).toBe(
      (await statusNamed(bearer, "Concluído")).id,
    );

    const reopened = await toolData<Written>(token, "task_reopen", {
      taskId: task.id,
    });
    expect(reopened.changed.doneAt).toEqual({
      before: done.task.doneAt,
      after: null,
    });
    expect(reopened.task).toEqual(rowOf(await readTask(bearer, task.id)));

    const moved = await toolData<Written>(token, "task_move", {
      taskId: task.id,
      projectId: other.id,
    });
    expect(moved.changed.project).toEqual({
      before: { id: project.id, title: "Operação", kind: "STANDARD" },
      after: { id: other.id, title: "Outro", kind: "STANDARD" },
    });
    expect(moved.task.id).toBe(task.id);

    const unconfirmed = await toolError(token, "task_delete", {
      taskId: task.id,
    });
    expect(unconfirmed.code).toBe("confirmation_required");
    expect((await api(`${TASKS}/${task.id}`, { headers: bearer })).status).toBe(
      200,
    );
    const deleted = await toolData<{ task: Row; deleted: true }>(
      token,
      "task_delete",
      { taskId: task.id, confirm: true },
    );
    expect(deleted).toEqual({ task: moved.task, deleted: true });
    expect((await api(`${TASKS}/${task.id}`, { headers: bearer })).status).toBe(
      404,
    );
    expect((await toolError(token, "task_get", { taskId: task.id })).code).toBe(
      "not_found",
    );

    expect(await toolData(token, "labels_list")).toEqual(
      await rest(bearer, "/api/v1/labels"),
    );
  });

  test("names that do not resolve are refused by name and nothing is created; an agent's task without a project lands in its owner's Inbox", async () => {
    const { token, asGabriel, gabriel } = await team();
    await createLabel(asGabriel, { title: "Urgente" });
    const before = await prisma.task.count();

    const ghost = await toolError(token, "task_create", {
      title: "x",
      assigneeHandles: ["lucas", "@ninguem"],
    });
    expect(ghost.code).toBe("unprocessable");
    expect(ghost.message).toContain("@ninguem");
    const typo = await toolError(token, "task_create", {
      title: "x",
      labels: ["urgnete"],
    });
    expect(typo.code).toBe("unprocessable");
    expect(typo.message).toContain("urgnete");
    const both = await toolError(token, "task_create", {
      title: "x",
      due: "hoje",
      dueAt: "hoje",
    });
    expect(both.code).toBe("invalid_arguments");
    const badSpec = await toolError(token, "task_create", {
      title: "x",
      due: "hoje",
      recurrence: "todo dia",
    });
    expect(badSpec.code).toBe("unprocessable");
    expect(await prisma.task.count()).toBe(before);
    expect(await prisma.label.count()).toBe(1);

    // NOTE: the key is gabriel's default agent. With no project the task goes to the Inbox of the
    // person the agent sees as (fazer-ai/projects#80), still authored by the agent.
    const agent = await defaultAgentOf(gabriel.id);
    const inboxed = await toolData<{ task: Task }>(token, "task_create", {
      title: "sem projeto",
    });
    const row = await prisma.task.findUniqueOrThrow({
      where: { id: BigInt(inboxed.task.id) },
      select: {
        createdById: true,
        createdVia: true,
        project: { select: { kind: true, ownerId: true } },
      },
    });
    expect(row).toEqual({
      createdById: agent.id,
      createdVia: "MCP",
      project: { kind: "PERSONAL", ownerId: gabriel.id },
    });
  });

  test("task_comment returns the comment and its mentionedHandles; task_link returns the link before and after", async () => {
    const { token, bearer, asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "Operação" });
    const a = await createTask(asGabriel, {
      title: "A",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, {
      title: "B",
      projectId: project.id,
    });

    const commented = await toolData<{
      created: Comment;
      mentionedHandles: string[];
    }>(token, "task_comment", {
      taskId: a.id,
      body: "@lucas pode ver? `@ana` não conta. @ninguem também não.",
    });
    expect(commented.mentionedHandles).toEqual(["lucas"]);
    expect(commented.created.authorVia).toBe("MCP");
    const listed = await rest<{
      data: (Comment & {
        replies: Comment[];
        repliesCount: number;
        deleted: boolean;
      })[];
    }>(bearer, `${TASKS}/${a.id}/comments`);
    // NOTE: the write leaves out the author's avatar (fazer-ai/projects#1239); the list keeps it.
    expect(withoutAvatars(listed.data)).toEqual([
      // NOTE: a root of the thread carries its replies (fazer-ai/projects#458).
      { ...commented.created, replies: [], repliesCount: 0, deleted: false },
    ]);

    const linked = await toolData<{ before: Link | null; after: Link }>(
      token,
      "task_link",
      { taskId: a.id, kind: "BLOCKED_BY", toTaskId: `#${b.id}` },
    );
    expect(linked.before).toBeNull();
    expect(linked.after).toMatchObject({
      kind: "BLOCKED_BY",
      direction: "in",
      task: { id: b.id, title: "B" },
    });
    const again = await toolData<{ before: Link | null; after: Link }>(
      token,
      "task_link",
      { taskId: b.id, kind: "BLOCKS", toTaskId: a.id },
    );
    expect(again.before).toEqual(again.after);
    expect(again.after.id).toBe(linked.after.id);
    expect(
      (await rest<{ data: Link[] }>(bearer, `${TASKS}/${a.id}/links`)).data,
    ).toEqual([linked.after]);

    const self = await toolError(token, "task_link", {
      taskId: a.id,
      kind: "RELATED",
      toTaskId: a.id,
    });
    expect(self.code).toBe("unprocessable");
  });

  test("tasks_search and the views answer what their routes answer for the same key", async () => {
    const { token, bearer, asGabriel, gabriel } = await team();
    const project = await createProject(asGabriel, { title: "Operação" });
    for (const [title, dueAt, priority] of [
      ["atrasada", today().subtract({ days: 2 }).toString(), 1],
      ["hoje", today().toString(), 5],
      ["amanhã", today().add({ days: 1 }).toString(), 3],
      ["sem data", null, 0],
    ] as const) {
      await createTask(asGabriel, {
        title,
        projectId: project.id,
        dueAt,
        priority,
        assigneeIds: [gabriel.id.toString()],
      });
    }

    const filter = {
      and: [
        { field: "assignee", op: "eq", value: "me" },
        { field: "dueAt", op: "lt", value: "amanhã+1d" },
      ],
    };
    const bySpec = await toolData<{ data: Task[] }>(token, "tasks_search", {
      filter,
      sort: "-priority",
      limit: 10,
    });
    const byRest = await rest<{ data: Task[] }>(
      bearer,
      "/api/v1/tasks/search",
      "POST",
      { filter, sort: [{ field: "priority", dir: "desc" }], limit: 10 },
    );
    expect(bySpec).toEqual(compactTasksIn(byRest));
    expect(bySpec.data.map((t) => t.title)).toEqual([
      "hoje",
      "amanhã",
      "atrasada",
    ]);
    expect(
      await toolData(token, "tasks_search", {
        sort: [{ field: "dueAt" }],
        tz: "Asia/Tokyo",
      }),
    ).toEqual(
      compactTasksIn(
        await rest(bearer, "/api/v1/tasks/search", "POST", {
          sort: [{ field: "dueAt" }],
          tz: "Asia/Tokyo",
        }),
      ),
    );

    for (const [name, args, query] of [
      ["views_today", {}, ""],
      ["views_today", { tz: "UTC" }, "?tz=UTC"],
      ["views_upcoming", { days: 3 }, "?days=3"],
      ["views_counts", {}, ""],
    ] as const) {
      const route = name.replace("views_", "");
      expect(await toolData(token, name, args)).toEqual(
        compactTasksIn(await rest(bearer, `/api/v1/views/${route}${query}`)),
      );
    }
    const today_ = await toolData<{
      overdue: Task[];
      today: Task[];
    }>(token, "views_today");
    expect(today_.overdue.map((t) => t.title)).toEqual(["atrasada"]);
    expect(today_.today.map((t) => t.title)).toEqual(["hoje"]);
  });

  test("what a key cannot see through REST it cannot see through MCP: the private project, its tasks and its activity", async () => {
    const { token, anaToken, anaBearer, asGabriel } = await team();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const shared = await createProject(asGabriel, { title: "Aberto" });
    const hidden = await createTask(asGabriel, {
      title: "escondida",
      projectId: secret.id,
    });
    await createTask(asGabriel, { title: "visível", projectId: shared.id });
    await toolData(token, "task_comment", { taskId: hidden.id, body: "oi" });

    const tree = await toolData<{ data: Array<{ id: string }> }>(
      anaToken,
      "projects_tree",
    );
    expect(tree.data.map((p) => p.id)).not.toContain(secret.id);
    expect(tree).toEqual(await rest(anaBearer, "/api/v1/projects/tree"));

    for (const [name, args] of [
      ["task_get", { taskId: hidden.id }],
      ["task_comment", { taskId: hidden.id, body: "x" }],
      ["task_complete", { taskId: hidden.id }],
      ["task_completions", { taskId: hidden.id }],
      ["project_update", { projectId: secret.id, title: "x" }],
      [
        "project_merge",
        { projectId: shared.id, intoId: secret.id, confirm: true },
      ],
      ["task_move", { taskId: hidden.id, projectId: shared.id }],
    ] as const) {
      const refused = await toolError(anaToken, name, args);
      expect(`${name}: ${refused.code}`).toBe(`${name}: not_found`);
    }
    expect((await readTask(asGabriel, hidden.id)).doneAt).toBeNull();

    const search = await toolData<{ data: Task[] }>(anaToken, "tasks_search");
    expect(search.data.map((t) => t.title)).toEqual(["visível"]);

    await ageChanges();
    const feed = await toolData<{ data: Change[] }>(anaToken, "changes_since", {
      since: 0,
    });
    expect(feed).toEqual(
      (await rest(anaBearer, "/api/v1/changes?since=0")) as typeof feed,
    );
    const seen = feed.data.map((c) => `${c.entityType}:${c.entityId}`);
    expect(seen).not.toContain(`PROJECT:${secret.id}`);
    expect(seen).not.toContain(`TASK:${hidden.id}`);
    expect(seen).toContain(`PROJECT:${shared.id}`);
    expect(feed.data.some((c) => c.action === "comment.created")).toBe(false);
  });

  // NOTE: Codex r1 on #589. project_delete's `before` names the parent the deleting key saw; a
  // narrower key of the same person replaying it does not learn a private parent it cannot see.
  test("a replay of project_delete by a narrower key does not name a parent only the wider key saw", async () => {
    const { asAna, gabriel } = await team();
    const promoted = await setRole(gabriel.id, "ADMIN");
    const cookie = await sessionCookieFor(promoted);
    const admin = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    const secret = await createProject(asAna, {
      title: "Segredo da Ana",
      isPrivate: true,
    });
    const child = await createProject(asAna, {
      title: "Filho restrito",
      parentId: secret.id,
      isPrivate: true,
      memberIds: [gabriel.id.toString()],
    });
    const args = { projectId: child.id, confirm: true, idempotencyKey: "d1" };
    const first = await toolData<{ before: Project; after: null }>(
      admin.token,
      "project_delete",
      args,
    );
    expect(first.before.parentId).toBe(secret.id);
    const replayed = await callTool(plain.token, "project_delete", args);
    expect(replayed._meta).toEqual({ idempotentReplayed: true });
    expect(replayed.structuredContent).toEqual({
      before: { ...first.before, parentId: null },
      after: null,
    });
  });

  // NOTE: Codex r2 on #589. The same for a merged project's target: a narrower key replaying the
  // delete of a project merged into a private one does not learn the target's id.
  test("a replay of project_delete by a narrower key does not name a merge target only the wider key saw", async () => {
    const { asAna, gabriel } = await team();
    const promoted = await setRole(gabriel.id, "ADMIN");
    const cookie = await sessionCookieFor(promoted);
    const admin = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    const secret = await createProject(asAna, {
      title: "Segredo da Ana",
      isPrivate: true,
    });
    const loose = await createProject(asAna, { title: "Avulso" });
    await toolData(admin.token, "project_merge", {
      projectId: loose.id,
      intoId: secret.id,
      confirm: true,
    });
    const args = { projectId: loose.id, confirm: true, idempotencyKey: "d2" };
    const first = await toolData<{ before: Project; after: null }>(
      admin.token,
      "project_delete",
      args,
    );
    expect(first.before.mergedIntoId).toBe(secret.id);
    const replayed = await callTool(plain.token, "project_delete", args);
    expect(replayed._meta).toEqual({ idempotentReplayed: true });
    expect(replayed.structuredContent).toEqual({
      before: { ...first.before, mergedIntoId: null },
      after: null,
    });
  });

  test("a replay is reauthorized for the key asking now: a narrower key of the same person neither gets what only the wider key could see nor the path it saw", async () => {
    const { asAna, gabriel } = await team();
    const promoted = await setRole(gabriel.id, "ADMIN");
    const cookie = await sessionCookieFor(promoted);
    const admin = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    // NOTE: ana's private project, which only the admin scope lets gabriel see, with a project
    // under it restricted to its own people, gabriel among them (fazer-ai/projects#204), and a
    // task inside it.
    const secret = await createProject(asAna, {
      title: "Segredo da Ana",
      isPrivate: true,
    });
    const child = await createProject(asAna, {
      title: "Filho restrito",
      parentId: secret.id,
      isPrivate: true,
      memberIds: [gabriel.id.toString()],
    });
    const task = await createTask(asAna, {
      title: "tarefa privada",
      projectId: secret.id,
      dueAt: "2026-10-01",
    });
    const loose = await createProject(asAna, { title: "Avulso" });
    const other = await createTask(asAna, {
      title: "outra privada",
      projectId: secret.id,
    });
    const update = {
      projectId: child.id,
      title: "Renomeado",
      idempotencyKey: "u1",
    };
    const first = await toolData<BeforeAfter<Project>>(
      admin.token,
      "project_update",
      update,
    );
    expect(first.after.path.map((p) => p.title)).toEqual(["Segredo da Ana"]);
    expect(first.before).not.toHaveProperty("path");
    const replayed = await callTool(plain.token, "project_update", update);
    expect(replayed._meta).toEqual({ idempotentReplayed: true });
    const narrowed =
      replayed.structuredContent as unknown as BeforeAfter<Project>;
    expect(narrowed.after.title).toBe("Renomeado");
    expect(narrowed.after.path).toEqual([]);
    // NOTE: fazer-ai/projects#264: the parent the wider key saw is not named to the narrower one,
    // in what the write found as in what it left.
    expect(first.before.parentId).toBe(secret.id);
    expect(narrowed.before).toEqual({ ...first.before, parentId: null });
    expect(narrowed.after.parentId).toBeNull();

    for (const [name, args] of [
      [
        "task_comment",
        { taskId: task.id, body: "visto", idempotencyKey: "c1" },
      ],
      ["task_update", { taskId: task.id, priority: 2, idempotencyKey: "t1" }],
      [
        "task_link",
        {
          taskId: task.id,
          kind: "RELATED",
          toTaskId: other.id,
          idempotencyKey: "l1",
        },
      ],
      [
        "task_recurrence_set",
        { taskId: task.id, spec: "weekly", idempotencyKey: "r1" },
      ],
      [
        "project_merge",
        {
          projectId: loose.id,
          intoId: secret.id,
          confirm: true,
          idempotencyKey: "m1",
        },
      ],
    ] as const) {
      const ran = await callTool(admin.token, name, args);
      expect(`${name}: ${ran.isError ?? false}`).toBe(`${name}: false`);
      const refused = await toolError(plain.token, name, args);
      expect(`${name}: ${refused.code}`).toBe(`${name}: not_found`);
    }
  });

  test("a replay does not still name a link partner only the wider key could see", async () => {
    const { asAna, gabriel } = await team();
    const promoted = await setRole(gabriel.id, "ADMIN");
    const cookie = await sessionCookieFor(promoted);
    const admin = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    // NOTE: `hidden` sits in ana's private project (admin scope only); `visible` sits in a public
    // one both keys see. Linking them makes `visible`'s own `links` name a task `plain` cannot open.
    const secret = await createProject(asAna, {
      title: "Segredo da Ana",
      isPrivate: true,
    });
    const shared = await createProject(asAna, { title: "Compartilhado" });
    const hidden = await createTask(asAna, {
      title: "tarefa privada",
      projectId: secret.id,
    });
    const visible = await createTask(asAna, {
      title: "tarefa pública",
      projectId: shared.id,
    });
    await toolData(admin.token, "task_link", {
      taskId: visible.id,
      kind: "RELATED",
      toTaskId: hidden.id,
      idempotencyKey: "peek-link",
    });

    const args = {
      taskId: visible.id,
      priority: 3,
      idempotencyKey: "peek-update",
    };
    // NOTE: since fazer-ai/projects#1239 a write answers the compact row, which counts the links
    // instead of naming them: the count is what must not still say the hidden partner is there.
    const wide = await toolData<Written>(admin.token, "task_update", args);
    expect(wide.task.linksCount).toBe(1);
    expect(wide.changed).toEqual({ priority: { before: 0, after: 3 } });

    const replayed = await callTool(plain.token, "task_update", args);
    expect(replayed._meta).toEqual({ idempotentReplayed: true });
    const narrowed = replayed.structuredContent as unknown as Written;
    expect(narrowed.task.title).toBe(wide.task.title);
    expect(narrowed.task.linksCount).toBe(0);
    expect(narrowed.changed).toEqual(wide.changed);
    expect(JSON.stringify(narrowed)).not.toContain("tarefa privada");

    // NOTE: task_delete's `after` is null and has no links to filter; `before` still must not leak.
    const deleteArgs = {
      taskId: visible.id,
      confirm: true,
      idempotencyKey: "peek-del",
    };
    const deleted = await toolData<{ task: Row; deleted: true }>(
      admin.token,
      "task_delete",
      deleteArgs,
    );
    expect(deleted.task.linksCount).toBe(1);
    const replayedDelete = await callTool(
      plain.token,
      "task_delete",
      deleteArgs,
    );
    const narrowedDelete = replayedDelete.structuredContent as unknown as {
      task: Row;
      deleted: true;
    };
    expect(narrowedDelete.task.linksCount).toBe(0);
    expect(narrowedDelete.deleted).toBe(true);
  });

  test("a replay of task_move does not still name the source project only the wider key could see", async () => {
    const { asAna, gabriel } = await team();
    const promoted = await setRole(gabriel.id, "ADMIN");
    const cookie = await sessionCookieFor(promoted);
    const admin = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    // NOTE: `secret` (admin scope only) is the SOURCE; `shared` (both keys) is the destination. Once
    // moved, `plain` can see the task, but `changed.project.before` still names where it came from.
    const secret = await createProject(asAna, {
      title: "Segredo da Ana",
      isPrivate: true,
    });
    const shared = await createProject(asAna, { title: "Compartilhado" });
    const moving = await createTask(asAna, {
      title: "vai mudar",
      projectId: secret.id,
    });

    const args = {
      taskId: moving.id,
      projectId: shared.id,
      idempotencyKey: "peek-move",
    };
    const wide = await toolData<Written>(admin.token, "task_move", args);
    expect(wide.changed.project?.before).toMatchObject({
      title: "Segredo da Ana",
    });
    expect(wide.task.project.title).toBe("Compartilhado");

    const replayed = await callTool(plain.token, "task_move", args);
    expect(replayed._meta).toEqual({ idempotentReplayed: true });
    const narrowed = replayed.structuredContent as unknown as Written;
    expect(narrowed.changed.project?.before).toEqual({
      id: secret.id,
      title: "",
      kind: "STANDARD",
    });
    expect(narrowed.task.project).toEqual(wide.task.project);
  });

  // NOTE: r8's finding: `task_create` had no `present`, unlike every other write tool here and
  // unlike REST's `POST /tasks` (`reauthorizedTask` in tasks.controller.ts). `prepare` only ever
  // authorizes the DESTINATION project against the key asking now; once the task exists, a replay
  // (the same idempotencyKey, a narrower key of the same principal) returned the RECORDED snapshot
  // verbatim, whatever the current key can see. Moving the task somewhere only the wider key can
  // see between the two calls is the concrete case: REST's replay of the same creation would answer
  // not_found for the narrower key, and MCP did not.
  test("a replay of task_create does not still hand out a task the current key can no longer see", async () => {
    const { asAna, gabriel } = await team();
    const promoted = await setRole(gabriel.id, "ADMIN");
    const cookie = await sessionCookieFor(promoted);
    const admin = await createKeyByCookie(cookie, {
      name: "admin",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const plain = await createKeyByCookie(cookie, {
      name: "plain",
      scopes: ["read", "write"],
    });
    const visible = await createProject(asAna, { title: "Visível" });
    const secret = await createProject(asAna, {
      title: "Segredo da Ana",
      isPrivate: true,
    });

    const args = {
      title: "nasce visível",
      projectId: visible.id,
      idempotencyKey: "create-then-move",
    };
    const { task: created } = await toolData<{ task: Task }>(
      admin.token,
      "task_create",
      args,
    );
    // NOTE: Moved out from under the replay, by the wider key: the narrower one below can no
    // longer see it once this lands.
    await toolData(admin.token, "task_move", {
      taskId: created.id,
      projectId: secret.id,
    });

    const refused = await toolError(plain.token, "task_create", args);
    expect(refused.code).toBe("not_found");
  });

  // NOTE: `ID_PATTERN` (src/shared/ids.ts) admits up to 40 digits; only the RANGE check in
  // `parseId` refuses one past a signed bigint (19 digits at most). Every id argument here used to
  // be schema-bound to 19 digits (`args.ts`'s own `ID_TEXT`), so a 20-digit id was `invalid_arguments`
  // at validation, never reaching the service that answers `not_found` for exactly this shape on
  // every REST route. One row per id-receiving tool, each with the SAME 20-digit id a REST route
  // would happily shape-validate and then answer 404 for.
  test("a 20-digit id is shape-valid (like REST) and answers not_found, not invalid_arguments, on every tool that takes one", async () => {
    const { token, asGabriel } = await team();
    const project = await createProject(asGabriel, { title: "Alvo" });
    const other = await createProject(asGabriel, { title: "Outro" });
    const task = await createTask(asGabriel, {
      title: "existente",
      projectId: project.id,
    });
    const otherTask = await createTask(asGabriel, {
      title: "outro",
      projectId: project.id,
    });

    const BIG_ID = "1".repeat(20);

    const cases: Array<[string, Record<string, unknown>]> = [
      ["task_get", { taskId: BIG_ID }],
      ["task_update", { taskId: BIG_ID, title: "novo título" }],
      ["task_complete", { taskId: BIG_ID }],
      ["task_reopen", { taskId: BIG_ID }],
      ["task_move", { taskId: BIG_ID, projectId: project.id }],
      ["task_move", { taskId: task.id, projectId: BIG_ID }],
      ["task_delete", { taskId: BIG_ID, confirm: true }],
      ["task_recurrence_set", { taskId: BIG_ID, spec: "daily" }],
      ["task_recurrence_remove", { taskId: BIG_ID }],
      ["task_recurrence_preview", { taskId: BIG_ID }],
      ["task_completions", { taskId: BIG_ID }],
      ["task_comment", { taskId: BIG_ID, body: "oi" }],
      [
        "task_link",
        { taskId: BIG_ID, toTaskId: otherTask.id, kind: "RELATED" },
      ],
      ["task_link", { taskId: task.id, toTaskId: BIG_ID, kind: "RELATED" }],
      ["project_update", { projectId: BIG_ID, title: "novo" }],
      ["project_move", { projectId: BIG_ID, parentId: null }],
      ["project_move", { projectId: project.id, parentId: BIG_ID }],
      ["project_archive", { projectId: BIG_ID, confirm: true }],
      ["project_merge", { projectId: BIG_ID, intoId: other.id, confirm: true }],
      [
        "project_merge",
        { projectId: project.id, intoId: BIG_ID, confirm: true },
      ],
    ];
    for (const [name, args] of cases) {
      const refused = await toolError(token, name, args);
      expect(`${name}(${JSON.stringify(args)}): ${refused.code}`).toBe(
        `${name}(${JSON.stringify(args)}): not_found`,
      );
    }
  });
});
