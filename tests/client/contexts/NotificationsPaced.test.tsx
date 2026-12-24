/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { MeContext } from "@/client/contexts/MeContext";
import { NotificationsProvider } from "@/client/contexts/NotificationsContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

holdMidday();

// NOTE: fazer-ai/projects#288, verifier s6 on #293. The Inbox count was reread on its own 200 ms
// debounce for every task event: 29 of the 301 requests of a minute in which a person edited tasks
// in their own tab. It is one of the task views' rounds now, so a burst of task events costs the
// count what it costs the views: the pace's rounds, not one read each.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

describe("the Inbox under a burst of task events", () => {
  test("reads its count once per paced round of the task views, not once per event", async () => {
    const api = installFakeApi({
      "GET /api/v1/notifications/counts": () => ({ unread: 1 }),
      "GET /api/v1/views/counts": () => ({}),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <TasksLiveProvider
          enabled
          socket={sockets.factory}
          pace={{ burst: 1, refillMs: 3000, rateLimitedMs: 1000 }}
        >
          <NotificationsProvider enabled>{null}</NotificationsProvider>
        </TasksLiveProvider>
      </MeContext.Provider>,
    );
    const counts = () =>
      api.calls.filter((c) => c.path === "/api/v1/notifications/counts").length;
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 200);
    const base = counts();
    for (let i = 0; i < 6; i++) {
      act(() =>
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: String(i),
          projectId: "1",
          action: "updated",
          origin: "another-tab-n",
        }),
      );
      await wait(LIVE_DEBOUNCE_MS + 50);
    }
    await wait(3000);
    // NOTE: one round from the token in the bucket and the trailing one after its refill.
    expect(counts() - base).toBe(2);
  }, 15_000);

  test("the socket's open reads the count once, in the open's catch-up", async () => {
    const api = installFakeApi({
      "GET /api/v1/notifications/counts": () => ({ unread: 1 }),
      "GET /api/v1/views/counts": () => ({}),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <TasksLiveProvider enabled socket={sockets.factory}>
          <NotificationsProvider enabled>{null}</NotificationsProvider>
        </TasksLiveProvider>
      </MeContext.Provider>,
    );
    const counts = () =>
      api.calls.filter((c) => c.path === "/api/v1/notifications/counts").length;
    await wait(50);
    const base = counts();
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 300);
    expect(counts() - base).toBe(1);
  });
});
