/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { TaskActivityFeed } from "@/client/components/tasks/TaskActivityFeed";
import { ProjectComments } from "@/client/components/tasks/TaskComments";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { MeContext } from "@/client/contexts/MeContext";
import {
  ANY_TASK,
  LIVE_DEBOUNCE_MS,
  projectCommentsKey,
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import {
  offerCommentsCount,
  RowsReadAt,
  resetCommentCountsForTests,
  useCommentsCount,
} from "@/client/lib/commentCounts";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import { tick } from "@/client/lib/taskParts";
import { ApiError } from "@/client/lib/tasks";
import { deferred, installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";
import { raiseWaitCeiling } from "../utils/waitCeiling";

// NOTE: fazer-ai/projects#313. A comment written on a task reaches the reads that show that task's
// comments and a read of the task itself, whose `commentsCount` every row of the task then shows;
// never every view, the project tree or the counters.

raiseWaitCeiling();

holdMidday();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetCommentCountsForTests();
  resetTaskMutationsForTests();
});

const idle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, LIVE_DEBOUNCE_MS + 100));
  });

// NOTE: a board's reads, as the views make them: the task search and the project tree.
function Views() {
  useTasksLive(() => fetch("/api/v1/tasks/search", { method: "POST" }));
  useTasksLive(() => fetch("/api/v1/projects/tree"));
  return null;
}

function Providers({
  socket,
  children,
}: {
  socket: ReturnType<typeof fakeSockets>["factory"];
  children: ReactNode;
}) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={socket}>
              <TaskListProvider>{children}</TaskListProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

describe("a comment written elsewhere (fazer-ai/projects#313)", () => {
  test("rereads the task's activity and the task, never a view, the tree or the counters, and the row shows the new count", async () => {
    let count = 0;
    const api = installFakeApi({
      "POST /api/v1/tasks/search": () => ({ data: [] }),
      "GET /api/v1/projects/tree": () => ({ data: [] }),
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/activity": () => ({ data: [], nextCursor: null }),
      "GET /api/v1/tasks/:id": () =>
        makeTask({ id: "7", title: "Revisar contrato", commentsCount: count }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Views />
        <ul>
          <TaskRow
            task={makeTask({ id: "7", title: "Revisar contrato" })}
            showProject
          />
        </ul>
        <TaskActivityFeed taskId="7" taskTimezone="UTC" />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const calls = (method: string, path: string) =>
      api.calls.filter((c) => c.method === method && c.path === path).length;
    const before = {
      search: calls("POST", "/api/v1/tasks/search"),
      tree: calls("GET", "/api/v1/projects/tree"),
      counts: calls("GET", "/api/v1/views/counts"),
      activity: calls("GET", "/api/v1/tasks/7/activity"),
      task: calls("GET", "/api/v1/tasks/7"),
    };
    expect(container.querySelector("[data-comments]")).toBeNull();

    count = 1;
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() =>
      expect(container.querySelector("[data-comments]")).toHaveTextContent("1"),
    );
    await idle();
    expect(calls("GET", "/api/v1/tasks/7/activity")).toBe(before.activity + 1);
    expect(calls("GET", "/api/v1/tasks/7")).toBe(before.task + 1);
    expect(calls("POST", "/api/v1/tasks/search")).toBe(before.search);
    expect(calls("GET", "/api/v1/projects/tree")).toBe(before.tree);
    expect(calls("GET", "/api/v1/views/counts")).toBe(before.counts);
  });

  // NOTE: Codex r7 on #331. A read of any task's attachments (`ANY_TASK`, the attachment limits
  // while they have not loaded) follows changes to attachments, not to comments: a comment that
  // reread it superseded a slow load of the limits, and comments in a row could keep it from ever
  // settling.
  test("does not reread a read registered for any task's attachments; a change to attachments does", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => makeTask({ id: "7" }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    let limitReads = 0;
    function Limits() {
      useTasksLive(
        async () => {
          limitReads += 1;
        },
        { attachmentsOf: ANY_TASK },
      );
      return null;
    }
    render(
      <Providers socket={sockets.factory}>
        <Limits />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const before = limitReads;
    const event = (action: "comments" | "attachments") =>
      act(() =>
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: "7",
          projectId: "1",
          action,
          origin: "another-tab-1",
        }),
      );
    event("comments");
    await idle();
    expect(limitReads).toBe(before);
    event("attachments");
    await waitFor(() => expect(limitReads).toBe(before + 1));
  });

  test("with the task's panel open, its own read of the task is the one read of it", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => makeTask({ id: "7", commentsCount: 2 }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    let detailReads = 0;
    function PanelDetail() {
      useTasksLive(
        async () => {
          detailReads += 1;
          const readAt = tick();
          offerCommentsCount("7", 2, readAt);
        },
        { detailOf: "7" },
      );
      return null;
    }
    function Count() {
      return <output>{useCommentsCount("7", 0)}</output>;
    }
    const { container } = render(
      <Providers socket={sockets.factory}>
        <PanelDetail />
        <Count />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const reads = detailReads;
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action: "comments",
      }),
    );
    await idle();
    expect(detailReads).toBe(reads + 1);
    expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
      0,
    );
    expect(container.querySelector("output")).toHaveTextContent("2");
  });

  test("two reads of the task answered out of order leave the newer count", async () => {
    let n = 0;
    const answers = [deferred<unknown>(), deferred<unknown>()];
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => {
        const answer = answers[n];
        n += 1;
        return answer?.promise ?? makeTask({ id: "7" });
      },
    });
    restore = api.restore;
    const sockets = fakeSockets();
    function Count() {
      return <output>{useCommentsCount("7", 0)}</output>;
    }
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Count />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const comment = () =>
      act(() =>
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: "7",
          projectId: "1",
          action: "comments",
        }),
      );
    comment();
    await idle();
    comment();
    await idle();
    expect(n).toBe(2);
    // NOTE: the second read (two comments) lands first, then the first (one comment).
    await act(async () => {
      answers[1]?.resolve(makeTask({ id: "7", commentsCount: 2 }));
    });
    await act(async () => {
      answers[0]?.resolve(makeTask({ id: "7", commentsCount: 1 }));
    });
    expect(container.querySelector("output")).toHaveTextContent("2");
  });

  // NOTE: Codex r14 on #437. A task read in the background that the offline copy answered offers no
  // count: its number is older than the row's.
  test("a background read of the task answered by the copy offers no count", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () =>
        new Response(JSON.stringify(makeTask({ id: "7", commentsCount: 1 })), {
          headers: {
            "content-type": "application/json",
            [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
          },
        }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    function Count() {
      return <output>{useCommentsCount("7", 3)}</output>;
    }
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Count />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action: "comments",
      }),
    );
    await idle();
    await act(async () => {});
    expect(api.calls.some((c) => c.path === "/api/v1/tasks/7")).toBe(true);
    expect(container.querySelector("output")).toHaveTextContent("3");
  });

  test("a count laid over the rows shows only on rows whose own data was read before it", () => {
    function Count({ rowsReadAt }: { rowsReadAt: number }) {
      return (
        <RowsReadAt value={rowsReadAt}>
          <CountOf />
        </RowsReadAt>
      );
    }
    function CountOf() {
      return <output>{useCommentsCount("7", 5)}</output>;
    }
    const before = tick();
    const readAt = tick();
    const after = tick();
    const { container } = render(
      <>
        <Count rowsReadAt={before} />
        <Count rowsReadAt={after} />
      </>,
    );
    act(() => offerCommentsCount("7", 1, readAt));
    const shown = [...container.querySelectorAll("output")].map(
      (o) => o.textContent,
    );
    expect(shown).toEqual(["1", "5"]);
  });

  // NOTE: a board whose rows come from a live read, as `TaskBoard`'s do: `count` is what the server
  // counts now, `fail` makes the board's reread fail.
  function liveBoard() {
    const state = { count: 0, fail: false };
    function Board() {
      const board = useLiveResource(async () => {
        if (state.fail) throw new ApiError(500, null);
        return {
          task: makeTask({
            id: "7",
            title: "Linha",
            commentsCount: state.count,
          }),
        };
      }, []);
      return (
        <RowsReadAt value={board.readAt}>
          <ul>{board.data && <TaskRow task={board.data.task} />}</ul>
        </RowsReadAt>
      );
    }
    return { state, Board };
  }
  const comment = (
    sockets: ReturnType<typeof fakeSockets>,
    action = "comments",
  ) =>
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action,
      }),
    );
  const badge = (container: HTMLElement) =>
    container
      .querySelector("[data-comments]")
      ?.textContent?.match(/\d+/)?.[0] ?? null;

  // NOTE: the rows' own reread brings the count once it started after the read that laid one over
  // them: a write that changes the count with no `comments` event of its own (asking for changes on
  // a review announces `updated`) is not hidden behind an older count.
  test("a reread of the rows that started after the task's read gives them their own count back", async () => {
    let count = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () =>
        makeTask({ id: "7", commentsCount: count }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const { state, Board } = liveBoard();
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Board />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    count = 1;
    comment(sockets);
    await waitFor(() => expect(badge(container)).toBe("1"));
    count = 0;
    state.count = 0;
    comment(sockets, "updated");
    await waitFor(() => expect(badge(container)).toBeNull());
  });

  // NOTE: Codex r3 on #331. A reread of the rows that fails puts nothing new on screen, so the count
  // read after the rows' data still shows.
  test("a reread of the rows that fails leaves the count read since on them", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => makeTask({ id: "7", commentsCount: 1 }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const { state, Board } = liveBoard();
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Board />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    comment(sockets);
    await waitFor(() => expect(badge(container)).toBe("1"));
    state.fail = true;
    comment(sockets, "updated");
    await idle();
    await idle();
    expect(badge(container)).toBe("1");
  });

  // NOTE: Codex r3 on #331. A read of the task that started before a reread of the rows, answered
  // after it, brings an older count than the rows' own.
  test("a read of the task answered after a newer reread of the rows does not cover their count", async () => {
    const held = deferred<unknown>();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => held.promise,
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const { state, Board } = liveBoard();
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Board />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    comment(sockets);
    await idle();
    expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
      1,
    );
    state.count = 2;
    comment(sockets, "updated");
    await waitFor(() => expect(badge(container)).toBe("2"));
    await act(async () => {
      held.resolve(makeTask({ id: "7", commentsCount: 1 }));
    });
    await idle();
    expect(badge(container)).toBe("2");
  });

  // NOTE: Codex r3 on #331. The task's read refused with a 429 is read again once the hold is over,
  // or the rows would keep the count from before the comment.
  test("a read of the task refused with a 429 is read again once the hold is over", async () => {
    let refuse = true;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () =>
        refuse
          ? new Response(JSON.stringify({ error: "Too many requests" }), {
              status: 429,
              headers: {
                "content-type": "application/json",
                "RateLimit-Reset": "1",
              },
            })
          : makeTask({ id: "7", commentsCount: 1 }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const { container } = render(
      <Providers socket={sockets.factory}>
        <ul>
          <TaskRow task={makeTask({ id: "7", title: "Linha" })} />
        </ul>
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    comment(sockets);
    await waitFor(() =>
      expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
        1,
      ),
    );
    refuse = false;
    await idle();
    expect(badge(container)).toBeNull();
    await waitFor(() => expect(badge(container)).toBe("1"));
    expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
      2,
    );
  });

  // NOTE: a full reread asked for before the reads of a task's comments fire covers them, the rows
  // included: nothing is read twice for it.
  test("a reread of every view that starts after the comment covers it, and the task's parts are not read again", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/activity": () => ({ data: [], nextCursor: null }),
      "GET /api/v1/tasks/:id": () => makeTask({ id: "7", commentsCount: 1 }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <Providers socket={sockets.factory}>
        <TaskActivityFeed taskId="7" taskTimezone="UTC" />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const activity = () =>
      api.calls.filter((c) => c.path === "/api/v1/tasks/7/activity").length;
    const before = activity();
    act(() => window.dispatchEvent(new Event("focus")));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action: "comments",
      }),
    );
    await idle();
    await idle();
    expect(activity()).toBe(before + 1);
    expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
      0,
    );
  });

  // NOTE: only a 429 is waited out: a read of the task that failed any other way is not sent again
  // (the next full round brings the count with the rows).
  test("a read of the task that fails other than with a 429 is not sent again", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () =>
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <Providers socket={sockets.factory}>
        <ul>
          <TaskRow task={makeTask({ id: "7", title: "Linha" })} />
        </ul>
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    comment(sockets);
    await idle();
    await idle();
    await idle();
    expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
      1,
    );
  });

  // NOTE: a reread of every view that started before the refused read answered, and failed, does not
  // cover the read sent again after the hold: only one that started after the refusal does.
  test("a read of the task refused with a 429 is sent again though a reread of the rows that failed started before the refusal", async () => {
    const answer = deferred<Response>();
    let reads = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => {
        reads += 1;
        return reads === 1
          ? answer.promise
          : makeTask({ id: "7", commentsCount: 1 });
      },
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const { state, Board } = liveBoard();
    const { container } = render(
      <Providers socket={sockets.factory}>
        <Board />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    comment(sockets);
    await waitFor(() => expect(reads).toBe(1));
    state.fail = true;
    comment(sockets, "updated");
    await idle();
    await act(async () => {
      answer.resolve(
        new Response(JSON.stringify({ error: "Too many requests" }), {
          status: 429,
          headers: {
            "content-type": "application/json",
            "RateLimit-Reset": "1",
          },
        }),
      );
    });
    await waitFor(() => expect(badge(container)).toBe("1"));
    expect(reads).toBe(2);
  });

  // NOTE: Codex r4 on #331. A read of the task's comments refused with a 429 shows nothing new and
  // throws nothing; it is sent again once the hold is over.
  test("a read of the task's activity refused with a 429 is read again once the hold is over", async () => {
    let refuse = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => makeTask({ id: "7", commentsCount: 1 }),
      "GET /api/v1/tasks/:id/activity": () =>
        refuse
          ? new Response(JSON.stringify({ error: "Too many requests" }), {
              status: 429,
              headers: {
                "content-type": "application/json",
                "RateLimit-Reset": "1",
              },
            })
          : { data: [], nextCursor: null },
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <Providers socket={sockets.factory}>
        <TaskActivityFeed taskId="7" taskTimezone="UTC" />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const activity = () =>
      api.calls.filter((c) => c.path === "/api/v1/tasks/7/activity").length;
    const before = activity();
    refuse = true;
    comment(sockets);
    await waitFor(() => expect(activity()).toBe(before + 1));
    refuse = false;
    await idle();
    expect(activity()).toBe(before + 1);
    await waitFor(() => expect(activity()).toBe(before + 2));
  });

  // NOTE: with no 429, the task's parts are read once for a comment, and not again.
  test("a comment's reads of the task's parts go out once when nothing refuses them", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id": () => makeTask({ id: "7", commentsCount: 1 }),
      "GET /api/v1/tasks/:id/activity": () => ({ data: [], nextCursor: null }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <Providers socket={sockets.factory}>
        <TaskActivityFeed taskId="7" taskTimezone="UTC" />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const activity = () =>
      api.calls.filter((c) => c.path === "/api/v1/tasks/7/activity").length;
    const before = activity();
    comment(sockets);
    await idle();
    await idle();
    await idle();
    await idle();
    expect(activity()).toBe(before + 1);
    expect(api.calls.filter((c) => c.path === "/api/v1/tasks/7").length).toBe(
      1,
    );
  });
});

// NOTE: fazer-ai/projects#407. A project's thread is live: a `projects.changed` with the action
// `comments` rereads the reads of that thread alone, never a task's thread of the same id, a task,
// a view, the tree or the counters.
describe("a project's comment thread", () => {
  test("a comments event on a project rereads that thread only", async () => {
    const api = installFakeApi({
      "POST /api/v1/tasks/search": () => ({ data: [] }),
      "GET /api/v1/projects/tree": () => ({ data: [] }),
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": () => ({ data: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({ data: [] }),
    });
    restore = api.restore;
    function Threads() {
      useTasksLive(() => fetch("/api/v1/projects/3/comments"), {
        commentsOf: projectCommentsKey("3"),
      });
      useTasksLive(() => fetch("/api/v1/tasks/3/comments"), {
        commentsOf: "3",
      });
      return null;
    }
    const sockets = fakeSockets();
    render(
      <Providers socket={sockets.factory}>
        <Views />
        <Threads />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await idle();
    const snapshot = () => api.calls.map((c) => `${c.method} ${c.path}`);
    const before = snapshot();

    act(() =>
      sockets.opened[0]?.message({
        type: "projects.changed",
        projectId: "3",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() =>
      expect(snapshot().length).toBeGreaterThan(before.length),
    );
    await idle();
    expect(snapshot().slice(before.length)).toEqual([
      "GET /api/v1/projects/3/comments",
    ]);
  });

  // NOTE: Codex r3 on #436. A reaction changes the thread alone: on a project too it rereads that
  // thread, never the views, the tree or the counters.
  test("a reaction on a project's comment rereads that thread only", async () => {
    const comment = {
      id: "50",
      entityType: "PROJECT",
      entityId: "3",
      authorId: "1",
      author: { id: "1", handle: "ana", name: "Ana", kind: "HUMAN" },
      authorVia: "WEB",
      body: "oi",
      mentionUserIds: [],
      mentionedHandles: [],
      reactions: [],
      editedAt: null,
      editedBy: null,
      createdAt: "2026-10-15T10:00:00.000Z",
      updatedAt: "2026-10-15T10:00:00.000Z",
    };
    const api = installFakeApi({
      "POST /api/v1/tasks/search": () => ({ data: [] }),
      "GET /api/v1/projects/tree": () => ({ data: [] }),
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [comment],
        total: 1,
        limit: 20,
        offset: 0,
      }),
      "POST /api/v1/comments/:id/reactions": () => ({
        ...comment,
        reactions: [
          {
            emoji: "👍",
            count: 1,
            users: [{ id: "9", handle: "eu", name: null, kind: "HUMAN" }],
          },
        ],
      }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const view = render(
      <Providers socket={sockets.factory}>
        <Views />
        <ProjectComments projectId="3" />
      </Providers>,
    );
    act(() => sockets.opened[0]?.open());
    await view.findByText("oi");
    await idle();
    const snapshot = () => api.calls.map((c) => `${c.method} ${c.path}`);
    const before = snapshot().length;
    act(() => view.getByRole("button", { name: "Add reaction" }).click());
    const option = await view.findByRole("button", { name: "React with 👍" });
    await act(async () => option.click());
    await idle();
    expect(snapshot().slice(before)).toEqual([
      "POST /api/v1/comments/50/reactions",
      "GET /api/v1/projects/3/comments",
    ]);
  });
});
