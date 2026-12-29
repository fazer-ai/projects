/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, render, screen } from "@testing-library/react";
import { TaskActivityFeed } from "@/client/components/tasks/TaskActivityFeed";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { installFakeApi } from "../utils/fakeApi";
import { holdMidday } from "../utils/middayClock";

holdMidday();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const row = (id: string, action: string, after: unknown, meta: unknown) => ({
  id,
  at: "2026-12-01T12:00:00.000Z",
  actor: { id: "1", handle: "ana", name: "Ana", kind: "HUMAN" },
  via: "WEB",
  action,
  before: null,
  after,
  meta,
});

// NOTE: fazer-ai/projects#1636.
test("a change of the assignees alone is told by its people, not by a second line about the field", async () => {
  const bruno = { userId: "2", person: { handle: "bruno", name: "Bruno" } };
  const data = [
    row("5", "task.updated", { title: "x", assigneeIds: ["1", "2"] }, null),
    row("4", "task.updated", { assigneeIds: ["2"], later: 1 }, null),
    row("3", "task.updated", {}, null),
    row("2", "task.assigned", null, bruno),
    row("1", "task.updated", { assigneeIds: ["2"] }, null),
  ];
  restore = installFakeApi({
    "GET /api/v1/tasks/:id/activity": () => ({
      data,
      total: data.length,
      limit: 50,
      offset: 0,
    }),
  }).restore;
  render(
    <MeContext.Provider
      value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
    >
      <TooltipPrimitive.Provider>
        <TasksLiveProvider enabled={false}>
          <TaskActivityFeed taskId="1" taskTimezone="UTC" />
        </TasksLiveProvider>
      </TooltipPrimitive.Provider>
    </MeContext.Provider>,
  );
  await screen.findByText(/assigned the task to Bruno/);
  const said = screen
    .getAllByRole("listitem")
    .map((item) => item.textContent ?? "");
  expect(said).toHaveLength(4);
  expect(said[0]).toContain("changed title, assignees");
  expect(said[1]).toContain("changed assignees");
  expect(said[2]).toContain("changed the task");
  expect(said[3]).toContain("assigned the task to Bruno");
});
