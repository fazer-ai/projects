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
import { ProjectFollowers } from "@/client/components/tasks/TaskFollowers";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import type { Follower } from "@/client/lib/tasks";
import { installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#1564. The line of `TaskFollowers.test.tsx` under a project's comment thread,
// which reads its own list.
let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const ME = { user: { id: "1", handle: "lucas", name: "Lucas" } } as never;
function follower(id: string, handle: string, name: string): Follower {
  return {
    user: { id, handle, name, kind: "HUMAN", avatarUrl: null, owner: null },
    reason: "COMMENTER",
    reasons: ["COMMENTER"],
    createdAt: "2026-12-01T12:00:00.000Z",
  };
}
const ANA = follower("2", "ana", "Ana");
const LUCAS = follower("1", "lucas", "Lucas");
const LIST = "/api/v1/projects/7/subscribers";

function mount(initial: Follower[], failed = false) {
  const list = { now: initial };
  const people = [LUCAS, ANA];
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/projects/:id/subscribers": () =>
      failed ? reply(503, { error: "down" }) : { data: list.now },
    "GET /api/v1/projects/:id/subscribers/candidates": (call) => ({
      data:
        call.query.get("kind") === "AGENT"
          ? []
          : people.map(({ user }) => ({ ...user, email: null })),
      total: people.length,
      limit: 50,
      offset: 0,
    }),
    "PUT /api/v1/projects/:id/subscribers/:userId": (call) => {
      const added = people.find(({ user }) =>
        call.path.endsWith(`/${user.id}`),
      ) as Follower;
      list.now = [...list.now, added];
      return added;
    },
    "DELETE /api/v1/projects/:id/subscribers/:userId": (call) => {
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
              <ProjectFollowers projectId="7" />
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
  const of = (method: string) =>
    api.calls.filter((call) => call.method === method);
  return {
    writes: () => [...of("PUT"), ...of("DELETE")].map((call) => call.path),
    reads: () => of("GET").filter((call) => call.path === LIST).length,
    list,
    sockets,
  };
}

const line = (text: string) => screen.findByRole("button", { name: text });

describe("who follows a project's conversation", () => {
  test("says how many, opens into who and why, and the reader follows, adds and removes", async () => {
    const { writes } = mount([ANA]);
    fireEvent.click(await line("1 person follows this conversation"));
    const region = within(screen.getByRole("region", { name: "Followers" }));
    expect(region.getByRole("listitem").textContent).toMatch(
      /Ana@ana · commented$/,
    );
    fireEvent.click(await line("Follow"));
    await line("2 people follow this conversation");
    fireEvent.click(await line("Remove Ana from the followers"));
    await line("1 person follows this conversation");
    fireEvent.click(await line("Add person"));
    const options = within(await screen.findByRole("listbox"));
    fireEvent.click(await options.findByRole("option", { name: /Ana/ }));
    await waitFor(() =>
      expect(writes()).toEqual([`${LIST}/1`, `${LIST}/2`, `${LIST}/2`]),
    );
  });

  test("a comment or a change made elsewhere rereads the list, and nobody left says so", async () => {
    const { list, sockets, reads } = mount([ANA]);
    await line("1 person follows this conversation");
    const first = reads();
    act(() => {
      sockets.opened.at(-1)?.open();
    });
    await waitFor(() => expect(reads()).toBeGreaterThan(first));
    list.now = [];
    act(() => {
      sockets.opened.at(-1)?.message({
        type: "projects.changed",
        projectId: "7",
        action: "comments",
      });
    });
    await screen.findByRole(
      "button",
      { name: "Nobody follows this conversation" },
      { timeout: 10_000 },
    );
  });

  test("a write rereads the thread's list, with what changed elsewhere meanwhile", async () => {
    const { list } = mount([]);
    await line("Nobody follows this conversation");
    list.now = [ANA];
    fireEvent.click(await line("Follow"));
    await screen.findByRole(
      "button",
      { name: "2 people follow this conversation" },
      { timeout: 10_000 },
    );
  });

  test("a list that could not be read leaves the line out", async () => {
    const { reads } = mount([ANA], true);
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    expect(screen.queryByRole("region", { name: "Followers" })).toBeNull();
  });
});
