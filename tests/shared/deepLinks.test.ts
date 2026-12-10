import { describe, expect, test } from "bun:test";
import { notificationFragment, parseFragment } from "@/shared/deepLinks";

// NOTE: fazer-ai/projects#340. The table of the issue, one row per case: where each notification
// lands inside its task or project, and what the panel reads back from the address.

describe("notificationFragment", () => {
  const review = (event: string, commentId?: string) => ({
    review: { event },
    ...(commentId ? { commentId } : {}),
  });
  test.each([
    ["a mention in a comment", "mention", "TASK", { commentId: "41" }, "c-41"],
    ["a comment", "comment", "TASK", { commentId: "41" }, "c-41"],
    ["a mention in the description", "mention", "TASK", {}, "descricao"],
    ["a review requested", "review", "TASK", review("requested"), "revisao"],
    ["a review nudged", "review", "TASK", review("nudged"), "revisao"],
    [
      "a reminder to the approver",
      "review",
      "TASK",
      review("reminder"),
      "revisao",
    ],
    [
      "changes requested",
      "review",
      "TASK",
      review("changes_requested", "52"),
      "c-52",
    ],
    ["an approval", "review", "TASK", review("approved"), "revisao"],
    ["a cancellation", "review", "TASK", review("canceled"), "revisao"],
    ["a stalled request", "review", "TASK", review("stalled"), "revisao"],
    ["an assignment", "assignment", "TASK", {}, null],
    ["an agent's task", "agent_created", "TASK", {}, null],
    ["a due reminder", "reminder", "TASK", {}, null],
    ["a comment on a project", "comment", "PROJECT", { commentId: "7" }, "c-7"],
    ["a mention on a project", "mention", "PROJECT", { commentId: "7" }, "c-7"],
  ] as const)("%s", (_case, kind, entityType, payload, expected) => {
    expect(
      notificationFragment(
        kind,
        entityType,
        payload as Record<string, unknown>,
      ),
    ).toBe(expected);
  });

  test("a comment id that is not one, or a project with nothing to point at, lands at the top", () => {
    expect(notificationFragment("comment", "TASK", { commentId: "x" })).toBe(
      null,
    );
    expect(notificationFragment("comment", "TASK", { commentId: 41 })).toBe(
      null,
    );
    expect(notificationFragment("mention", "PROJECT", {})).toBe(null);
    expect(notificationFragment("review", "PROJECT", review("requested"))).toBe(
      null,
    );
    expect(notificationFragment("comment", null, { commentId: "41" })).toBe(
      null,
    );
  });
});

describe("parseFragment", () => {
  test("reads the three places, says nothing without a fragment, and refuses anything else", () => {
    expect(parseFragment("#c-41")).toEqual({
      kind: "comment",
      commentId: "41",
    });
    expect(parseFragment("descricao")).toEqual({ kind: "description" });
    expect(parseFragment("#revisao")).toEqual({ kind: "review" });
    expect(parseFragment("#comentarios")).toEqual({ kind: "comments" });
    expect(parseFragment("")).toBeUndefined();
    expect(parseFragment("#")).toBeUndefined();
    for (const invalid of [
      "#c-",
      "#c-abc",
      "#c-0",
      "#c-41x",
      "#xyz",
      "#C-41",
    ]) {
      expect(parseFragment(invalid)).toBeNull();
    }
  });
});
