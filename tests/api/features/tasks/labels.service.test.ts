import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockActivityCreate,
  mockActivityCreateMany,
  mockLabelCreate,
  mockLabelDelete,
  mockLabelFindFirst,
  mockQueryRaw,
  mockTaskFindMany,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { createLabel, deleteLabel, LabelTitleTakenError } = await import(
  "@/api/features/tasks/labels/labels.service"
);

const actor = {
  viewer: { userId: 7n, visibleAs: 7n, isAdmin: false, orgId: 1n },
  via: "WEB" as const,
  kind: "HUMAN" as const,
  timezone: "America/Sao_Paulo",
};

const sqlOf = (call: unknown[] | undefined) =>
  ((call?.[0] as TemplateStringsArray | undefined) ?? [])
    .join("?")
    .replace(/\s+/g, " ");

beforeEach(() => {
  resetPrismaMocks();
});

describe("createLabel", () => {
  test("the duplicate pre-check compares lowercased titles, never with a LIKE", async () => {
    mockQueryRaw.mockResolvedValueOnce([{ id: 3n }] as never);
    await expect(createLabel({ title: "Bug" }, actor)).rejects.toBeInstanceOf(
      LabelTitleTakenError,
    );
    const sql = sqlOf(mockQueryRaw.mock.calls[0]);
    expect(sql).toContain(`WHERE "org_id" = ? AND lower("title") = lower(?)`);
    expect(sql).not.toContain("LIKE");
    expect(mockLabelCreate).not.toHaveBeenCalled();
  });

  test("a creation that loses the race past the pre-check is still a 409, answered by the unique index", async () => {
    mockQueryRaw.mockResolvedValueOnce([] as never);
    mockLabelCreate.mockRejectedValueOnce(
      Object.assign(new Error("unique"), { code: "P2002" }),
    );
    await expect(createLabel({ title: "Bug" }, actor)).rejects.toBeInstanceOf(
      LabelTitleTakenError,
    );
    expect(mockActivityCreate).not.toHaveBeenCalled();
  });

  test("a new label is recorded on itself, with its title and lowercase color", async () => {
    mockQueryRaw.mockResolvedValueOnce([] as never);
    mockLabelCreate.mockResolvedValueOnce({
      id: 5n,
      title: "Bug",
      color: "#aa0000",
    });
    expect(
      await createLabel({ title: " Bug ", color: "#AA0000" }, actor),
    ).toEqual({
      id: "5",
      title: "Bug",
      color: "#aa0000",
    });
    const created = mockLabelCreate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(created.data).toEqual({
      title: "Bug",
      color: "#aa0000",
      orgId: 1n,
    });
    const activity = mockActivityCreate.mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(activity.data).toMatchObject({
      entityType: "LABEL",
      entityId: 5n,
      orgId: 1n,
      actorId: 7n,
      action: "label.created",
      after: { title: "Bug", color: "#aa0000" },
    });
  });
});

describe("deleteLabel", () => {
  // NOTE: A label removed from many tasks at once used to record each `task.updated` with its own
  // `recordActivity` call, then a final `label.deleted` with another: the first of those held its
  // row uncommitted for the whole loop, the same class of bug documented on `recordActivities`.
  // This pins the fix at the call-shape level: one `createMany`, never `create` in a loop.
  test("removing a tagged label batches every task.updated and the label.deleted into one insert", async () => {
    mockQueryRaw.mockResolvedValue([] as never);
    mockLabelFindFirst.mockResolvedValueOnce({
      id: 3n,
      title: "urgente",
      color: "#ff0000",
    });
    mockTaskFindMany.mockResolvedValueOnce([
      {
        id: 10n,
        projectId: 1n,
        labels: [{ labelId: 3n }, { labelId: 4n }],
      },
      {
        id: 11n,
        projectId: 1n,
        labels: [{ labelId: 3n }],
      },
    ] as never);
    mockLabelDelete.mockResolvedValueOnce({ id: 3n });

    await deleteLabel(3n, actor);

    expect(mockActivityCreate).not.toHaveBeenCalled();
    expect(mockActivityCreateMany).toHaveBeenCalledTimes(1);
    const batch = mockActivityCreateMany.mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(batch.data).toHaveLength(3);
    expect(batch.data.slice(0, 2)).toEqual([
      expect.objectContaining({
        entityType: "TASK",
        entityId: 10n,
        action: "task.updated",
      }),
      expect.objectContaining({
        entityType: "TASK",
        entityId: 11n,
        action: "task.updated",
      }),
    ]);
    expect(batch.data[2]).toEqual(
      expect.objectContaining({
        entityType: "LABEL",
        entityId: 3n,
        action: "label.deleted",
      }),
    );
  });
});
