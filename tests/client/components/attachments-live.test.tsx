/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  configure,
  render,
  waitFor,
} from "@testing-library/react";
import { ToastProvider } from "@/client/components/Toast";
import { TaskActivityFeed } from "@/client/components/tasks/TaskActivityFeed";
import { TaskAttachments } from "@/client/components/tasks/TaskAttachments";
import { MeContext } from "@/client/contexts/MeContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { usePastedFiles } from "@/client/hooks/usePastedFiles";
import { taskReadSettled, taskReadStarted } from "@/client/lib/taskParts";
import { fakeCallsInFlight, installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#288. A change to a task's attachments reaches the panel's files section
// and its activity feed, the two reads registered for that task's attachments, and nothing else.

// NOTE: fazer-ai/projects#606. One more live read, registered before the socket opens and so
// reread by the open's catch-up and by nothing else here: once it has run, every read the open
// caused has started, whenever its debounce fired.
function OpenCatchUp({ onRun }: { onRun: () => void }) {
  useTasksLive(async () => onRun());
  return null;
}

// NOTE: a read of task 1 that succeeded, and when it started: the `asOf` its counts carry.
function readOfTask(): number {
  const at = taskReadStarted("1");
  taskReadSettled("1", at, true);
  return at;
}

// NOTE: Codex r1 on #618. Waiting for the open's catch-up waits behind a chain of reads: the
// first ones, the catch-up's debounce, the limits read it restarts, then the files read after it.
// On a slow runner (`FAKE_API_DELAY_MS=400`) that chain outlasts the library's 1 s default, a
// budget, so these tests raise it to 4.5 s, under Bun's 5 s per test, as TaskPanelBody does
// (docs/testing.md, "UI waits on the condition").
const DEFAULT_WAIT_MS = 1000;
const WAIT_CEILING_MS = 4500;

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

describe("the panel's reads of a task's attachments", () => {
  beforeAll(() => configure({ asyncUtilTimeout: WAIT_CEILING_MS }));
  afterAll(() => configure({ asyncUtilTimeout: DEFAULT_WAIT_MS }));

  test("an attachments event rereads the task's files and activity, not the counters", async () => {
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 1024,
        inlineMaxBytes: 1024,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
      "GET /api/v1/tasks/:id/activity": () => ({ data: [], nextCursor: null }),
      "GET /api/v1/views/counts": () => ({}),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    let catchUps = 0;
    render(
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <TasksLiveProvider enabled socket={sockets.factory}>
              <TaskAttachments taskId="1" />
              <TaskActivityFeed taskId="1" taskTimezone="UTC" />
              <OpenCatchUp onRun={() => catchUps++} />
            </TasksLiveProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MeContext.Provider>,
    );
    const reads = (path: string) =>
      api.calls.filter((c) => c.method === "GET" && c.path === path).length;
    act(() => sockets.opened[0]?.open());
    // NOTE: #606. The snapshot waits for the open's catch-up to have run and for every read it and
    // the first reads sent to have answered, not for a fixed time: under the full suite's load a
    // counters read from the open landed after `LIVE_DEBOUNCE_MS + 100` and counted as the event's.
    await waitFor(() => {
      expect(catchUps).toBe(1);
      expect(reads("/api/v1/tasks/1/attachments")).toBeGreaterThan(0);
      expect(reads("/api/v1/tasks/1/activity")).toBeGreaterThan(0);
      expect(reads("/api/v1/views/counts")).toBeGreaterThan(0);
      expect(fakeCallsInFlight()).toBe(0);
    });
    const before = {
      files: reads("/api/v1/tasks/1/attachments"),
      activity: reads("/api/v1/tasks/1/activity"),
      counts: reads("/api/v1/views/counts"),
    };
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "attachments",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() =>
      expect(reads("/api/v1/tasks/1/activity")).toBe(before.activity + 1),
    );
    expect(reads("/api/v1/tasks/1/attachments")).toBe(before.files + 1);
    expect(reads("/api/v1/views/counts")).toBe(before.counts);
  });

  // NOTE: Codex r2 on #293. Limits that failed to load leave pastes to the browser until a live
  // refresh reads them again; a change to the task's attachments is one, and it used to skip them.
  test("limits a paste could not read are read again on a change to the task's attachments", async () => {
    let answer: () => unknown = () => reply(500, { error: "boom" });
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => answer(),
      "GET /api/v1/views/counts": () => ({}),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    let catchUps = 0;
    let paste: ReturnType<typeof usePastedFiles> | "unset" = "unset";
    function Editor() {
      paste = usePastedFiles("1");
      return null;
    }
    render(
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <ToastProvider>
          <TasksLiveProvider enabled socket={sockets.factory}>
            <Editor />
            <OpenCatchUp onRun={() => catchUps++} />
          </TasksLiveProvider>
        </ToastProvider>
      </MeContext.Provider>,
    );
    const limitsReads = () =>
      api.calls.filter((c) => c.path === "/api/v1/attachments/limits").length;
    await waitFor(() => expect(limitsReads()).toBe(1));
    act(() => sockets.opened[0]?.open());
    // NOTE: #606. Once the open's catch-up has run and every read is answered, not after a fixed time.
    await waitFor(() => {
      expect(catchUps).toBe(1);
      expect(fakeCallsInFlight()).toBe(0);
    });
    const before = limitsReads();
    expect(paste).toBeUndefined();
    answer = () => ({
      configured: true,
      maxBytes: 1024,
      inlineMaxBytes: 1024,
      urlTtlSeconds: 300,
    });
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "attachments",
        origin: "another-tab-2",
      }),
    );
    await waitFor(() => expect(limitsReads()).toBe(before + 1));
    await waitFor(() => expect(typeof paste).toBe("function"));
  });

  // NOTE: fazer-ai/projects#297. A task that counts no files opens its files section without asking;
  // a change to its attachments (another tab's upload) still reads them and shows the file.
  test("a task that counts no files reads none on opening, and a file added elsewhere still shows", async () => {
    let files: unknown[] = [];
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 1024,
        inlineMaxBytes: 1024,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: files }),
      "GET /api/v1/views/counts": () => ({}),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    let catchUps = 0;
    const view = render(
      <MeContext.Provider
        value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
      >
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <TasksLiveProvider enabled socket={sockets.factory}>
              <TaskAttachments taskId="1" count={0} countAsOf={readOfTask()} />
              <OpenCatchUp onRun={() => catchUps++} />
            </TasksLiveProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MeContext.Provider>,
    );
    const reads = () =>
      api.calls.filter(
        (c) => c.method === "GET" && c.path === "/api/v1/tasks/1/attachments",
      ).length;
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.path === "/api/v1/attachments/limits"),
      ).toBe(true),
    );
    await act(async () => {});
    expect(reads()).toBe(0);
    files = [
      {
        id: "7",
        taskId: "1",
        fileName: "proposta.pdf",
        contentType: "application/pdf",
        size: 10,
        status: "READY",
        url: "/api/v1/attachments/7/content",
        previewKind: "pdf",
        uploadedBy: null,
        createdAt: "2026-09-02T12:00:00.000Z",
        deletedAt: null,
      },
    ];
    act(() => sockets.opened[0]?.open());
    // NOTE: #606. Once the open's catch-up has run and every read is answered, not after a fixed time.
    await waitFor(() => {
      expect(catchUps).toBe(1);
      expect(fakeCallsInFlight()).toBe(0);
    });
    const before = reads();
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "attachments",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(await view.findByText(/proposta/)).toBeInTheDocument();
  });
});
