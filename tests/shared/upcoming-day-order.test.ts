import { describe, expect, test } from "bun:test";
import { upcomingDayOrder } from "@/shared/view-filters";

// NOTE: fazer-ai/projects#434, Codex r86 on #438. A day of Upcoming read offline may hold a task
// created there, under its temporary id, next to the server's.
describe("upcomingDayOrder", () => {
  const task = (id: string) => ({
    id,
    reason: "due" as const,
    dueAt: "2026-10-18T12:00:00.000Z",
    startAt: null,
  });

  test("a task created offline goes after the server's on the same day, without throwing", () => {
    const day = [task("offline-b"), task("20"), task("offline-a"), task("3")];
    expect(day.sort(upcomingDayOrder).map((t) => t.id)).toEqual([
      "3",
      "20",
      "offline-a",
      "offline-b",
    ]);
  });
});
