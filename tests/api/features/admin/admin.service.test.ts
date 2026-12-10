import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockCount,
  mockFindMany,
  mockQueryRaw,
  mockUpdate,
  mockUser,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { getAdminStats, getUsers, updateUserRole } = await import(
  "@/api/features/admin/admin.service"
);

// NOTE: The legacy admin surface manages HUMAN accounts. Agents live under /api/v1/admin/agents;
// letting them through here would list rows with no email and, worse, let `updateUserRole` hand an
// agent's keys the `admin` scope by a side door.
describe("admin.service is humans-only", () => {
  beforeEach(() => {
    resetPrismaMocks();
  });

  test("getUsers filters by kind HUMAN, with and without a search", async () => {
    mockCount.mockImplementation(() => Promise.resolve(45));
    await getUsers();
    const first = mockFindMany.mock.calls[0]?.[0] as {
      where: unknown;
      skip: number;
      take: number;
    };
    expect(first.where).toEqual({ kind: "HUMAN" });
    const firstCount = mockCount.mock.calls[0]?.[0] as { where: unknown };
    expect(firstCount.where).toEqual(first.where);

    await getUsers({ page: 2, search: "ana" });
    const second = mockFindMany.mock.calls[1]?.[0] as {
      where: unknown;
      skip: number;
      take: number;
    };
    expect(second.where).toEqual({
      kind: "HUMAN",
      email: { contains: "ana", mode: "insensitive" },
    });
    expect([second.skip, second.take]).toEqual([20, 20]);
  });

  test("getAdminStats counts humans and human admins", async () => {
    await getAdminStats();
    const wheres = mockCount.mock.calls.map(
      (c) => (c[0] as { where: unknown }).where,
    );
    expect(wheres).toEqual([
      { kind: "HUMAN" },
      { kind: "HUMAN", role: "ADMIN" },
    ]);
  });

  test("updateUserRole only ever matches a human row", async () => {
    mockUpdate.mockResolvedValueOnce({ ...mockUser, role: "ADMIN" });
    // NOTE: fazer-ai/projects#1032. The promotion reads the address's proof first.
    mockQueryRaw.mockResolvedValueOnce([{ verified: true }] as never);
    await updateUserRole(BigInt(7), "ADMIN");
    const call = mockUpdate.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
    };
    expect(call.where).toEqual({ id: BigInt(7), kind: "HUMAN" });
  });
});
