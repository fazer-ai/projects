import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockActivityCreate,
  mockActivityCreateMany,
  mockCount,
  mockProjectFindFirst,
  mockQueryRaw,
  mockTaskAssigneeCreateMany,
  mockTaskAssigneeDeleteMany,
  mockTaskCount,
  mockTaskFindFirst,
  mockTaskFindMany,
  mockTaskFindUnique,
  mockTaskUpdate,
  mockTaskUpdateMany,
  prismaMock,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { deleteAllFromProject, listProjectTasks, reorderTasks, updateTask } =
  await import("@/api/features/tasks/tasks/tasks.service");
const { visibleWhere } = await import(
  "@/api/features/tasks/projects/projects.service"
);

const viewer = { userId: 7n, visibleAs: 7n, isAdmin: false, orgId: 1n };
const actor = {
  viewer,
  via: "WEB" as const,
  kind: "HUMAN" as const,
  timezone: "America/Sao_Paulo",
};

// NOTE: A minimal row shaped like `TASK_SELECT`'s payload, enough for `serializeTask` to run
// without throwing. Individual tests override only the fields their scenario cares about.
function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1n,
    number: 1n,
    projectId: 1n,
    project: { id: 1n, number: 1n, title: "Projeto" },
    statusId: 1n,
    status: {
      id: 1n,
      workflowId: 1n,
      name: "A fazer",
      category: "OPEN",
      color: null,
    },
    title: "tarefa",
    description: null,
    descriptionFormat: "MARKDOWN",
    descriptionText: null,
    mentionUserIds: [],
    priority: 0,
    startAt: null,
    dueAt: null,
    allDay: false,
    timezone: "America/Sao_Paulo",
    doneAt: null,
    doneById: null,
    sortOrder: 1024,
    createdById: 7n,
    createdBy: { id: 7n, handle: "gabriel", kind: "HUMAN" },
    createdVia: "WEB",
    assignees: [],
    labels: [],
    waits: [],
    externalSource: null,
    externalId: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    ...overrides,
  };
}

beforeEach(() => {
  resetPrismaMocks();
});

describe("listProjectTasks", () => {
  // NOTE: The project's existence/visibility is checked once, in its own round trip, before this
  // query runs. A project made private, or a viewer dropped from its members, in the gap between
  // that check and this one is not covered by it: nothing here holds the project row still across
  // the two statements. The query that actually returns rows has to restate the SAME predicate and
  // have it evaluated fresh, not lean on a check already a round trip stale. This is the class
  // fixed on `taskVisibleWhere`'s own callers (`getTask`, `reorderTasks`) but was missing here.
  test("the count and the page both restate the viewer's own project visibility", async () => {
    mockProjectFindFirst.mockResolvedValueOnce({ id: 1n });
    mockTaskCount.mockResolvedValueOnce(0);
    mockTaskFindMany.mockResolvedValueOnce([]);

    await listProjectTasks(viewer, 1n, { limit: 20, offset: 0 });

    const countArgs = mockTaskCount.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
    };
    const findManyArgs = mockTaskFindMany.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
    };
    expect(countArgs.where.project).toEqual(visibleWhere(viewer));
    expect(findManyArgs.where.project).toEqual(visibleWhere(viewer));
  });

  test("an invisible project answers null without ever querying its tasks", async () => {
    mockProjectFindFirst.mockResolvedValueOnce(null);

    const result = await listProjectTasks(viewer, 1n, {
      limit: 20,
      offset: 0,
    });

    expect(result).toBeNull();
    expect(mockTaskCount).not.toHaveBeenCalled();
    expect(mockTaskFindMany).not.toHaveBeenCalled();
  });
});

describe("deleteAllFromProject", () => {
  // NOTE: A project with many tasks used to record each `task.deleted` with its own
  // `recordActivity` call, holding the first row uncommitted for the whole loop, the same class of
  // bug documented on `recordActivities`. This pins the fix at the call-shape level.
  test("trashing many tasks at once batches every task.deleted into one insert", async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { id: 10n },
      { id: 11n },
      { id: 12n },
    ] as never);
    mockTaskUpdateMany.mockResolvedValueOnce({ count: 3 });

    const count = await deleteAllFromProject(1n, {
      orgId: 1n,
      tx: prismaMock as never,
      actorId: 7n,
      actorVia: "WEB",
    });

    expect(count).toBe(3);
    expect(mockActivityCreate).not.toHaveBeenCalled();
    expect(mockActivityCreateMany).toHaveBeenCalledTimes(1);
    const batch = mockActivityCreateMany.mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(batch.data.map((row) => row.entityId)).toEqual([10n, 11n, 12n]);
    expect(batch.data.every((row) => row.action === "task.deleted")).toBe(true);
  });

  test("an empty project records nothing", async () => {
    mockQueryRaw.mockResolvedValueOnce([]);

    const count = await deleteAllFromProject(1n, {
      orgId: 1n,
      tx: prismaMock as never,
      actorId: 7n,
      actorVia: "WEB",
    });

    expect(count).toBe(0);
    expect(mockTaskUpdateMany).not.toHaveBeenCalled();
    expect(mockActivityCreateMany).not.toHaveBeenCalled();
  });
});

describe("updateTask assignments", () => {
  // NOTE: A PATCH assigning and unassigning several people at once used to record each
  // `task.assigned`/`task.unassigned` with its own `recordActivity` call, the same class of bug.
  // This pins the fix: one `createMany` batch, never `create` in a loop, regardless of how many
  // assignees changed.
  test("adding and removing assignees in one PATCH batches every activity into one insert", async () => {
    const row = taskRow({ assignees: [{ user: { id: 9n } }] });
    mockTaskFindFirst.mockResolvedValueOnce(row as never);
    mockCount.mockResolvedValueOnce(1); // requireActiveUsers([8n])
    mockCount.mockResolvedValueOnce(1); // ... and a member of the organization
    mockTaskFindUnique.mockResolvedValueOnce(row as never); // readTask

    await updateTask(
      1n,
      { addAssigneeIds: [8n], removeAssigneeIds: [9n] },
      actor,
    );

    expect(mockActivityCreateMany).toHaveBeenCalledTimes(1);
    const batch = mockActivityCreateMany.mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(batch.data.filter((row) => row.action !== "task.updated")).toEqual([
      expect.objectContaining({
        action: "task.assigned",
        meta: { userId: "8" },
      }),
      expect.objectContaining({
        action: "task.unassigned",
        meta: { userId: "9" },
      }),
    ]);
    // NOTE: the task's own `task.updated` (the assigneeIds diff) is recorded on its own, and lands in
    // the same insert: a task write holds its activities back until its reminders are re-planned,
    // then inserts them in one batch (`activitiesLast`, Codex r18 on #92).
    expect(
      batch.data.filter((row) => row.action === "task.updated"),
    ).toHaveLength(1);
    expect(mockActivityCreate).not.toHaveBeenCalled();
    expect(mockTaskAssigneeDeleteMany).toHaveBeenCalledTimes(1);
    expect(mockTaskAssigneeCreateMany).toHaveBeenCalledTimes(1);
  });
});

describe("reorderTasks", () => {
  // NOTE: A reorder that also drops several tasks onto a new status used to record each moved
  // task's `task.updated`/`task.completed`/`task.reopened` with its own `recordActivity` call, then
  // a final `task.reordered` with another: the same class of bug documented on `recordActivities`.
  test("a reorder with a status change batches every task's activity and the reorder marker into one insert", async () => {
    const seen = [
      { id: 1n, projectId: 1n },
      { id: 2n, projectId: 1n },
    ];
    mockTaskFindMany
      .mockResolvedValueOnce(seen as never) // seen (id/projectId only, now)
      .mockResolvedValueOnce(seen as never) // locked (re-read under the locks)
      .mockResolvedValueOnce([
        { id: 1n, sortOrder: 1024 },
        { id: 2n, sortOrder: 2048 },
      ] as never) // all, for planReorder
      .mockResolvedValueOnce([
        { id: 1n, statusId: 1n, doneAt: null, doneById: null },
        { id: 2n, statusId: 1n, doneAt: null, doneById: null },
      ] as never) // statusId/doneAt rows for the status move
      .mockResolvedValueOnce([
        taskRow({ id: 1n }),
        taskRow({ id: 2n }),
      ] as never); // final TASK_SELECT rows
    // NOTE: `listed()` now pairs its visibility-filtered `findMany` with one `datesAndRollSeqFor`
    // raw query (dates/rollSeq read atomically, see its own NOTE in tasks.service.ts), so each of
    // the two `listed()` calls below consumes one extra `$queryRaw` slot; neither task here is
    // recurring, so both come back empty.
    mockQueryRaw
      .mockResolvedValueOnce([] as never) // datesAndRollSeqFor(seen)
      .mockResolvedValueOnce([] as never) // FOR SHARE lock on the project
      .mockResolvedValueOnce([] as never) // FOR SHARE lock on the workflow's statuses
      .mockResolvedValueOnce([] as never) // FOR UPDATE lock on the project's tasks
      .mockResolvedValueOnce([] as never) // datesAndRollSeqFor(locked)
      .mockResolvedValueOnce([
        {
          id: 99n,
          name: "Em andamento",
          category: "TODO",
          color: null,
          workflowId: 1n,
        },
      ] as never); // requireStatus(99n)

    await reorderTasks([2n, 1n], 99n, actor);

    expect(mockActivityCreate).not.toHaveBeenCalled();
    expect(mockActivityCreateMany).toHaveBeenCalledTimes(1);
    const batch = mockActivityCreateMany.mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(
      batch.data.filter((row) => row.action === "task.updated"),
    ).toHaveLength(2);
    expect(
      batch.data.filter((row) => row.action === "task.reordered"),
    ).toHaveLength(1);
    expect(mockTaskUpdate).toHaveBeenCalledTimes(2);
  });
});
