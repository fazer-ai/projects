import { describe, expect, test } from "bun:test";
import {
  isProjectAdmin,
  MembersConflictError,
  nextSortOrder,
  normalizeColor,
  planSiblingOrder,
  resolveMembers,
  SORT_STEP,
  sortOrderAt,
} from "@/api/features/tasks/projects/projects.rules";

describe("sort order", () => {
  test("a new sibling goes 1024 after the last one, and the first one starts at 1024", () => {
    expect(SORT_STEP).toBe(1024);
    expect(nextSortOrder(null)).toBe(1024);
    expect(nextSortOrder(1024)).toBe(2048);
    expect(nextSortOrder(-5)).toBe(1019);
  });

  test("positions are reindexed with the same step, starting at one step", () => {
    expect([0, 1, 2].map(sortOrderAt)).toEqual([1024, 2048, 3072]);
  });

  test("a move before a sibling takes that sibling's place", () => {
    expect(planSiblingOrder([1n, 2n, 3n], 9n, 2n)).toEqual([1n, 9n, 2n, 3n]);
    expect(planSiblingOrder([1n, 2n, 3n], 9n, 1n)).toEqual([9n, 1n, 2n, 3n]);
  });

  test("without beforeId the project goes last", () => {
    expect(planSiblingOrder([1n, 2n], 9n, null)).toEqual([1n, 2n, 9n]);
    expect(planSiblingOrder([], 9n, null)).toEqual([9n]);
  });

  test("the moved project is never counted twice when it already sits among the siblings", () => {
    expect(planSiblingOrder([1n, 9n, 2n], 9n, 1n)).toEqual([9n, 1n, 2n]);
    expect(planSiblingOrder([9n, 1n, 2n], 9n, null)).toEqual([1n, 2n, 9n]);
  });

  test("a beforeId that is not a sibling is refused, and so is the project itself", () => {
    expect(planSiblingOrder([1n, 2n], 9n, 7n)).toBeNull();
    expect(planSiblingOrder([1n, 2n, 9n], 9n, 9n)).toBeNull();
  });
});

describe("resolveMembers", () => {
  test("memberIds replaces the set, and reports who came and who went", () => {
    expect(resolveMembers({ current: [1n, 2n], memberIds: [2n, 3n] })).toEqual({
      next: [2n, 3n],
      added: [3n],
      removed: [1n],
    });
  });

  test("add and remove are applied to the current set, duplicates collapse", () => {
    expect(
      resolveMembers({
        current: [1n, 2n],
        addMemberIds: [3n, 3n, 1n],
        removeMemberIds: [2n],
      }),
    ).toEqual({ next: [1n, 3n], added: [3n], removed: [2n] });
  });

  test("an omitted list changes nothing", () => {
    expect(resolveMembers({ current: [2n, 1n] })).toEqual({
      next: [1n, 2n],
      added: [],
      removed: [],
    });
  });

  test("the author of a change to private is always enrolled, even when the patch removes them", () => {
    expect(
      resolveMembers({ current: [], enroll: 5n, removeMemberIds: [5n] }),
    ).toEqual({ next: [5n], added: [5n], removed: [] });
    expect(resolveMembers({ current: [5n], enroll: 5n })).toEqual({
      next: [5n],
      added: [],
      removed: [],
    });
  });

  test("memberIds together with add or remove is ambiguous", () => {
    expect(() =>
      resolveMembers({ current: [], memberIds: [1n], addMemberIds: [2n] }),
    ).toThrow(MembersConflictError);
    expect(() =>
      resolveMembers({ current: [], memberIds: [1n], removeMemberIds: [2n] }),
    ).toThrow(MembersConflictError);
  });

  test("the same user added and removed in one patch is ambiguous", () => {
    expect(() =>
      resolveMembers({
        current: [],
        addMemberIds: [1n],
        removeMemberIds: [1n],
      }),
    ).toThrow(MembersConflictError);
  });
});

describe("normalizeColor", () => {
  test("stores a hex color in lowercase", () => {
    expect(normalizeColor("#FF00aa")).toBe("#ff00aa");
  });
});

describe("isProjectAdmin", () => {
  test("is the admin SCOPE, not the role: an admin's narrowed key does not see every private project", () => {
    expect(isProjectAdmin(["read", "write", "admin"])).toBe(true);
    expect(isProjectAdmin(["read", "write"])).toBe(false);
    expect(isProjectAdmin(["admin"])).toBe(true);
  });
});
