/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { TaskFollowers } from "@/client/components/tasks/TaskFollowers";
import { MeContext } from "@/client/contexts/MeContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { useResource } from "@/client/hooks/useResource";
import { tick } from "@/client/lib/taskParts";
import { type Follower, fetchTask } from "@/client/lib/tasks";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#736. The task panel says who follows the task, lists them with why, and adds
// or removes anyone.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const ME = { user: { id: "1", handle: "lucas", name: "Lucas" } } as never;

function follower(
  id: string,
  handle: string,
  name: string | null,
  reasons: Follower["reasons"] = ["MANUAL"],
): Follower {
  return {
    user: { id, handle, name, kind: "HUMAN", avatarUrl: null, owner: null },
    reason: reasons.at(-1) as Follower["reason"],
    reasons,
    createdAt: "2026-12-01T12:00:00.000Z",
  };
}
const ANA = follower("2", "ana", "Ana", ["AUTHOR", "COMMENTER"]);
const LUCAS = follower("1", "lucas", "Lucas");

// NOTE: the panel's part in it: the list comes with the task, read again on its live rounds.
function Panel() {
  const read = useResource(async () => {
    const asOf = tick();
    return { task: await fetchTask("12"), asOf };
  }, []);
  useTasksLive(read.reload, { detailOf: "12" });
  return read.data ? (
    <TaskFollowers
      taskId="12"
      followers={read.data.task.followers}
      asOf={read.data.asOf}
    />
  ) : null;
}

function mount(
  initial: Follower[],
  refuse?: (call: FakeCall) => unknown,
  answer?: () => unknown,
): {
  calls: () => string[];
  reads: (path: string) => number;
  list: { now: Follower[] };
  sockets: Sockets;
} {
  const list = { now: initial };
  const people = [LUCAS, ANA, follower("3", "bia", null)];
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/tasks/:id": () =>
      answer ? answer() : makeTask({ id: "12", followers: list.now }),
    "GET /api/v1/tasks/:id/subscribers/candidates": (call) => ({
      data:
        call.query.get("kind") === "AGENT"
          ? []
          : people.map(({ user }) => ({ ...user, email: null })),
      total: people.length,
      limit: 50,
      offset: 0,
    }),
    "PUT /api/v1/tasks/:id/subscribers/:userId": (call) => {
      if (refuse) return refuse(call);
      const added = people.find(({ user }) =>
        call.path.endsWith(`/${user.id}`),
      ) as Follower;
      list.now = [...list.now, added];
      return added;
    },
    "DELETE /api/v1/tasks/:id/subscribers/:userId": (call) => {
      if (refuse) return refuse(call);
      list.now = list.now.filter(
        ({ user }) => !call.path.endsWith(`/${user.id}`),
      );
      return { success: true };
    },
  });
  restore = api.restore;
  const sockets = fakeSockets();
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={sockets.factory}>
              <Panel />
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
  return {
    calls: () =>
      api.calls
        .filter((call) => call.method !== "GET")
        .map((call) => `${call.method} ${call.path}`),
    reads: (path: string) =>
      api.calls.filter((call) => call.method === "GET" && call.path === path)
        .length,
    list,
    sockets,
  };
}
type Sockets = ReturnType<typeof fakeSockets>;

const line = (text: string) => screen.findByRole("button", { name: text });
const rows = () =>
  within(screen.getByRole("region", { name: "Followers" })).queryAllByRole(
    "listitem",
  );

describe("who follows the task", () => {
  test("one closed line says how many, and opens into who and why, in the order they came", async () => {
    mount([ANA, LUCAS]);
    const summary = await line("2 people follow this task");
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(rows()).toHaveLength(0);
    fireEvent.click(summary);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(rows().map((row) => row.textContent)).toEqual([
      expect.stringMatching(/Ana@ana · created the task, commented$/),
      expect.stringMatching(/Lucas@lucas · added manually$/),
    ]);
  });

  test("the reader follows and stops with one button, with the list closed", async () => {
    const { calls } = mount([ANA]);
    await line("1 person follows this task");
    fireEvent.click(await line("Follow"));
    await line("2 people follow this task");
    fireEvent.click(await line("Stop following"));
    await line("1 person follows this task");
    await line("Follow");
    expect(calls()).toEqual([
      "PUT /api/v1/tasks/12/subscribers/1",
      "DELETE /api/v1/tasks/12/subscribers/1",
    ]);
  });

  test("anyone is removed from the list and added from the picker, which marks who is on it", async () => {
    const { calls } = mount([ANA, LUCAS]);
    fireEvent.click(await line("2 people follow this task"));
    fireEvent.click(await line("Remove Ana from the followers"));
    await waitFor(() => expect(rows()).toHaveLength(1));
    fireEvent.click(await line("Add person"));
    const options = within(await screen.findByRole("listbox"));
    const bia = await options.findByRole("option", { name: /bia/ });
    expect(bia.getAttribute("aria-selected")).toBe("false");
    expect(
      options
        .getByRole("option", { name: /Lucas/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
    fireEvent.click(bia);
    await waitFor(() => expect(bia.getAttribute("aria-selected")).toBe("true"));
    expect(calls()).toEqual([
      "DELETE /api/v1/tasks/12/subscribers/2",
      "PUT /api/v1/tasks/12/subscribers/3",
    ]);
  });

  test("a refusal goes to the toast and the list stays as the server has it", async () => {
    mount([ANA], () =>
      reply(404, {
        error: "This person was not found or cannot see the task",
      }),
    );
    fireEvent.click(await line("1 person follows this task"));
    fireEvent.click(await line("Remove Ana from the followers"));
    await screen.findByText("This person was not found or cannot see the task");
    expect(rows()).toHaveLength(1);
    const button = (await line(
      "Remove Ana from the followers",
    )) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
  });

  test("a change made elsewhere reaches the list without a round of every view, and nobody left says so", async () => {
    const { list, sockets, reads } = mount([ANA]);
    await line("1 person follows this task");
    const first = reads("/api/v1/tasks/12");
    act(() => {
      sockets.opened.at(-1)?.open();
    });
    await waitFor(() =>
      expect(reads("/api/v1/tasks/12")).toBeGreaterThan(first),
    );
    const counts = reads("/api/v1/views/counts");
    list.now = [];
    act(() => {
      sockets.opened.at(-1)?.message({
        type: "tasks.changed",
        taskId: "12",
        projectId: "5",
        action: "subscribers",
      });
    });
    await screen.findByRole(
      "button",
      { name: "Nobody follows this task" },
      { timeout: 10_000 },
    );
    expect(reads("/api/v1/views/counts")).toBe(counts);
  });

  test("a read already on its way when the reader followed does not take it back, and a task answered without the list keeps it", async () => {
    let phase: "before" | "held" | "after" = "before";
    const held: ((task: unknown) => void)[] = [];
    let after = 0;
    const { sockets } = mount([ANA], undefined, () => {
      if (phase === "held")
        return new Promise((resolve) => {
          held.push(resolve);
        });
      if (phase === "after") {
        after += 1;
        return makeTask({ id: "12" });
      }
      return makeTask({ id: "12", followers: [ANA] });
    });
    await line("1 person follows this task");
    phase = "held";
    act(() => {
      sockets.opened.at(-1)?.open();
    });
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(await line("Follow"));
    await line("2 people follow this task");
    phase = "after";
    await act(async () => {
      for (const land of held) land(makeTask({ id: "12", followers: [ANA] }));
    });
    await line("2 people follow this task");
    await waitFor(() => expect(after).toBeGreaterThan(0));
    await line("2 people follow this task");
  });
});
