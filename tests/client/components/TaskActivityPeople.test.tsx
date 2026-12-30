import { describe, expect, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { useDescribeActivity } from "@/client/components/tasks/TaskActivityFeed";
import { MeContext } from "@/client/contexts/MeContext";
import type { TaskActivity } from "@/client/lib/tasks";
import ptBR from "@/client/locales/pt-BR.json";

const BRUNO = { handle: "bruno", name: "Bruno" };

function said(
  action: string,
  meta: Record<string, unknown>,
  actorId: string | null = "1",
): string {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MeContext.Provider
      value={{
        me: { user: { id: "9", handle: "ana", timezone: "UTC" } } as never,
        timezone: "UTC",
        refresh: async () => {},
      }}
    >
      {children}
    </MeContext.Provider>
  );
  const describeActivity = renderHook(() => useDescribeActivity("UTC"), {
    wrapper,
  }).result.current;
  return describeActivity({
    action,
    meta,
    actor: actorId === null ? null : { id: actorId, handle: "ana" },
    before: null,
    after: null,
  } as unknown as TaskActivity);
}

// NOTE: fazer-ai/projects#1636.
describe("the Activity tab says who", () => {
  test.each([
    [
      "task.assigned",
      { userId: "2", person: BRUNO },
      "assigned the task to Bruno",
    ],
    [
      "task.unassigned",
      { userId: "2", person: BRUNO },
      "removed Bruno from the assignees",
    ],
    ["task.assigned", { userId: "1", person: BRUNO }, "took the task"],
    ["task.unassigned", { userId: "1", person: BRUNO }, "left the assignees"],
    ["review.requested", { person: BRUNO }, "asked Bruno for a review"],
    ["review.nudged", { person: BRUNO }, "nudged Bruno about the review"],
    [
      "review.reminded",
      { event: "reminder", person: BRUNO },
      "reminded Bruno of the review request",
    ],
    [
      "task.assigned",
      { userId: "2", person: { handle: "bruno", name: null } },
      "assigned the task to @bruno",
    ],
  ])("%s %j", (action, meta, expected) => {
    expect(said(action, meta)).toBe(expected);
  });

  test("nobody named keeps the neutral words", () => {
    for (const person of [null, undefined]) {
      expect(said("task.assigned", { userId: "2", person })).toBe(
        "assigned someone",
      );
      expect(said("task.unassigned", { userId: "2", person })).toBe(
        "removed an assignee",
      );
      expect(said("review.requested", { person })).toBe("asked for a review");
      expect(said("review.nudged", { person })).toBe("nudged the approver");
      expect(said("review.reminded", { event: "reminder", person })).toBe(
        "reminded the approver of the review request",
      );
      expect(said("subscription.added", { userId: "2", person })).toBe(
        "added someone as a follower",
      );
    }
  });

  // NOTE: fazer-ai/projects#1648. An erased person and their agent are one row, "Conta excluída", so the
  // same id on both sides does not say that one took the task for themselves.
  test("an erased account assigning an erased account keeps the neutral words", () => {
    expect(said("task.assigned", { userId: "1", person: null })).toBe(
      "assigned someone",
    );
    expect(said("task.unassigned", { userId: "1", person: null })).toBe(
      "removed an assignee",
    );
  });

  test("a change by the system is never read as done to themselves", () => {
    expect(said("task.assigned", { userId: "2", person: BRUNO }, null)).toBe(
      "assigned the task to Bruno",
    );
    expect(said("task.assigned", { person: BRUNO }, null)).toBe(
      "assigned the task to Bruno",
    );
  });

  test("every one is written in Portuguese with the name in it", () => {
    const texts = ptBR.task.activity as unknown as Record<string, string>;
    for (const key of [
      "assignedTo",
      "unassignedFrom",
      "reviewRequestedOf",
      "reviewNudgedPerson",
      "reviewRemindedPerson",
    ])
      expect(texts[key]).toContain("{{name}}");
    expect(texts.assignedSelf).toBe("assumiu a tarefa");
    expect(texts.unassignedSelf).toBe("saiu dos responsáveis");
  });
});
