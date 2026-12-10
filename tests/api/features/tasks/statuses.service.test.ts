import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockActivityCreate,
  mockActivityCreateMany,
  mockQueryRaw,
  mockTaskGroupBy,
  mockTaskStatusCreate,
  mockTaskStatusFindMany,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { replaceStatuses } = await import(
  "@/api/features/tasks/statuses/statuses.service"
);

const actor = {
  viewer: { userId: 7n, visibleAs: 7n, isAdmin: false, orgId: 1n },
  via: "WEB" as const,
  kind: "HUMAN" as const,
  timezone: "America/Sao_Paulo",
};

beforeEach(() => {
  resetPrismaMocks();
});

describe("replaceStatuses", () => {
  // NOTE: A replace that both drops an unused status and creates a new one used to record each
  // change with its own `recordActivity` call, the same class of bug documented on
  // `recordActivities`. This pins the fix: one `createMany` batch, never `create` in a loop.
  test("removing one status and creating another batches both activities into one insert", async () => {
    mockQueryRaw.mockResolvedValueOnce([] as never); // FOR UPDATE lock on task_statuses
    mockTaskStatusFindMany.mockResolvedValueOnce([
      {
        id: 1n,
        workflowId: 1n,
        name: "A fazer",
        category: "TODO",
        color: null,
        sortOrder: 1024,
        isDefault: true,
        externalId: null,
      },
    ] as never);
    mockTaskGroupBy.mockResolvedValueOnce([] as never); // statusesInUse: nothing in use
    mockTaskStatusCreate
      .mockResolvedValueOnce({ id: 2n })
      .mockResolvedValueOnce({ id: 3n });

    await replaceStatuses(
      1n,
      [
        { name: "Novo", category: "TODO", color: null, isDefault: true },
        { name: "Feito", category: "DONE", color: null },
      ],
      actor,
    );

    expect(mockActivityCreate).not.toHaveBeenCalled();
    expect(mockActivityCreateMany).toHaveBeenCalledTimes(1);
    const batch = mockActivityCreateMany.mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };
    expect(batch.data).toEqual([
      expect.objectContaining({ action: "status.deleted", entityId: 1n }),
      expect.objectContaining({ action: "status.created", entityId: 2n }),
      expect.objectContaining({ action: "status.created" }),
    ]);
  });
});
