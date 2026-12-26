import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import {
  defaultWorkflowId,
  replaceStatuses,
} from "@/api/features/tasks/statuses/statuses.service";
import { encryptJson } from "@/api/lib/crypto";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { restoreClock, setClock } from "./helpers/clock";
import {
  holdTransaction,
  postLink,
  waitForLockWaiters,
} from "./helpers/collaboration";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  adminKeyOf,
  agentWithKey,
  completeTask,
  createLabel,
  createProject,
  createTask,
  deleteTask,
  getTask,
  type Headers,
  inboxOf,
  type Label,
  listProjectTasks,
  listStatuses,
  moveTask,
  okJson,
  patchTask,
  readTask,
  reopenTask,
  reorderTasks,
  resetTaskFixtures,
  SEEDED_STATUSES,
  type Status,
  snapshotSeedStatuses,
  statusNamed,
  type Task,
  taskActivities,
} from "./helpers/tasks";

interface Change {
  id: string;
  actor: { id: string; handle: string; kind: string } | null;
  via: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  meta: Record<string, unknown> | null;
}

async function changesFor(headers: Headers, since = "0"): Promise<Change[]> {
  const res = await api(`/api/v1/changes?since=${since}&limit=500`, {
    headers,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Change[] }).data;
}

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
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
    timezone: "UTC",
  });
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  return {
    gabriel,
    lucas,
    ana,
    admin,
    asGabriel: withCookie(await sessionCookieFor(gabriel)),
    asLucas: withCookie(await sessionCookieFor(lucas)),
    asAna: withCookie(await sessionCookieFor(ana)),
    asAdmin: withCookie(await sessionCookieFor(admin)),
  };
}

const ids = (list: Array<{ id: string }>) => list.map((x) => x.id);

// NOTE: Polls until a backend of this database is blocked on a lock, so the concurrency tests
// order their steps by a signal and never by a sleep.
async function waitForLockWaiter(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
    `;
    if ((row?.waiting ?? 0) > 0) return;
    await Bun.sleep(20);
  }
  throw new Error("no backend blocked on a lock within the timeout");
}

describeIntegration("tasks through the real app", () => {
  afterEach(restoreClock);
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("the partial PATCH regression: a PATCH with only the title leaves due date, priority, assignees and label intact, and the feed carries only the title", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const label = await createLabel(asGabriel, { title: "urgente" });
    const task = await createTask(asGabriel, {
      title: "antigo",
      projectId: project.id,
      dueAt: "2026-10-01",
      priority: 3,
      assigneeIds: [gabriel.id.toString(), lucas.id.toString()],
      labelIds: [label.id],
    });

    const { withoutAccess, ...patched } = await okJson<
      Task & { withoutAccess: unknown[] }
    >(await patchTask(asGabriel, task.id, { title: "novo" }));
    expect(withoutAccess).toEqual([]);
    expect(patched.title).toBe("novo");
    expect(patched.dueAt).toBe("2026-10-01T12:00:00-03:00");
    expect(patched.allDay).toBe(true);
    expect(patched.priority).toBe(3);
    expect(patched.assignees.map((a) => a.handle).sort()).toEqual([
      "gabriel",
      "lucas",
    ]);
    expect(ids(patched.labels)).toEqual([label.id]);
    expect(await readTask(asGabriel, task.id)).toEqual(patched);

    await ageChanges();
    const updates = (await changesFor(asGabriel)).filter(
      (c) => c.action === "task.updated" && c.entityId === task.id,
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.before).toEqual({ title: "antigo" });
    expect(updates[0]?.after).toEqual({ title: "novo" });
    expect(updates[0]?.actor?.handle).toBe("gabriel");
    expect(updates[0]?.via).toBe("WEB");
  });

  // NOTE: An assignment- or label-only PATCH leaves the task's own scalar fields untouched, which
  // used to skip `tx.task.update` entirely and leave `updatedAt` stuck on the task's last SCALAR
  // change, even though the PATCH plainly changed the task (its join tables did).
  test("an assignment-only PATCH still advances updatedAt", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const label = await createLabel(asGabriel, { title: "urgente" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });

    // NOTE: A short, deterministic sleep, not a concurrency ordering wait: this only needs the
    // clock to advance a millisecond between requests, which local round trips do not guarantee.
    await Bun.sleep(5);
    const assigned = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        addAssigneeIds: [gabriel.id.toString()],
      }),
    );
    expect(Date.parse(assigned.updatedAt)).toBeGreaterThan(
      Date.parse(task.updatedAt),
    );

    await Bun.sleep(5);
    const labeled = await okJson<Task>(
      await patchTask(asGabriel, task.id, { addLabelIds: [label.id] }),
    );
    expect(Date.parse(labeled.updatedAt)).toBeGreaterThan(
      Date.parse(assigned.updatedAt),
    );
  });

  test("null clears a date, add keeps the others, a replacement keeps only what it lists, and label add and remove apply together", async () => {
    const { gabriel, lucas, ana, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const x = await createLabel(asGabriel, { title: "x" });
    const y = await createLabel(asGabriel, { title: "y" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      dueAt: "2026-10-01",
      startAt: "2026-09-28",
      assigneeIds: [gabriel.id.toString()],
      labelIds: [y.id],
    });

    let current = await okJson<Task>(
      await patchTask(asGabriel, task.id, { dueAt: null }),
    );
    expect(current.dueAt).toBeNull();
    expect(current.startAt).toBe("2026-09-28T12:00:00-03:00");
    expect(current.allDay).toBe(true);

    current = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        addAssigneeIds: [lucas.id.toString()],
      }),
    );
    expect(current.assignees.map((a) => a.handle).sort()).toEqual([
      "gabriel",
      "lucas",
    ]);

    current = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        assigneeIds: [lucas.id.toString()],
      }),
    );
    expect(current.assignees.map((a) => a.handle)).toEqual(["lucas"]);

    current = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        addLabelIds: [x.id],
        removeLabelIds: [y.id],
      }),
    );
    expect(ids(current.labels)).toEqual([x.id]);

    current = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        addAssigneeIds: [ana.id.toString()],
        removeAssigneeIds: [lucas.id.toString()],
        priority: 4,
      }),
    );
    expect(current.assignees.map((a) => a.handle)).toEqual(["ana"]);
    expect(current.priority).toBe(4);

    current = await okJson<Task>(
      await patchTask(asGabriel, task.id, {
        priority: null,
        description: "algo",
      }),
    );
    expect(current.priority).toBe(0);
    current = await okJson<Task>(
      await patchTask(asGabriel, task.id, { description: null }),
    );
    expect(current.description).toBeNull();
    expect(current.descriptionText).toBeNull();

    // NOTE: each change of the assignee set is recorded per person, with the person in `meta`.
    const assigned = await taskActivities(task.id, "task.assigned");
    expect(assigned.map((a) => (a.meta as { userId: string }).userId)).toEqual(
      [gabriel.id, lucas.id, ana.id].map(String),
    );
    const unassigned = await taskActivities(task.id, "task.unassigned");
    expect(
      unassigned.map((a) => (a.meta as { userId: string }).userId),
    ).toEqual([gabriel.id, lucas.id].map(String));
    const setChange = (await taskActivities(task.id, "task.updated")).find(
      (a) => (a.after as Record<string, unknown>).labelIds !== undefined,
    );
    expect(setChange?.before).toEqual({ labelIds: [y.id] });
    expect(setChange?.after).toEqual({ labelIds: [x.id] });
  });

  test("null on a required field, the two styles of a set edit in one body, and an unknown reference are refused, and nothing changes", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      assigneeIds: [gabriel.id.toString()],
    });

    for (const body of [
      { title: null },
      { title: "" },
      { statusId: null },
      { timezone: null },
      { priority: 6 },
      { priority: 1.5 },
      { assigneeIds: [lucas.id.toString()], addAssigneeIds: [] },
      { labelIds: [], removeLabelIds: [] },
      {
        addAssigneeIds: [lucas.id.toString()],
        removeAssigneeIds: [lucas.id.toString()],
      },
      { assigneeIds: ["999999"] },
      { labelIds: ["999999"] },
      { statusId: "999999" },
      { timezone: "Mars/Olympus" },
      { title: "   " },
    ]) {
      const res = await patchTask(asGabriel, task.id, body);
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
    }
    expect(await readTask(asGabriel, task.id)).toEqual(task);
    expect(await taskActivities(task.id, "task.updated")).toHaveLength(0);
  });

  test("a read-only key cannot write, and a deactivated person cannot be assigned", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const readOnly = await createKeyByCookie(asGabriel.Cookie as string, {
      name: "leitura",
      scopes: ["read"],
    });
    const asReader = withBearer(readOnly.token);
    expect((await getTask(asReader, task.id)).status).toBe(200);
    expect(
      (
        await json(
          "/api/v1/tasks",
          "POST",
          { title: "x", projectId: project.id },
          asReader,
        )
      ).status,
    ).toBe(403);
    expect((await patchTask(asReader, task.id, { title: "x" })).status).toBe(
      403,
    );
    expect((await completeTask(asReader, task.id)).status).toBe(403);

    const gone = await createHuman({
      email: "gone@example.com",
      handle: "gone",
    });
    await prisma.user.update({
      where: { id: gone.id },
      data: { deactivatedAt: new Date() },
    });
    expect(
      (
        await patchTask(asGabriel, task.id, {
          addAssigneeIds: [gone.id.toString()],
        })
      ).status,
    ).toBe(422);
    expect((await readTask(asGabriel, task.id)).assignees).toEqual([]);
  });

  test("a patch that changes nothing answers 200 and writes neither the row nor an activity", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      priority: 2,
      dueAt: "2026-10-01T09:30:00-03:00",
      assigneeIds: [gabriel.id.toString()],
    });
    const before = await taskActivities(task.id);

    for (const body of [
      {},
      { title: "t", priority: 2 },
      { dueAt: "2026-10-01T12:30:00Z" },
      { assigneeIds: [gabriel.id.toString()] },
      { addAssigneeIds: [gabriel.id.toString()] },
      { removeLabelIds: ["999999"] },
      { description: null },
      { timezone: "America/Sao_Paulo" },
    ]) {
      const res = await patchTask(asGabriel, task.id, body);
      expect(await okJson<Task>(res)).toEqual({
        ...task,
        withoutAccess: [],
      } as Task);
    }
    expect(await taskActivities(task.id)).toHaveLength(before.length);
  });

  test("dates: a bare date is a whole day at noon in the caller's zone, amanhã is the caller's tomorrow, and an ISO timestamp keeps its hour", async () => {
    const { asGabriel, asAna } = await people();
    const project = await createProject(asGabriel, { title: "P" });

    const day = await createTask(asGabriel, {
      title: "dia",
      projectId: project.id,
      dueAt: "2026-10-01",
    });
    expect(day.dueAt).toBe("2026-10-01T12:00:00-03:00");
    expect(day.allDay).toBe(true);
    expect(day.timezone).toBe("America/Sao_Paulo");
    const [row] = await prisma.$queryRaw<Array<{ due: Date }>>`
      SELECT "due_at" AS due FROM "tasks" WHERE "id" = ${BigInt(day.id)}
    `;
    expect(row?.due.toISOString()).toBe("2026-10-01T15:00:00.000Z");

    // NOTE: 22:00 of the 15th in São Paulo and already the 16th in UTC, whose tomorrow is the 17th.
    setClock(new Date("2026-10-16T01:00:00.000Z"));
    const tomorrow = await createTask(asGabriel, {
      title: "amanhã",
      projectId: project.id,
      dueAt: "amanhã",
    });
    expect(tomorrow.dueAt).toBe("2026-10-16T12:00:00-03:00");
    expect(tomorrow.allDay).toBe(true);

    const exact = await createTask(asGabriel, {
      title: "hora",
      projectId: project.id,
      dueAt: "2026-10-01T09:30:00-03:00",
    });
    expect(exact.dueAt).toBe("2026-10-01T09:30:00-03:00");
    expect(exact.allDay).toBe(false);

    // NOTE: Ana lives in UTC: her bare date is noon UTC and her task's zone is hers.
    const utc = await createTask(asAna, {
      title: "utc",
      projectId: project.id,
      dueAt: "2026-10-01",
    });
    expect(utc.dueAt).toBe("2026-10-01T12:00:00+00:00");
    expect(utc.timezone).toBe("UTC");

    const tokyo = await createTask(asGabriel, {
      title: "tóquio",
      projectId: project.id,
      dueAt: "2026-10-01",
      timezone: "Asia/Tokyo",
    });
    expect(tokyo.dueAt).toBe("2026-10-01T12:00:00+09:00");
    expect(tokyo.timezone).toBe("Asia/Tokyo");

    // NOTE: an exact instant is shown in the task's own zone, whatever offset it was written with.
    const shifted = await okJson<Task>(
      await patchTask(asGabriel, exact.id, { dueAt: "2026-10-02T15:00:00Z" }),
    );
    expect(shifted.dueAt).toBe("2026-10-02T12:00:00-03:00");
    expect(shifted.allDay).toBe(false);

    // NOTE: moving a whole-day task to another zone keeps its calendar day at noon there.
    const moved = await okJson<Task>(
      await patchTask(asGabriel, day.id, { timezone: "Asia/Tokyo" }),
    );
    expect(moved.dueAt).toBe("2026-10-01T12:00:00+09:00");
    expect(moved.allDay).toBe(true);
  });

  test("a date that is not a date is a 422, and so is mixing a whole day and an exact hour on one task", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    for (const dueAt of [
      "2026-02-30",
      "2026-10-01T09:30:00",
      "semana que vem",
      "",
    ]) {
      const res = await json(
        "/api/v1/tasks",
        "POST",
        { title: "t", projectId: project.id, dueAt },
        asGabriel,
      );
      expect({ dueAt, status: res.status }).toEqual({ dueAt, status: 422 });
    }
    const mixed = await json(
      "/api/v1/tasks",
      "POST",
      {
        title: "t",
        projectId: project.id,
        startAt: "2026-09-28T09:00:00-03:00",
        dueAt: "2026-10-01",
      },
      asGabriel,
    );
    expect(mixed.status).toBe(422);

    const exact = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      startAt: "2026-09-28T09:00:00-03:00",
    });
    expect(
      (await patchTask(asGabriel, exact.id, { dueAt: "2026-10-01" })).status,
    ).toBe(422);
    const both = await okJson<Task>(
      await patchTask(asGabriel, exact.id, {
        startAt: null,
        dueAt: "2026-10-01",
      }),
    );
    expect(both.startAt).toBeNull();
    expect(both.allDay).toBe(true);
    expect(await prisma.task.count()).toBe(1);
  });

  test("complete twice (the second by someone else) keeps doneAt and records one task.completed; reopen goes back to the default status", async () => {
    const { gabriel, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Público" });
    const planning = await statusNamed(asGabriel, "Planejando");
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      statusId: planning.id,
    });

    const first = await okJson<{ task: Task; rolled: null }>(
      await completeTask(asGabriel, task.id, { note: "feito" }),
    );
    expect(first.rolled).toBeNull();
    expect(first.task.doneAt).not.toBeNull();
    expect(first.task.doneById).toBe(gabriel.id.toString());
    expect(first.task.status.name).toBe("Concluído");
    expect(first.task.status.category).toBe("DONE");

    const second = await okJson<{ task: Task; rolled: null }>(
      await completeTask(asLucas, task.id),
    );
    expect(second.task.doneAt).toBe(first.task.doneAt);
    expect(second.task.doneById).toBe(gabriel.id.toString());
    expect(second.task).toEqual(first.task);
    const completions = await taskActivities(task.id, "task.completed");
    expect(completions).toHaveLength(1);
    expect(completions[0]?.meta).toMatchObject({ note: "feito" });

    const reopened = await okJson<Task>(await reopenTask(asLucas, task.id));
    expect(reopened.doneAt).toBeNull();
    expect(reopened.doneById).toBeNull();
    expect(reopened.status.name).toBe("A fazer");
    expect(reopened.status.id).toBe(
      (await listStatuses(asGabriel)).find((s) => s.isDefault)?.id as string,
    );
    // NOTE: reopening an open task is as idempotent as completing a done one.
    expect(await okJson<Task>(await reopenTask(asLucas, task.id))).toEqual(
      reopened,
    );
    expect(await taskActivities(task.id, "task.reopened")).toHaveLength(1);
  });

  test("PATCH statusId to a DONE status completes the task, and leaving DONE reopens it", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const done = await statusNamed(asGabriel, "Concluído");
    const doing = await statusNamed(asGabriel, "Em progresso");
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });

    const completed = await okJson<Task>(
      await patchTask(asGabriel, task.id, { statusId: done.id, priority: 1 }),
    );
    expect(completed.doneAt).not.toBeNull();
    expect(completed.doneById).toBe(gabriel.id.toString());
    expect(completed.statusId).toBe(done.id);
    expect(completed.priority).toBe(1);
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(1);
    // NOTE: the status move is the completion's to record; the update carries only the rest.
    const updates = await taskActivities(task.id, "task.updated");
    expect(updates.map((u) => u.after)).toEqual([{ priority: 1 }]);

    // NOTE: completing a task that is already done changes nothing.
    const again = await okJson<{ task: Task }>(
      await completeTask(asGabriel, task.id),
    );
    expect(again.task.doneAt).toBe(completed.doneAt);

    const reopened = await okJson<Task>(
      await patchTask(asGabriel, task.id, { statusId: doing.id }),
    );
    expect(reopened.doneAt).toBeNull();
    expect(reopened.doneById).toBeNull();
    expect(reopened.statusId).toBe(doing.id);
    expect(await taskActivities(task.id, "task.reopened")).toHaveLength(1);
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(1);

    // NOTE: a task created straight into DONE is born done.
    const born = await createTask(asGabriel, {
      title: "já feito",
      projectId: project.id,
      statusId: done.id,
    });
    expect(born.doneAt).not.toBeNull();
    expect(born.doneById).toBe(gabriel.id.toString());
  });

  test("move keeps the id, an invisible target is a 404, and someone else's Inbox is a 422, even for an admin", async () => {
    const { asGabriel, asLucas, asAdmin } = await people();
    const a = await createProject(asGabriel, { title: "A" });
    const b = await createProject(asGabriel, { title: "B" });
    const secret = await createProject(asLucas, {
      title: "Segredo",
      isPrivate: true,
    });
    const lucasInbox = await inboxOf(asLucas);
    const first = await createTask(asGabriel, {
      title: "já em B",
      projectId: b.id,
    });
    const task = await createTask(asGabriel, { title: "t", projectId: a.id });

    const moved = await okJson<Task>(await moveTask(asGabriel, task.id, b.id));
    expect(moved.id).toBe(task.id);
    expect(moved.projectId).toBe(b.id);
    expect(moved.project).toEqual({ id: b.id, title: "B", kind: "STANDARD" });
    expect(moved.sortOrder).toBeGreaterThan(first.sortOrder);
    expect((await readTask(asGabriel, task.id)).projectId).toBe(b.id);
    const [activity] = await taskActivities(task.id, "task.moved");
    expect(activity?.before).toMatchObject({ projectId: a.id });
    expect(activity?.after).toMatchObject({ projectId: b.id });

    expect((await moveTask(asGabriel, task.id, secret.id)).status).toBe(404);
    expect((await moveTask(asGabriel, task.id, "999999")).status).toBe(404);
    expect((await moveTask(asGabriel, task.id, lucasInbox)).status).toBe(422);
    expect((await moveTask(asAdmin, task.id, lucasInbox)).status).toBe(422);
    const create = await json(
      "/api/v1/tasks",
      "POST",
      { title: "no Inbox alheio", projectId: lucasInbox },
      asGabriel,
    );
    expect(create.status).toBe(422);
    expect(
      (
        await json(
          "/api/v1/tasks",
          "POST",
          { title: "no segredo", projectId: secret.id },
          asGabriel,
        )
      ).status,
    ).toBe(404);

    // NOTE: moving into the project it is already in changes nothing.
    expect(
      await okJson<Task>(await moveTask(asGabriel, task.id, b.id)),
    ).toEqual(await readTask(asGabriel, task.id));
    expect(await taskActivities(task.id, "task.moved")).toHaveLength(1);
    // NOTE: a merged project is a redirect, not a place a task can go.
    const c = await createProject(asGabriel, { title: "C" });
    await okJson(
      await json(
        `/api/v1/projects/${c.id}/merge`,
        "POST",
        { intoId: a.id },
        asGabriel,
      ),
    );
    expect((await moveTask(asGabriel, task.id, c.id)).status).toBe(422);
  });

  test("reorder persists the order asked for, changes the status of every listed task, and reindexes when the gap runs out", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const a = await createTask(asGabriel, {
      title: "a",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, {
      title: "b",
      projectId: project.id,
    });
    const c = await createTask(asGabriel, {
      title: "c",
      projectId: project.id,
    });
    const listOrder = async () =>
      (
        await okJson<{ data: Task[] }>(
          await listProjectTasks(asGabriel, project.id),
        )
      ).data.map((t) => t.title);

    expect(await listOrder()).toEqual(["a", "b", "c"]);
    const reordered = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, { ids: [c.id, a.id, b.id] }),
    );
    expect(reordered.data.map((t) => t.title)).toEqual(["c", "a", "b"]);
    expect(await listOrder()).toEqual(["c", "a", "b"]);
    const [activity] = await taskActivities(c.id, "task.reordered");
    expect(activity?.meta).toMatchObject({ ids: [c.id, a.id, b.id] });

    const review = await statusNamed(asGabriel, "Review");
    const withStatus = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, {
        ids: [b.id, c.id, a.id],
        statusId: review.id,
      }),
    );
    expect(withStatus.data.map((t) => t.status.name)).toEqual([
      "Review",
      "Review",
      "Review",
    ]);
    expect(await listOrder()).toEqual(["b", "c", "a"]);

    // NOTE: squeeze the three to consecutive values with a fourth right after them, so the block
    // has no room left between its neighbours.
    const d = await createTask(asGabriel, {
      title: "d",
      projectId: project.id,
    });
    await prisma.$executeRaw`UPDATE "tasks" SET "sort_order" = CASE "id" WHEN ${BigInt(a.id)} THEN 1 WHEN ${BigInt(b.id)} THEN 2 WHEN ${BigInt(c.id)} THEN 3 WHEN ${BigInt(d.id)} THEN 4 END WHERE "project_id" = ${BigInt(project.id)}`;
    expect(await listOrder()).toEqual(["a", "b", "c", "d"]);
    await okJson(await reorderTasks(asGabriel, { ids: [c.id, a.id, b.id] }));
    expect(await listOrder()).toEqual(["c", "a", "b", "d"]);
    const orders = await prisma.task.findMany({
      where: { projectId: BigInt(project.id) },
      select: { sortOrder: true },
      orderBy: { sortOrder: "asc" },
    });
    expect(orders.map((o) => o.sortOrder)).toEqual([1024, 2048, 3072, 4096]);
    const reindexed = await taskActivities(c.id, "task.reordered");
    expect(reindexed.at(-1)?.meta).toMatchObject({ reindexed: true });

    // NOTE: reordering into DONE is completing, like a PATCH of the status would be.
    const done = await statusNamed(asGabriel, "Concluído");
    const finished = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, { ids: [d.id], statusId: done.id }),
    );
    expect(finished.data[0]?.doneAt).not.toBeNull();
    expect(await taskActivities(d.id, "task.completed")).toHaveLength(1);
  });

  // NOTE: `task.reordered` is "one per call" (the issue, and `docs/data-model.md`), gated on the
  // call having written SOMETHING, order or status, not on the order itself having changed. A call
  // that repeats the current order but carries a `statusId` wrote three `task.updated` rows through
  // the status-move branch, with no row in `plan.writes` (nothing MOVED), so gating on
  // `plan.writes.length` alone dropped the call-level activity entirely, even though three
  // per-task activities landed. A call that changes truly nothing keeps recording nothing, which is
  // the house rule for every mutation.
  test("reordering into a new status with the same order still records one task.reordered", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const a = await createTask(asGabriel, {
      title: "a",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, {
      title: "b",
      projectId: project.id,
    });
    const c = await createTask(asGabriel, {
      title: "c",
      projectId: project.id,
    });
    const review = await statusNamed(asGabriel, "Review");

    const reordered = await okJson<{ data: Task[] }>(
      await reorderTasks(asGabriel, {
        ids: [a.id, b.id, c.id],
        statusId: review.id,
      }),
    );
    expect(reordered.data.map((t) => t.status.name)).toEqual([
      "Review",
      "Review",
      "Review",
    ]);
    expect(await taskActivities(a.id, "task.updated")).toHaveLength(1);
    expect(await taskActivities(b.id, "task.updated")).toHaveLength(1);
    expect(await taskActivities(c.id, "task.updated")).toHaveLength(1);
    const [activity] = await taskActivities(a.id, "task.reordered");
    expect(activity?.meta).toMatchObject({
      ids: [a.id, b.id, c.id],
      statusId: review.id,
    });
    expect(
      await prisma.activity.count({ where: { action: "task.reordered" } }),
    ).toBe(1);

    // A second call that changes neither order nor status writes nothing.
    await okJson(
      await reorderTasks(asGabriel, {
        ids: [a.id, b.id, c.id],
        statusId: review.id,
      }),
    );
    expect(
      await prisma.activity.count({ where: { action: "task.reordered" } }),
    ).toBe(1);
  });

  test("reorder refuses tasks from two projects and a repeated id, and answers 404 for a task the caller cannot see", async () => {
    const { asGabriel, asLucas } = await people();
    const p = await createProject(asGabriel, { title: "P" });
    const q = await createProject(asGabriel, { title: "Q" });
    const secret = await createProject(asLucas, {
      title: "S",
      isPrivate: true,
    });
    const a = await createTask(asGabriel, { title: "a", projectId: p.id });
    const b = await createTask(asGabriel, { title: "b", projectId: q.id });
    const hidden = await createTask(asLucas, {
      title: "h",
      projectId: secret.id,
    });
    expect((await reorderTasks(asGabriel, { ids: [a.id, b.id] })).status).toBe(
      422,
    );
    expect((await reorderTasks(asGabriel, { ids: [a.id, a.id] })).status).toBe(
      422,
    );
    expect(
      (await reorderTasks(asGabriel, { ids: [a.id, hidden.id] })).status,
    ).toBe(404);
    expect((await reorderTasks(asGabriel, { ids: [] })).status).toBe(422);
  });

  test("a deleted task is a 404, leaves the project list, and stays in the database with deletedAt", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const keep = await createTask(asGabriel, {
      title: "fica",
      projectId: project.id,
    });
    const gone = await createTask(asGabriel, {
      title: "vai",
      projectId: project.id,
    });

    expect(
      await okJson<{ success: boolean }>(await deleteTask(asGabriel, gone.id)),
    ).toEqual({ success: true });
    expect((await getTask(asGabriel, gone.id)).status).toBe(404);
    expect((await patchTask(asGabriel, gone.id, { title: "x" })).status).toBe(
      404,
    );
    expect((await deleteTask(asGabriel, gone.id)).status).toBe(404);
    const list = await okJson<{ data: Task[]; total: number }>(
      await listProjectTasks(asGabriel, project.id),
    );
    expect(ids(list.data)).toEqual([keep.id]);
    expect(list.total).toBe(1);
    const row = await prisma.task.findUnique({
      where: { id: BigInt(gone.id) },
    });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(await taskActivities(gone.id, "task.deleted")).toHaveLength(1);
    // NOTE: the feed hides by privacy, not by deletion: a client that cached the task has to hear
    // that it is gone.
    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (c) => c.entityId === gone.id && c.entityType === "TASK",
    );
    // NOTE: the creator follows the task from the start (issue #7).
    expect(feed.map((c) => c.action)).toEqual([
      "task.created",
      "subscription.added",
      "task.deleted",
    ]);
  });

  test("merging a project moves its open and done tasks to the target, and the tree's openCount follows", async () => {
    const { asGabriel } = await people();
    const source = await createProject(asGabriel, { title: "Origem" });
    const target = await createProject(asGabriel, { title: "Destino" });
    const open = await createTask(asGabriel, {
      title: "aberta",
      projectId: source.id,
    });
    const done = await createTask(asGabriel, {
      title: "feita",
      projectId: source.id,
    });
    await okJson(await completeTask(asGabriel, done.id));
    const trashed = await createTask(asGabriel, {
      title: "lixo",
      projectId: source.id,
    });
    await okJson(await deleteTask(asGabriel, trashed.id));
    const already = await createTask(asGabriel, {
      title: "já lá",
      projectId: target.id,
    });

    const openCount = async (id: string) => {
      const tree = await okJson<{
        data: Array<{ id: string; openCount: number }>;
      }>(
        await api("/api/v1/projects/tree?includeArchived=true", {
          headers: asGabriel,
        }),
      );
      return tree.data.find((p) => p.id === id)?.openCount;
    };
    expect(await openCount(source.id)).toBe(1);
    expect(await openCount(target.id)).toBe(1);

    await okJson(
      await json(
        `/api/v1/projects/${source.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      ),
    );
    const list = await okJson<{ data: Task[] }>(
      await listProjectTasks(asGabriel, target.id),
    );
    expect(ids(list.data)).toEqual([already.id, open.id, done.id]);
    expect(await openCount(target.id)).toBe(2);
    expect(await openCount(source.id)).toBe(0);
    const merged = await prisma.activity.findFirst({
      where: { action: "project.merged", entityId: BigInt(source.id) },
    });
    expect(merged?.meta).toEqual({ intoId: target.id, movedTasks: 2 });
    const moves = await taskActivities(open.id, "task.moved");
    expect(moves[0]?.meta).toEqual({
      mergedFromId: source.id,
      audienceBefore: { everyone: true, userIds: [] },
    });
    // NOTE: the trashed task stays behind, in the trash.
    const trashedRow = await prisma.task.findUnique({
      where: { id: BigInt(trashed.id) },
    });
    expect(trashedRow?.projectId).toBe(BigInt(source.id));
  });

  test("a cancelled task is closed: out of openCount and done=false, in done=true, carried by a merge, and reopen brings it back without a task.reopened", async () => {
    const { asGabriel } = await people();
    const canceled = await statusNamed(asGabriel, "Cancelado");
    const fallback = (await listStatuses(asGabriel)).find((s) => s.isDefault);
    if (!fallback) throw new Error("no default status");
    const source = await createProject(asGabriel, { title: "Origem" });
    const target = await createProject(asGabriel, { title: "Destino" });
    const open = await createTask(asGabriel, {
      title: "aberta",
      projectId: source.id,
    });
    const dropped = await createTask(asGabriel, {
      title: "cancelada",
      projectId: source.id,
    });
    await okJson(
      await patchTask(asGabriel, dropped.id, { statusId: canceled.id }),
    );
    expect((await readTask(asGabriel, dropped.id)).doneAt).toBeNull();

    const openCount = async (id: string) => {
      const tree = await okJson<{
        data: Array<{ id: string; openCount: number }>;
      }>(
        await api("/api/v1/projects/tree?includeArchived=true", {
          headers: asGabriel,
        }),
      );
      return tree.data.find((p) => p.id === id)?.openCount;
    };
    const listed = async (id: string, query: string) =>
      ids(
        (
          await okJson<{ data: Task[] }>(
            await listProjectTasks(asGabriel, id, query),
          )
        ).data,
      );
    expect(await openCount(source.id)).toBe(1);
    expect(await listed(source.id, "?done=false")).toEqual([open.id]);
    expect(await listed(source.id, "?done=true")).toEqual([dropped.id]);
    expect(await listed(source.id, "")).toEqual([open.id, dropped.id]);

    await okJson(
      await json(
        `/api/v1/projects/${source.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      ),
    );
    expect(await listed(target.id, "")).toEqual([open.id, dropped.id]);
    expect(await openCount(target.id)).toBe(1);

    const reopened = await okJson<Task>(
      await reopenTask(asGabriel, dropped.id),
    );
    expect(reopened.statusId).toBe(fallback.id);
    expect(reopened.doneAt).toBeNull();
    expect(await openCount(target.id)).toBe(2);
    expect(await taskActivities(dropped.id, "task.reopened")).toHaveLength(0);
    const updates = await taskActivities(dropped.id, "task.updated");
    expect(updates.at(-1)?.before).toEqual({ statusId: canceled.id });
    expect(updates.at(-1)?.after).toEqual({ statusId: fallback.id });

    // NOTE: reopening an open task is still a no-op.
    const again = await reopenTask(asGabriel, dropped.id);
    expect(again.status).toBe(200);
    expect(await taskActivities(dropped.id, "task.updated")).toHaveLength(
      updates.length,
    );
  });

  test("deleting a project sends its tasks to the trash", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    await okJson(
      await api(`/api/v1/projects/${project.id}`, {
        method: "DELETE",
        headers: asGabriel,
      }),
    );
    expect((await getTask(asGabriel, task.id)).status).toBe(404);
    const row = await prisma.task.findUnique({
      where: { id: BigInt(task.id) },
    });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    expect(await taskActivities(task.id, "task.deleted")).toHaveLength(1);
  });

  // NOTE: the tree menu's "Delete" claims the project is empty from a possibly stale client
  // read; `ifEmpty: true` asks the server to re-check that atomically, right before the delete,
  // instead of cascading the trash to whatever is there now (round 8 review).
  test("deleting with ifEmpty refuses a project a task was added to since it was last read, instead of trashing it", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const res = await json(
      `/api/v1/projects/${project.id}`,
      "DELETE",
      { ifEmpty: true },
      asGabriel,
    );
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe(
      "A task was added to this project since it was last read; refresh and try again",
    );
    expect((await getTask(asGabriel, task.id)).status).toBe(200);
    const row = await prisma.task.findUnique({
      where: { id: BigInt(task.id) },
    });
    expect(row?.deletedAt).toBeNull();
    expect(
      (await api(`/api/v1/projects/${project.id}`, { headers: asGabriel }))
        .status,
    ).toBe(200);

    // NOTE: the same flag succeeds once the project is genuinely empty.
    await okJson(await deleteTask(asGabriel, task.id));
    const cleared = await json(
      `/api/v1/projects/${project.id}`,
      "DELETE",
      { ifEmpty: true },
      asGabriel,
    );
    expect(cleared.status).toBe(200);
  });

  test("an agent creates a task for a person: createdBy is the agent, via API_KEY, and the feed shows task.created and task.assigned; without projectId it lands in the owner's Inbox", async () => {
    const { gabriel, asGabriel, lucas, asLucas } = await people();
    const agent = await agentWithKey(asLucas, "ops-bot");
    const project = await createProject(asGabriel, { title: "Operação" });

    const task = await createTask(agent.headers, {
      title: "revisar contrato",
      projectId: project.id,
      assigneeIds: [gabriel.id.toString()],
    });
    expect(task.createdBy).toMatchObject({
      id: agent.id,
      handle: "ops-bot",
      kind: "AGENT",
    });
    expect(task.createdVia).toBe("API_KEY");
    expect(task.assignees.map((a) => a.handle)).toEqual(["gabriel"]);

    // NOTE: without a project, the task goes to the Inbox of the agent's owner (fazer-ai/projects#80),
    // still authored by the agent; the agent never gets an Inbox of its own.
    const orphan = await createTask(agent.headers, { title: "sem projeto" });
    const ownerInbox = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL", ownerId: lucas.id },
    });
    expect(orphan.projectId).toBe(ownerInbox.id.toString());
    expect(orphan.createdBy?.id).toBe(agent.id);
    expect(orphan.createdVia).toBe("API_KEY");
    expect(
      await prisma.project.count({
        where: { kind: "PERSONAL", ownerId: BigInt(agent.id) },
      }),
    ).toBe(0);
    expect(
      (await api(`/api/v1/tasks/${orphan.id}`, { headers: asLucas })).status,
    ).toBe(200);
    expect(
      (await api(`/api/v1/tasks/${orphan.id}`, { headers: asGabriel })).status,
    ).toBe(404);

    await ageChanges();
    const feed = (await changesFor(asGabriel)).filter(
      (c) => c.entityType === "TASK" && c.entityId === task.id,
    );
    // NOTE: the agent follows what it created and the person follows what they were given
    // (issue #7).
    expect(feed.map((c) => c.action)).toEqual([
      "task.created",
      "task.assigned",
      "subscription.added",
      "subscription.added",
    ]);
    expect(feed[1]?.meta).toEqual({
      userId: gabriel.id.toString(),
      atCreation: true,
    });
    expect(feed.slice(2).map((c) => c.meta)).toEqual([
      { userId: agent.id, reason: "AUTHOR" },
      { userId: gabriel.id.toString(), reason: "ASSIGNEE" },
    ]);
    for (const change of feed) {
      expect(change.actor).toMatchObject({
        id: agent.id,
        handle: "ops-bot",
        kind: "AGENT",
      });
      expect(change.via).toBe("API_KEY");
    }
    expect(feed[0]?.after).toMatchObject({
      title: "revisar contrato",
      projectId: project.id,
      assigneeIds: [gabriel.id.toString()],
    });
  });

  test("a person without projectId lands in their own personal project, which only they see", async () => {
    const { gabriel, asGabriel, asAdmin } = await people();
    const task = await createTask(asGabriel, { title: "capturada" });
    const inbox = await inboxOf(asGabriel);
    expect(task.projectId).toBe(inbox);
    expect(task.project).toEqual({
      id: inbox,
      title: "Pessoal",
      kind: "PERSONAL",
    });
    expect(task.createdBy).toMatchObject({
      id: gabriel.id.toString(),
      handle: "gabriel",
      kind: "HUMAN",
    });
    expect(task.createdVia).toBe("WEB");
    expect((await getTask(asAdmin, task.id)).status).toBe(404);
  });

  test("mentions resolve known handles only, and descriptionText carries no markup", async () => {
    const { lucas, asGabriel } = await people();
    await createHuman({ email: "ex@example.com", handle: "ex" });
    await prisma.user.update({
      where: { handle: "ex" },
      data: { deactivatedAt: new Date() },
    });
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      description:
        "# Pauta\n\nFalar com @lucas, @ex e @ninguem sobre **o contrato** e `a planilha`.\n\n- item",
    });
    expect(task.mentionUserIds).toEqual([lucas.id.toString()]);
    expect(task.descriptionFormat).toBe("MARKDOWN");
    expect(task.description).toContain("**o contrato**");
    const text = task.descriptionText ?? "";
    for (const mark of ["#", "*", "`"]) expect(text).not.toContain(mark);
    expect(text).toContain("o contrato");
    expect(text).toContain("@ninguem");

    const cleared = await okJson<Task>(
      await patchTask(asGabriel, task.id, { description: "sem menção" }),
    );
    expect(cleared.mentionUserIds).toEqual([]);
    const [update] = await taskActivities(task.id, "task.updated");
    expect(update?.after).toMatchObject({ mentionUserIds: [] });
    expect(update?.before).toMatchObject({
      mentionUserIds: [lucas.id.toString()],
    });
  });

  test("statuses: the seed is there, PUT that removes a status in use is a 422 and changes nothing, and a valid replacement applies", async () => {
    const { asGabriel, asAdmin } = await people();
    const seeded = await listStatuses(asGabriel);
    expect(
      seeded.map((s) => ({
        name: s.name,
        category: s.category,
        isDefault: s.isDefault,
      })),
    ).toEqual(SEEDED_STATUSES);
    expect(seeded.map((s) => s.sortOrder)).toEqual(
      [...seeded.map((s) => s.sortOrder)].sort((x, y) => x - y),
    );

    const project = await createProject(asGabriel, { title: "P" });
    const planning = seeded.find((s) => s.name === "Planejando") as Status;
    await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      statusId: planning.id,
    });

    const withoutPlanning = seeded.filter((s) => s.id !== planning.id);
    const refused = await json(
      "/api/v1/statuses",
      "PUT",
      withoutPlanning,
      asAdmin,
    );
    expect(refused.status).toBe(422);
    expect(await listStatuses(asGabriel)).toEqual(seeded);

    expect(
      (await json("/api/v1/statuses", "PUT", withoutPlanning, asGabriel))
        .status,
    ).toBe(403);

    const backlog = seeded.find((s) => s.name === "Backlog") as Status;
    const replaced = await okJson<{ data: Status[] }>(
      await json(
        "/api/v1/statuses",
        "PUT",
        {
          statuses: [
            ...seeded
              .filter((s) => s.id !== backlog.id)
              .map((s) =>
                s.name === "Review" ? { ...s, name: "Revisão" } : s,
              ),
            { name: "Bloqueado", category: "IN_PROGRESS", color: "#FF0000" },
          ],
        },
        asAdmin,
      ),
    );
    expect(replaced.data.map((s) => s.name)).toEqual([
      "A fazer",
      "Planejando",
      "Em progresso",
      "Revisão",
      "Concluído",
      "Cancelado",
      "Bloqueado",
    ]);
    expect(replaced.data.at(-1)?.color).toBe("#ff0000");
    expect(await listStatuses(asGabriel)).toEqual(replaced.data);
    // NOTE: the ids of the statuses that stayed did not change.
    expect(replaced.data.find((s) => s.name === "Revisão")?.id).toBe(
      seeded.find((s) => s.name === "Review")?.id as string,
    );
  });

  // NOTE: Codex r3 on #312. A replaced list reaches every open tab: boards keep the list they read
  // and a task panel takes it from them (fazer-ai/projects#297).
  test("statuses: a replacement publishes statuses.changed once, and a refusal or a replay publishes nothing", async () => {
    const { asGabriel, asAdmin, admin } = await people();
    const seeded = await listStatuses(asGabriel);
    const published: Array<{ topic: string; type: string }> = [];
    setPublisher((topic, data) => {
      published.push({ topic, type: JSON.parse(data).type });
    });
    try {
      const changed = () =>
        published.filter((event) => event.type === "statuses.changed");
      const key = { "idempotency-key": `statuses-${crypto.randomUUID()}` };
      const renamed = seeded.map((s) =>
        s.name === "Review" ? { ...s, name: "Revisão" } : s,
      );
      await okJson(
        await json("/api/v1/statuses", "PUT", renamed, { ...asAdmin, ...key }),
      );
      expect(changed()).toEqual([
        { topic: "org:1:tasks", type: "statuses.changed" },
      ]);
      await okJson(
        await json("/api/v1/statuses", "PUT", renamed, { ...asAdmin, ...key }),
      );
      expect(changed()).toHaveLength(1);
      const noDefault = seeded.map((s) => ({ ...s, isDefault: false }));
      expect(
        (await json("/api/v1/statuses", "PUT", noDefault, asAdmin)).status,
      ).toBe(422);
      expect(
        (await json("/api/v1/statuses", "PUT", renamed, asGabriel)).status,
      ).toBe(403);
      expect(changed()).toHaveLength(1);
      // NOTE: a caller with no transaction of its own (a script) commits and publishes in the service.
      await inOrganization(1n, async () =>
        replaceStatuses(
          await defaultWorkflowId(1n),
          seeded.map((status) => ({ ...status, id: BigInt(status.id) })),
          {
            viewer: {
              userId: admin.id,
              visibleAs: admin.id,
              isAdmin: true,
              orgId: 1n,
            },
            via: "WEB",
            kind: "HUMAN",
            timezone: "UTC",
          },
        ),
      );
      expect(changed()).toHaveLength(2);
    } finally {
      setPublisher(() => undefined);
    }
  });

  // NOTE: Codex r4 on #312. A request whose reservation a retry took over while it ran rolls its
  // replace back and answers with that retry's replay: it committed nothing, so it publishes nothing.
  test("statuses: a replace rolled back by a reservation takeover answers the replay and publishes nothing", async () => {
    const { asGabriel, asAdmin, admin } = await people();
    const seeded = await listStatuses(asGabriel);
    const key = `statuses-${crypto.randomUUID()}`;
    const published: string[] = [];
    setPublisher((_topic, data) => {
      published.push(JSON.parse(data).type);
    });
    const holder = holdTransaction(
      (tx) => tx.$queryRaw`SELECT id FROM task_statuses FOR UPDATE`,
    );
    try {
      await holder.held;
      const renamed = seeded.map((s) =>
        s.name === "Review" ? { ...s, name: "Revisão" } : s,
      );
      const put = json("/api/v1/statuses", "PUT", renamed, {
        ...asAdmin,
        "idempotency-key": key,
      });
      await waitForLockWaiters(1);
      // NOTE: the retry that took the key over and completed while this request waited.
      const reservation = await prisma.idempotencyKey.findUniqueOrThrow({
        where: {
          orgId_principalUserId_key: {
            orgId: 1n,
            principalUserId: admin.id,
            key,
          },
        },
      });
      await prisma.idempotencyKey.delete({ where: { id: reservation.id } });
      await prisma.idempotencyKey.create({
        data: {
          orgId: 1n,
          principalUserId: admin.id,
          key,
          requestHash: reservation.requestHash,
          responseStatus: 200,
          responseBody: encryptJson({ data: seeded }),
          completedAt: new Date(),
          expiresAt: reservation.expiresAt,
        },
      });
      holder.release();
      await holder.done;
      const answer = await put;
      expect(answer.status).toBe(200);
      expect(answer.headers.get("idempotent-replayed")).toBe("true");
      expect(await listStatuses(asGabriel)).toEqual(seeded);
      expect(published).not.toContain("statuses.changed");
    } finally {
      holder.release();
      setPublisher(() => undefined);
    }
  });

  test("statuses: a list without a default, without DONE, with a closing default or with an unknown id is refused", async () => {
    const { asGabriel, asAdmin } = await people();
    const seeded = await listStatuses(asGabriel);
    const put = (body: unknown) =>
      json("/api/v1/statuses", "PUT", body, asAdmin);
    for (const body of [
      seeded.map((s) => ({ ...s, isDefault: false })),
      seeded.filter((s) => s.category !== "DONE"),
      seeded.map((s) => ({ ...s, isDefault: s.category === "DONE" })),
      [...seeded, { ...seeded[0], id: "999999", name: "fantasma" }],
      [...seeded, { ...seeded[0], name: "duplicado" }],
      seeded.map((s, i) => (i < 2 ? { ...s, externalId: "same-ext-id" } : s)),
    ]) {
      expect((await put(body)).status).toBe(422);
    }
    // NOTE: two entries naming the same non-null externalId would never both survive the write
    // (the column is a plain unique index): refused up front, nothing changed.
    expect(await listStatuses(asGabriel)).toEqual(seeded);
    // NOTE: a status in use cannot cross into or out of DONE: its tasks would be done without a
    // doneAt, or open with one.
    const project = await createProject(asGabriel, { title: "P" });
    const review = seeded.find((s) => s.name === "Review") as Status;
    await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      statusId: review.id,
    });
    expect(
      (
        await put(
          seeded.map((s) =>
            s.id === review.id ? { ...s, category: "DONE" } : s,
          ),
        )
      ).status,
    ).toBe(422);
    expect(await listStatuses(asGabriel)).toEqual(seeded);
  });

  // NOTE: `externalId` is a plain unique index, checked per statement, not deferred to commit: two
  // statuses trading values in one PUT (or an earlier entry claiming what a later one is about to
  // release) must never hold both rows pointing at the same value mid-replacement.
  test("statuses: two statuses trading externalId in one PUT does not trip the unique index", async () => {
    const { asAdmin } = await people();
    const seeded = await listStatuses(asAdmin);
    const [a, b] = seeded as [Status, Status];
    const tagged = await okJson<{ data: Status[] }>(
      await json(
        "/api/v1/statuses",
        "PUT",
        seeded.map((s) =>
          s.id === a.id
            ? { ...s, externalId: "ext-a" }
            : s.id === b.id
              ? { ...s, externalId: "ext-b" }
              : s,
        ),
        asAdmin,
      ),
    );
    expect(tagged.data.find((s) => s.id === a.id)?.externalId).toBe("ext-a");
    expect(tagged.data.find((s) => s.id === b.id)?.externalId).toBe("ext-b");

    const swapped = await json(
      "/api/v1/statuses",
      "PUT",
      tagged.data.map((s) =>
        s.id === a.id
          ? { ...s, externalId: "ext-b" }
          : s.id === b.id
            ? { ...s, externalId: "ext-a" }
            : s,
      ),
      asAdmin,
    );
    expect(swapped.status).toBe(200);
    const result = (await swapped.json()) as { data: Status[] };
    expect(result.data.find((s) => s.id === a.id)?.externalId).toBe("ext-b");
    expect(result.data.find((s) => s.id === b.id)?.externalId).toBe("ext-a");
  });

  test("labels: a case-insensitive duplicate is a 409, a rename applies, and deleting one removes it from its tasks", async () => {
    const { asGabriel } = await people();
    const bug = await createLabel(asGabriel, {
      title: "bug",
      color: "#AA0000",
    });
    expect(bug.color).toBe("#aa0000");
    const dup = await json(
      "/api/v1/labels",
      "POST",
      { title: "Bug" },
      asGabriel,
    );
    expect(dup.status).toBe(409);
    const other = await createLabel(asGabriel, { title: "feature" });
    expect(
      (
        await json(
          `/api/v1/labels/${other.id}`,
          "PATCH",
          { title: "BUG" },
          asGabriel,
        )
      ).status,
    ).toBe(409);
    const renamed = await okJson<Label>(
      await json(
        `/api/v1/labels/${other.id}`,
        "PATCH",
        { title: "Feature" },
        asGabriel,
      ),
    );
    expect(renamed.title).toBe("Feature");
    const labels = await okJson<{ data: Label[] }>(
      await api("/api/v1/labels", { headers: asGabriel }),
    );
    expect(labels.data.map((l) => l.title)).toEqual(["bug", "Feature"]);

    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      labelIds: [bug.id, other.id],
    });
    expect(
      await okJson<{ success: boolean }>(
        await api(`/api/v1/labels/${bug.id}`, {
          method: "DELETE",
          headers: asGabriel,
        }),
      ),
    ).toEqual({ success: true });
    expect(ids((await readTask(asGabriel, task.id)).labels)).toEqual([
      other.id,
    ]);
    const [update] = await taskActivities(task.id, "task.updated");
    expect(update?.before).toEqual({ labelIds: [bug.id, other.id] });
    expect(update?.after).toEqual({ labelIds: [other.id] });
    expect(
      (
        await api(`/api/v1/labels/${bug.id}`, {
          method: "DELETE",
          headers: asGabriel,
        })
      ).status,
    ).toBe(404);
  });

  // NOTE: Deleting a label cascades the join row on `task_labels`, but a cascade is not an
  // `update()` Prisma itself builds, so it never advances `updatedAt` on the tagged tasks even
  // though their own labels plainly changed (and their own `task.updated` is recorded for it).
  test("deleting a tagged label advances the tagged tasks' updatedAt", async () => {
    const { asGabriel } = await people();
    const label = await createLabel(asGabriel, { title: "urgente" });
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      labelIds: [label.id],
    });

    await Bun.sleep(5);
    expect(
      (
        await api(`/api/v1/labels/${label.id}`, {
          method: "DELETE",
          headers: asGabriel,
        })
      ).status,
    ).toBe(200);
    const after = await readTask(asGabriel, task.id);
    expect(Date.parse(after.updatedAt)).toBeGreaterThan(
      Date.parse(task.updatedAt),
    );
  });

  test("a task in a private project is a 404 on every route to an outsider and absent from their /changes", async () => {
    const { lucas, asGabriel, asLucas, asAdmin } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const open = await createProject(asLucas, { title: "Aberto" });
    const task = await createTask(asGabriel, {
      title: "sigilo",
      projectId: secret.id,
      assigneeIds: [lucas.id.toString()],
    });

    expect((await getTask(asLucas, task.id)).status).toBe(404);
    expect((await patchTask(asLucas, task.id, { title: "x" })).status).toBe(
      404,
    );
    expect((await completeTask(asLucas, task.id)).status).toBe(404);
    expect((await reopenTask(asLucas, task.id)).status).toBe(404);
    expect((await moveTask(asLucas, task.id, open.id)).status).toBe(404);
    expect((await deleteTask(asLucas, task.id)).status).toBe(404);
    expect((await reorderTasks(asLucas, { ids: [task.id] })).status).toBe(404);
    expect((await listProjectTasks(asLucas, secret.id)).status).toBe(404);
    expect((await readTask(asGabriel, task.id)).title).toBe("sigilo");
    // NOTE: an admin session holds the admin scope and sees every private STANDARD project.
    expect((await getTask(asAdmin, task.id)).status).toBe(200);

    await ageChanges();
    const seen = (await changesFor(asLucas)).filter(
      (c) => c.entityType === "TASK" && c.entityId === task.id,
    );
    expect(seen).toEqual([]);
    const owner = (await changesFor(asGabriel)).filter(
      (c) => c.entityType === "TASK" && c.entityId === task.id,
    );
    expect(owner.map((c) => c.action)).toEqual([
      "task.created",
      "task.assigned",
      "subscription.added",
      "subscription.added",
    ]);
    const filtered = await api("/api/v1/changes?since=0&entityType=TASK", {
      headers: asLucas,
    });
    expect(
      ((await filtered.json()) as { data: Change[] }).data.filter(
        (c) => c.entityId === task.id,
      ),
    ).toEqual([]);
  });

  test("GET /tasks/:id carries the project, the status, assignees, labels, the author and the placeholders of later issues", async () => {
    const { gabriel, lucas, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "Operação" });
    const label = await createLabel(asGabriel, {
      title: "urgente",
      color: "#123456",
    });
    const created = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      description: "texto",
      priority: 5,
      assigneeIds: [lucas.id.toString(), gabriel.id.toString()],
      labelIds: [label.id],
    });
    const task = await readTask(asGabriel, created.id);
    expect(task).toEqual(created);
    expect(task.project).toEqual({
      id: project.id,
      title: "Operação",
      kind: "STANDARD",
    });
    expect(task.status).toMatchObject({ name: "A fazer", category: "TODO" });
    expect(task.assignees).toEqual([
      {
        id: gabriel.id.toString(),
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
        ownerId: null,
        avatarUrl: null,
        owner: null,
      },
      {
        id: lucas.id.toString(),
        handle: "lucas",
        name: "Lucas",
        kind: "HUMAN",
        ownerId: null,
        avatarUrl: null,
        owner: null,
      },
    ]);
    expect(task.labels).toEqual([
      { id: label.id, title: "urgente", color: "#123456" },
    ]);
    expect(task.createdBy).toMatchObject({
      id: gabriel.id.toString(),
      handle: "gabriel",
      kind: "HUMAN",
    });
    expect(task.recurrence).toBeNull();
    expect(task.linksCount).toBe(0);
    expect(task.commentsCount).toBe(0);
    expect(task.priority).toBe(5);
    expect(task.startAt).toBeNull();
    expect(task.dueAt).toBeNull();
    expect(task.allDay).toBe(false);
    expect((await getTask(asGabriel, "999999")).status).toBe(404);
    // NOTE: an id out of range is a 404, whether it is out of range by VALUE (past the signed
    // bigint ceiling, at 19 digits) or by DIGIT COUNT (20 digits): both are equally impossible ids,
    // never a shape-validation 422 (see `shared/ids.ts`'s own note on why `ID_PATTERN` only bounds
    // the shape and `parseId` is what answers the range).
    expect((await getTask(asGabriel, "99999999999999999999")).status).toBe(404);
    expect((await getTask(asGabriel, "9223372036854775808")).status).toBe(404);
  });

  test("the project list paginates in sortOrder, filters by done and answers 404 for an unknown project", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const created: Task[] = [];
    for (const title of ["a", "b", "c", "d", "e"]) {
      created.push(
        await createTask(asGabriel, { title, projectId: project.id }),
      );
    }
    expect(created.map((t) => t.sortOrder)).toEqual([
      1024, 2048, 3072, 4096, 5120,
    ]);
    await okJson(await completeTask(asGabriel, created[1]?.id as string));

    const page = await okJson<{
      data: Task[];
      total: number;
      limit: number;
      offset: number;
    }>(await listProjectTasks(asGabriel, project.id, "?limit=2&offset=1"));
    expect(page.data.map((t) => t.title)).toEqual(["b", "c"]);
    expect(page.total).toBe(5);
    expect(page.limit).toBe(2);
    expect(page.offset).toBe(1);

    const open = await okJson<{ data: Task[]; total: number }>(
      await listProjectTasks(asGabriel, project.id, "?done=false"),
    );
    expect(open.data.map((t) => t.title)).toEqual(["a", "c", "d", "e"]);
    expect(open.total).toBe(4);
    const done = await okJson<{ data: Task[]; total: number }>(
      await listProjectTasks(asGabriel, project.id, "?done=true"),
    );
    expect(done.data.map((t) => t.title)).toEqual(["b"]);
    expect((await listProjectTasks(asGabriel, "999999")).status).toBe(404);
    expect(
      (await listProjectTasks(asGabriel, project.id, "?limit=1.5")).status,
    ).toBe(422);
    expect(
      (await listProjectTasks(asGabriel, project.id, "?limit=201")).status,
    ).toBe(422);
  });

  test("the same Idempotency-Key creates one task and replays the response", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const headers = { ...asGabriel, "Idempotency-Key": "task-1" };
    const body = { title: "uma vez", projectId: project.id };
    const first = await json("/api/v1/tasks", "POST", body, headers);
    const second = await json("/api/v1/tasks", "POST", body, headers);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(await first.json());
    expect(await prisma.task.count()).toBe(1);
    const different = await json(
      "/api/v1/tasks",
      "POST",
      { ...body, title: "outra" },
      headers,
    );
    expect(different.status).toBe(422);
    expect(different.headers.get("idempotency-key-unused")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1366. The mark says nothing was saved under the key, so it goes only on the
  // refusal that comes after the key is looked up.
  test("a create refused by a rule says its key is unused, and one refused by the schema does not", async () => {
    const { asGabriel } = await people();
    const headers = { ...asGabriel, "Idempotency-Key": "task-refused" };
    const post = (body: object) => json("/api/v1/tasks", "POST", body, headers);

    const schema = await post({ title: "" });
    expect(schema.status).toBe(422);
    expect(schema.headers.get("idempotency-key-unused")).toBeNull();

    const rule = await post({ title: "uma", statusId: "999999999" });
    expect(rule.status).toBe(422);
    expect(rule.headers.get("idempotency-key-unused")).toBe("true");
    expect(await prisma.task.count()).toBe(0);

    expect((await post({ title: "uma" })).status).toBe(201);
  });

  test("an Idempotency-Key replay is reauthorized for the credential asking now, not the one that recorded it", async () => {
    const { asGabriel, asAdmin } = await people();
    // NOTE: the first call is made with the admin's key that holds `admin`, the replay with a
    // narrower key of the SAME agent, so the ledger's `principalUserId` matches (fazer-ai/projects#80:
    // a person has no key of their own, and their session is a different principal from their agent).
    const full = await adminKeyOf(asAdmin);
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    const open = await createProject(asAdmin, { title: "Aberto" });
    const mine = await createTask(asAdmin, {
      title: "do admin",
      projectId: open.id,
    });
    // NOTE: a narrower key of the SAME person, so the ledger's `principalUserId` matches and only
    // the reauthorization stands between the recorded response and this key.
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const cases: Array<[string, string, unknown]> = [
      [`/api/v1/tasks/${hidden.id}`, "PATCH", { title: "pelo admin" }],
      [`/api/v1/tasks/${mine.id}/move`, "POST", { projectId: secret.id }],
      ["/api/v1/tasks", "POST", { title: "nova", projectId: secret.id }],
    ];
    for (const [index, [path, method, body]] of cases.entries()) {
      const key = `replay-scope-${index}`;
      const first = await json(path, method, body, {
        ...full,
        "Idempotency-Key": key,
      });
      expect(first.status).toBeLessThan(300);
      const replay = await json(path, method, body, {
        ...narrow,
        "Idempotency-Key": key,
      });
      expect(replay.status).toBe(404);
      expect(replay.headers.get("idempotent-replayed")).not.toBe("true");
    }

    // NOTE: DELETE has no `reauthorize` step (its own body, `{ success: true }`, carries nothing
    // visibility-dependent to recompute, the one exception noted on `taskWrite`), so
    // `authorizeTasks`'s own prepare-time check is the ONLY thing stopping a narrower replaying
    // credential from deleting a task it cannot currently see.
    const deleteKey = "replay-scope-delete";
    expect(
      (
        await api(`/api/v1/tasks/${hidden.id}`, {
          method: "DELETE",
          headers: { ...full, "Idempotency-Key": deleteKey },
        })
      ).status,
    ).toBe(200);
    const deleteReplay = await api(`/api/v1/tasks/${hidden.id}`, {
      method: "DELETE",
      headers: { ...narrow, "Idempotency-Key": deleteKey },
    });
    expect(deleteReplay.status).toBe(404);
    expect(deleteReplay.headers.get("idempotent-replayed")).not.toBe("true");
  });

  // NOTE: `authorizeTasks` only reauthorizes the task's OWN current visibility, which a task moved
  // to a public project always passes; that is not enough on its own, since the cached body embeds
  // `project { id, title }` computed for the credential that ran the ORIGINAL request. A replay has
  // to rebuild that embedded field for the credential asking now too, the same way a project PATCH
  // already recomputes its own cached body (see `reauthorizedDetail`/`reauthorizedTask`).
  test("a task moved to a different project after the original write does not leak the old project's title on replay", async () => {
    const { asLucas, asAdmin } = await people();
    // NOTE: the first call is made with the admin's key that holds `admin`, the replay with a
    // narrower key of the SAME agent, so the ledger's `principalUserId` matches (fazer-ai/projects#80:
    // a person has no key of their own, and their session is a different principal from their agent).
    const full = await adminKeyOf(asAdmin);
    const secret = await createProject(asLucas, {
      title: "Segredo do Lucas",
      isPrivate: true,
    });
    const open = await createProject(asAdmin, { title: "Aberto" });
    const task = await createTask(asLucas, {
      title: "tarefa",
      projectId: secret.id,
    });
    // NOTE: a narrower key of the SAME admin, with no admin scope and no membership in `secret`.
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const key = "move-then-replay";
    const first = await okJson<Task>(
      await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { title: "editada" },
        { ...full, "Idempotency-Key": key },
      ),
    );
    expect(first.project.title).toBe("Segredo do Lucas");

    await okJson(
      await json(
        `/api/v1/tasks/${task.id}/move`,
        "POST",
        { projectId: open.id },
        asAdmin,
      ),
    );

    const replay = await json(
      `/api/v1/tasks/${task.id}`,
      "PATCH",
      { title: "editada" },
      {
        ...narrow,
        "Idempotency-Key": key,
      },
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const body = (await replay.json()) as Task;
    expect(body.project.title).toBe("Aberto");
    expect(body.project.id).toBe(open.id);
  });

  test("a replay reauthorizes the tasks a task's own `links` embed, not only the task the path names", async () => {
    // NOTE: the path's own id (`pub`) stays visible to `narrow` on the replay, so `authorizeTasks`
    // does not catch this by itself: the leak is in the CACHED body, whose `links` were computed
    // for the admin session that first ran the write, back when it could still see `hidden`.
    const { asGabriel, asAdmin } = await people();
    // NOTE: the first call is made with the admin's key that holds `admin`, the replay with a
    // narrower key of the SAME agent, so the ledger's `principalUserId` matches (fazer-ai/projects#80:
    // a person has no key of their own, and their session is a different principal from their agent).
    const full = await adminKeyOf(asAdmin);
    const open = await createProject(asAdmin, { title: "Aberto" });
    const pub = await createTask(asAdmin, {
      title: "publica",
      projectId: open.id,
    });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    expect(
      (
        await postLink(asAdmin, pub.id, {
          toTaskId: hidden.id,
          kind: "RELATED",
        })
      ).status,
    ).toBe(201);

    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const key = "replay-embedded-links";
    const first = await okJson<
      Task & { links: Array<{ task: { id: string } }> }
    >(
      await json(
        `/api/v1/tasks/${pub.id}`,
        "PATCH",
        { title: "editada" },
        { ...full, "Idempotency-Key": key },
      ),
    );
    expect(first.links.map((link) => link.task.id)).toContain(hidden.id);
    expect(first.linksCount).toBe(1);

    const replay = await json(
      `/api/v1/tasks/${pub.id}`,
      "PATCH",
      { title: "editada" },
      { ...narrow, "Idempotency-Key": key },
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const replayed = (await replay.json()) as typeof first;
    expect(replayed.links).toEqual([]);
    expect(replayed.linksCount).toBe(0);

    // NOTE: a fresh read (no ledger involved) already filters correctly; the bug was specific to
    // the cached replay path.
    const read = await okJson<typeof first>(await getTask(narrow, pub.id));
    expect(read.links).toEqual([]);
  });

  test("a replay reauthorizes links embedded inside a wrapped response too: complete's `{ task }` and reorder's `{ data }`", async () => {
    // NOTE: the P1 fix above only recognized a task detail at the TOP of the body; `complete`
    // wraps it as `{ task, rolled }` and `reorder` as `{ data: [...] }`, so both bypassed it. Same
    // leak, same setup, two more shapes.
    type TaskWithLinks = Task & { links: Array<{ task: { id: string } }> };
    const { asGabriel, asAdmin } = await people();
    // NOTE: the first call is made with the admin's key that holds `admin`, the replay with a
    // narrower key of the SAME agent, so the ledger's `principalUserId` matches (fazer-ai/projects#80:
    // a person has no key of their own, and their session is a different principal from their agent).
    const full = await adminKeyOf(asAdmin);
    const open = await createProject(asAdmin, { title: "Aberto" });
    const forComplete = await createTask(asAdmin, {
      title: "a completar",
      projectId: open.id,
    });
    const forReorder = await createTask(asAdmin, {
      title: "a reordenar",
      projectId: open.id,
    });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asGabriel, {
      title: "privada",
      projectId: secret.id,
    });
    for (const id of [forComplete.id, forReorder.id]) {
      expect(
        (await postLink(asAdmin, id, { toTaskId: hidden.id, kind: "RELATED" }))
          .status,
      ).toBe(201);
    }
    const narrow = withBearer(
      (
        await createKeyByCookie(asAdmin.Cookie as string, {
          name: "sem-admin-wrapped",
          scopes: ["read", "write"],
        })
      ).token,
    );

    const completeKey = "replay-complete-links";
    const completed = await okJson<{ task: TaskWithLinks; rolled: null }>(
      await json(
        `/api/v1/tasks/${forComplete.id}/complete`,
        "POST",
        {},
        { ...full, "Idempotency-Key": completeKey },
      ),
    );
    expect(completed.task.links.map((link) => link.task.id)).toContain(
      hidden.id,
    );
    const completeReplay = await json(
      `/api/v1/tasks/${forComplete.id}/complete`,
      "POST",
      {},
      { ...narrow, "Idempotency-Key": completeKey },
    );
    expect(completeReplay.status).toBe(200);
    expect(completeReplay.headers.get("idempotent-replayed")).toBe("true");
    const completeBody = (await completeReplay.json()) as typeof completed;
    expect(completeBody.task.links).toEqual([]);
    expect(completeBody.task.linksCount).toBe(0);

    const reorderKey = "replay-reorder-links";
    const reordered = await okJson<{ data: TaskWithLinks[] }>(
      await json(
        "/api/v1/tasks/reorder",
        "POST",
        { ids: [forReorder.id] },
        { ...full, "Idempotency-Key": reorderKey },
      ),
    );
    expect(reordered.data[0]?.links.map((link) => link.task.id)).toContain(
      hidden.id,
    );
    const reorderReplay = await json(
      "/api/v1/tasks/reorder",
      "POST",
      { ids: [forReorder.id] },
      { ...narrow, "Idempotency-Key": reorderKey },
    );
    expect(reorderReplay.status).toBe(200);
    expect(reorderReplay.headers.get("idempotent-replayed")).toBe("true");
    const reorderBody = (await reorderReplay.json()) as typeof reordered;
    expect(reorderBody.data[0]?.links).toEqual([]);
    expect(reorderBody.data[0]?.linksCount).toBe(0);
  });

  test("the service's own visibility checks refuse an invisible task or destination, independent of the route's reauthorization", async () => {
    // NOTE: called on the SERVICE directly, bypassing `authorizeTasks` and `authorizeDestination`,
    // which otherwise refuse the same ids first and would make a removed check here invisible to a
    // test that only goes through HTTP. The check inside the transaction is the one that holds when
    // a project turns private between the two.
    const service = await import("@/api/features/tasks/tasks/tasks.service");
    const { asGabriel, asLucas, gabriel } = await people();
    const secret = await createProject(asLucas, {
      title: "Segredo",
      isPrivate: true,
    });
    const hidden = await createTask(asLucas, {
      title: "dele",
      projectId: secret.id,
    });
    const mine = await createProject(asGabriel, { title: "Meu" });
    const own = await createTask(asGabriel, {
      title: "minha",
      projectId: mine.id,
    });
    const actor = {
      viewer: {
        userId: gabriel.id,
        visibleAs: gabriel.id,
        isAdmin: false,
        orgId: 1n,
      },
      via: "WEB" as const,
      kind: "HUMAN" as const,
      timezone: "America/Sao_Paulo",
    };
    const hiddenId = BigInt(hidden.id);
    const refusals: Array<[string, () => Promise<unknown>]> = [
      [
        "create",
        () =>
          service.createTask(
            { title: "x", projectId: BigInt(secret.id) },
            actor,
          ),
      ],
      [
        "move",
        () => service.moveTask(BigInt(own.id), BigInt(secret.id), actor),
      ],
      ["update", () => service.updateTask(hiddenId, { title: "y" }, actor)],
      ["complete", () => service.completeTask(hiddenId, {}, actor)],
      ["reopen", () => service.reopenTask(hiddenId, actor)],
      ["reorder", () => service.reorderTasks([hiddenId], undefined, actor)],
      ["delete", () => service.deleteTask(hiddenId, actor)],
    ];
    for (const [name, call] of refusals) {
      const error = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect([name, error instanceof service.TaskNotFoundError]).toEqual([
        name,
        true,
      ]);
    }
    expect((await readTask(asLucas, hidden.id)).title).toBe("dele");
  });

  test("the replay of a DELETE still answers the 200 it recorded, although the task is in the trash", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const headers = { ...asGabriel, "Idempotency-Key": "delete-1" };
    const first = await api(`/api/v1/tasks/${task.id}`, {
      method: "DELETE",
      headers,
    });
    expect(first.status).toBe(200);
    const replay = await api(`/api/v1/tasks/${task.id}`, {
      method: "DELETE",
      headers,
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect((await deleteTask(asGabriel, task.id)).status).toBe(404);
  });

  test("a sortOrder at the 32-bit ceiling is reindexed instead of overflowing a create, a move or a merge", async () => {
    const { asGabriel } = await people();
    const target = await createProject(asGabriel, { title: "Destino" });
    const pushed = await createTask(asGabriel, {
      title: "no teto",
      projectId: target.id,
    });
    const pushToCeiling = (sortOrder = 2147483647) =>
      prisma.$executeRaw`UPDATE "tasks" SET "sort_order" = ${sortOrder} WHERE "id" = ${BigInt(pushed.id)}`;

    await pushToCeiling();
    const created = await createTask(asGabriel, {
      title: "criada",
      projectId: target.id,
    });
    expect(created.sortOrder).toBe(2048);
    expect((await readTask(asGabriel, pushed.id)).sortOrder).toBe(1024);

    const elsewhere = await createProject(asGabriel, { title: "Outro" });
    const moving = await createTask(asGabriel, {
      title: "movida",
      projectId: elsewhere.id,
    });
    await pushToCeiling();
    const moved = await okJson<Task>(
      await moveTask(asGabriel, moving.id, target.id),
    );
    expect(moved.sortOrder).toBe(3072);
    expect((await readTask(asGabriel, created.id)).sortOrder).toBe(1024);
    expect((await readTask(asGabriel, pushed.id)).sortOrder).toBe(2048);

    const source = await createProject(asGabriel, { title: "Origem" });
    const merged = await createTask(asGabriel, {
      title: "da origem",
      projectId: source.id,
    });
    const second = await createTask(asGabriel, {
      title: "também da origem",
      projectId: source.id,
    });
    // NOTE: room for exactly one more step, and the merge carries two: the room is reserved for
    // the whole batch, not for its first task.
    await pushToCeiling(2147483647 - 1024);
    await okJson(
      await json(
        `/api/v1/projects/${source.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      ),
    );
    const order = await okJson<{ data: Task[] }>(
      await listProjectTasks(asGabriel, target.id),
    );
    expect(order.data.map((task) => [task.id, task.sortOrder])).toEqual([
      [created.id, 1024],
      [moving.id, 2048],
      [pushed.id, 3072],
      [merged.id, 4096],
      [second.id, 5120],
    ]);
  });

  test("a PATCH waits for a row lock and describes its change from the state the holder committed", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "original",
      projectId: project.id,
    });
    const id = BigInt(task.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
      await tx.task.update({ where: { id }, data: { title: "do holder" } });
    });
    await holderHasLock;
    const patch = patchTask(asGabriel, task.id, { title: "do patch" });
    await waitForLockWaiter();
    release();
    await holder;
    const patched = await okJson<Task>(await patch);
    expect(patched.title).toBe("do patch");
    const [update] = await taskActivities(task.id, "task.updated");
    expect(update?.before).toEqual({ title: "do holder" });
    expect(update?.after).toEqual({ title: "do patch" });
  });

  test("a reorder waits for every task of the project, not only the ones it lists", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const a = await createTask(asGabriel, {
      title: "a",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, {
      title: "b",
      projectId: project.id,
    });
    const c = await createTask(asGabriel, {
      title: "c",
      projectId: project.id,
    });
    const other = BigInt(c.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: the holder takes c, which the reorder neither lists nor has to renumber, and moves it
    // to the top. A reorder that locked only what it writes would plan against the stale order and
    // never wait; one that locks the project waits, then plans against the committed one.
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${other} FOR UPDATE`;
      locked();
      await held;
      await tx.task.update({ where: { id: other }, data: { sortOrder: 1 } });
    });
    await holderHasLock;
    const reorder = reorderTasks(asGabriel, { ids: [b.id, a.id] });
    await waitForLockWaiter(5_000);
    release();
    await holder;
    await okJson(await reorder);
    const list = await okJson<{ data: Task[] }>(
      await listProjectTasks(asGabriel, project.id),
    );
    expect(list.data.map((t) => t.title)).toEqual(["c", "b", "a"]);
  });

  test("a complete waits for the row lock and does not complete a task that was completed meanwhile", async () => {
    const { lucas, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const done = await statusNamed(asGabriel, "Concluído");
    const id = BigInt(task.id);
    const doneAt = new Date("2026-09-01T12:00:00Z");

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      locked();
      await held;
      await tx.task.update({
        where: { id },
        data: { doneAt, doneById: lucas.id, statusId: BigInt(done.id) },
      });
    });
    await holderHasLock;
    const complete = completeTask(asGabriel, task.id);
    await waitForLockWaiter();
    release();
    await holder;
    const result = await okJson<{ task: Task }>(await complete);
    expect(new Date(result.task.doneAt as string)).toEqual(doneAt);
    expect(result.task.doneById).toBe(lucas.id.toString());
    expect(await taskActivities(task.id, "task.completed")).toHaveLength(0);
  });

  test("a create locks the status it selects, so a concurrent PUT /statuses that turns it into DONE is either fully seen or fully missed, never half", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const seeded = await listStatuses(asGabriel);
    const planning = seeded.find((s) => s.name === "Planejando") as Status;
    const planningId = BigInt(planning.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: Mirrors `replaceStatuses`'s own opening lock (the whole table, `FOR UPDATE`), then
    // promotes the unused "Planejando" status to DONE, exactly the case in the finding: a status
    // read as TODO by an in-flight create that turns DONE before the create's insert commits.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "task_statuses" ORDER BY "id" FOR UPDATE`;
        locked();
        await held;
        await tx.taskStatus.update({
          where: { id: planningId },
          data: { category: "DONE" },
        });
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const creating = createTask(asGabriel, {
      title: "born under the wire",
      projectId: project.id,
      statusId: planning.id,
    });
    await waitForLockWaiter();
    release();
    await holder;
    const created = await creating;
    // NOTE: the create's own insert waited on the status row lock, so it only ever sees the
    // COMMITTED category: never the DONE row with a null `doneAt` the finding described.
    expect(created.status.category).toBe("DONE");
    expect(created.doneAt).not.toBeNull();
    expect(created.doneById).toBe(gabriel.id.toString());
  });

  test("a complete locks the DONE status it targets, so one that stops being DONE mid-flight aborts instead of landing a task with a mismatched category", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
    });
    const seeded = await listStatuses(asGabriel);
    const done = seeded.find((s) => s.name === "Concluído") as Status;
    const doneId = BigInt(done.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: "Concluído" is not in use by any task yet, so demoting it is a legal `replaceStatuses`
    // outcome as long as some other status stays DONE, which the created row here stands in for.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "task_statuses" ORDER BY "id" FOR UPDATE`;
        locked();
        await held;
        await tx.taskStatus.update({
          where: { id: doneId },
          data: { category: "CANCELED" },
        });
        await tx.taskStatus.create({
          data: {
            orgId: 1n,
            workflowId: await defaultWorkflowId(1n, tx),
            name: "Feito",
            category: "DONE",
            sortOrder: 99999,
            isDefault: false,
          },
        });
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const completing = completeTask(asGabriel, task.id);
    await waitForLockWaiter();
    release();
    await holder;
    const response = await completing;
    // NOTE: the lock forces `firstDoneStatus` to re-check "Concluído" against the committed row: it
    // no longer matches `category = 'DONE'`, so the read comes back empty and the whole completion
    // aborts. Without the lock, the stale read would have written `doneAt` alongside a status the
    // database had already moved out of DONE.
    expect(response.status).toBeGreaterThanOrEqual(500);
    const untouched = await readTask(asGabriel, task.id);
    expect(untouched.doneAt).toBeNull();
    expect(untouched.statusId).toBe(task.statusId);
  });

  test("a merge's `task.moved` is recorded after the merge's own blocking operations, so it never gets stranded behind a faster concurrent write", async () => {
    const { asGabriel } = await people();
    const source = await createProject(asGabriel, { title: "Source" });
    const target = await createProject(asGabriel, { title: "Target" });
    const control = await createProject(asGabriel, { title: "Control" });
    const child = await createProject(asGabriel, {
      title: "Child",
      parentId: source.id,
    });
    const task = await createTask(asGabriel, {
      title: "carried by the merge",
      projectId: source.id,
    });
    const childId = BigInt(child.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: Same lock the merge's own children query takes (`FOR UPDATE` on the source's children),
    // so the merge reaches `moveAllFromProject` and then blocks right after it, exactly the window
    // the finding described.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${childId} FOR UPDATE`;
        locked();
        await held;
        await tx.project.update({
          where: { id: childId },
          data: { sortOrder: 9999 },
        });
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const merge = json(
      `/api/v1/projects/${source.id}/merge`,
      "POST",
      { intoId: target.id },
      asGabriel,
    );
    await waitForLockWaiter();
    // NOTE: While the merge sits blocked, an unrelated write commits immediately and, being
    // unrelated, always lands a HIGHER activity id than whatever the merge has already written by
    // this point. A poller that reads once the visibility window has passed and advances its
    // cursor past this id represents the worst case for the merge's own activities.
    const quick = await json(
      `/api/v1/projects/${control.id}`,
      "PATCH",
      { title: "quick" },
      asGabriel,
    );
    expect(quick.status).toBe(200);
    // NOTE: no `settleChanges()` here: the request already returned, so its transaction has already
    // committed and its activity row already exists. Waiting for the feed's own visibility window
    // to pass would only matter for a query THROUGH `/api/v1/changes`, and this reads the row
    // straight from the table instead.
    const quickActivity = await prisma.activity.findFirst({
      where: {
        entityType: "PROJECT",
        entityId: BigInt(control.id),
        action: "project.updated",
      },
      orderBy: { id: "desc" },
    });
    if (!quickActivity) throw new Error("the quick patch recorded nothing");

    release();
    await holder;
    expect((await merge).status).toBe(200);

    // NOTE: the race really happened: `task.moved` was written at or after the quick patch, never
    // before it, so its id sorts after the cursor a poller would already have advanced past. This
    // reads the table directly rather than through `/api/v1/changes`, so the assertion needs no
    // real-time wait for the feed's own visibility window (`CHANGES_VISIBILITY_DELAY_MS`, exercised
    // on its own in `activity.test.ts`) and stays ordered purely by the lock signal above, not by
    // time: the OLD version of this test called `settleChanges()` twice (4.4s of real sleep against a 5s
    // default test timeout) and failed under load with nothing actually wrong, because the machine
    // was too busy to finish within that margin, not because the race it exists to catch happened.
    const race = await prisma.activity.findMany({
      where: {
        OR: [
          { id: quickActivity.id },
          {
            entityType: "TASK",
            entityId: BigInt(task.id),
            action: "task.moved",
          },
        ],
      },
      orderBy: { id: "asc" },
    });
    expect(race.map((row) => row.action)).toEqual([
      "project.updated",
      "task.moved",
    ]);
  });

  test("a reopen locks the default status it targets, so one that turns DONE mid-flight keeps doneAt instead of clearing it", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const seeded = await listStatuses(asGabriel);
    const done = seeded.find((s) => s.name === "Concluído") as Status;
    const defaultStatusRow = seeded.find((s) => s.isDefault) as Status;
    const task = await createTask(asGabriel, {
      title: "t",
      projectId: project.id,
      statusId: done.id,
    });
    expect(task.doneAt).not.toBeNull();
    const defaultId = BigInt(defaultStatusRow.id);

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: "A fazer" stays the default throughout (only its category changes), so unlike the
    // `firstDoneStatus` case above this is never a disappearing candidate: `defaultStatus`'s lock
    // simply hands back the row's committed category.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "task_statuses" ORDER BY "id" FOR UPDATE`;
        locked();
        await held;
        await tx.taskStatus.update({
          where: { id: defaultId },
          data: { category: "DONE" },
        });
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const reopening = reopenTask(asGabriel, task.id);
    await waitForLockWaiter();
    release();
    await holder;
    const reopened = await okJson<Task>(await reopening);
    // NOTE: the lock forces `defaultStatus` to hand back "A fazer" already DONE, so `statusMove`
    // takes the plain "changed" branch and leaves `doneAt` alone; a stale read would have taken the
    // "reopened" branch and cleared it under a status the database had already moved into DONE.
    expect(reopened.status.category).toBe("DONE");
    expect(reopened.doneAt).not.toBeNull();
  });

  test("a create's sortOrder reservation waits for an in-flight reorder, so the new task lands after the reorder's own writes, never between two of them", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    await createTask(asGabriel, { title: "a", projectId: project.id });
    await createTask(asGabriel, { title: "b", projectId: project.id });
    const c = await createTask(asGabriel, {
      title: "c",
      projectId: project.id,
    });
    const projectId = BigInt(project.id);
    const cId = BigInt(c.id);
    // NOTE: what a reorder that puts "c" last would leave behind: a sortOrder well past every
    // task's current one.
    const reorderedSortOrder = 5120;

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: Takes the SAME per-project advisory lock `reserveSortOrders` and `reorderTasks` take
    // (see the NOTE on `lockTaskOrder`), then writes a new highest sortOrder, standing in for a
    // reorder that just moved "c" to the end.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${-projectId}::bigint)`;
        locked();
        await held;
        await tx.task.update({
          where: { id: cId },
          data: { sortOrder: reorderedSortOrder },
        });
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const creating = createTask(asGabriel, {
      title: "d, appended while the reorder is in flight",
      projectId: project.id,
    });
    await waitForLockWaiter();
    release();
    await holder;
    const created = await creating;
    // NOTE: a stale, unlocked read of the old maximum (3072, "c"'s sortOrder before the reorder)
    // would have reserved 4096, landing "d" BEFORE the reordered "c" instead of after it.
    expect(created.sortOrder).toBeGreaterThan(reorderedSortOrder);

    const list = await okJson<{ data: Task[] }>(
      await listProjectTasks(asGabriel, project.id),
    );
    expect(list.data.map((t) => t.title)).toEqual([
      "a",
      "b",
      "c",
      "d, appended while the reorder is in flight",
    ]);
  });

  test("a reorder's own lock waits for an in-flight sortOrder reservation, so it plans against the appended task too", async () => {
    const { gabriel, asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    await createTask(asGabriel, { title: "a", projectId: project.id });
    const b = await createTask(asGabriel, {
      title: "b",
      projectId: project.id,
    });
    const c = await createTask(asGabriel, {
      title: "c",
      projectId: project.id,
    });
    const projectId = BigInt(project.id);
    const defaultStatusId = BigInt(
      (await listStatuses(asGabriel)).find((s) => s.isDefault)?.id as string,
    );

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: Same per-project advisory lock `reorderTasks` takes, standing in for a concurrent
    // create's `reserveSortOrders` in flight when this reorder starts.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${-projectId}::bigint)`;
        locked();
        await held;
        await tx.task.create({
          data: {
            orgId: 1n,
            projectId,
            statusId: defaultStatusId,
            title: "d, appended while the reorder is in flight",
            timezone: "UTC",
            sortOrder: 4096,
            createdById: gabriel.id,
            createdVia: "WEB",
          },
        });
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const reordering = reorderTasks(asGabriel, { ids: [c.id, b.id] });
    await waitForLockWaiter();
    release();
    await holder;
    await okJson(await reordering);

    // NOTE: without `reorderTasks`'s own lock, its preimage read (`all`) could run before "d"
    // commits and plan the reorder as if it did not exist; with it, "d" is always part of what the
    // reorder saw and never ends up inside the [c, b] block it moved.
    const list = await okJson<{ data: Task[] }>(
      await listProjectTasks(asGabriel, project.id),
    );
    const titles = list.data.map((t) => t.title);
    const cIndex = titles.indexOf("c");
    const bIndex = titles.indexOf("b");
    const dIndex = titles.indexOf("d, appended while the reorder is in flight");
    expect(dIndex).toBeGreaterThanOrEqual(0);
    expect(dIndex < cIndex || dIndex > bIndex).toBe(true);
  });

  test("a create's Inbox activity is recorded after the create's own status lock, so it never gets stranded behind a faster concurrent write", async () => {
    const { gabriel, asGabriel, asLucas } = await people();

    let locked!: () => void;
    const holderHasLock = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // NOTE: Mirrors `replaceStatuses`'s own opening lock (the whole table, `FOR UPDATE`): a create
    // with no project reaches `ensureInbox` first (which itself takes no lock this holder would
    // block), then blocks on `defaultStatus`'s share-locked read, exactly where the finding placed
    // the race.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "task_statuses" ORDER BY "id" FOR UPDATE`;
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await holderHasLock;
    const creating = createTask(asGabriel, { title: "primeira tarefa" });
    await waitForLockWaiter();
    // NOTE: while the create sits blocked, an unrelated write commits immediately and, being
    // unrelated, always lands a HIGHER activity id than the Inbox's `project.created`, already
    // written (but not yet committed) by this point. A label, not a project: a project takes the
    // organization's number counter, which the blocked create holds until it commits
    // (fazer-ai/projects#647, docs/organizations.md section 4.1), so it would wait too.
    const control = await createLabel(asLucas, { title: "Control" });
    await ageChanges();
    const controlActivity = await prisma.activity.findFirst({
      where: {
        entityType: "LABEL",
        entityId: BigInt(control.id),
        action: "label.created",
      },
      orderBy: { id: "desc" },
    });
    if (!controlActivity)
      throw new Error("the control project recorded nothing");
    const cursor = controlActivity.id.toString();

    release();
    await holder;
    const created = await creating;

    await ageChanges();
    // NOTE: the race really happened: the Inbox's `project.created` was written at or after the
    // control project's, never before it, so its id sorts after the cursor a poller would already
    // have advanced past.
    const race = await prisma.activity.findMany({
      where: {
        OR: [
          { id: controlActivity.id },
          {
            entityType: "PROJECT",
            entityId: BigInt(created.projectId),
            action: "project.created",
          },
        ],
      },
      orderBy: { id: "asc" },
    });
    expect(race.map((row) => row.entityType)).toEqual(["LABEL", "PROJECT"]);

    const feed = (await changesFor(asGabriel, cursor)).filter(
      (ch) =>
        ch.entityType === "PROJECT" &&
        ch.entityId === created.projectId &&
        ch.action === "project.created",
    );
    expect(feed.length).toBe(1);
    expect(feed[0]?.actor?.id).toBe(gabriel.id.toString());
  });
});
