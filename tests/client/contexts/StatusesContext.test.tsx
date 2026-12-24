/// <reference lib="dom" />

// NOTE: fazer-ai/projects#297. The task panel takes the statuses from the board under it, which
// already reads them (and rereads them with every live update), instead of reading them again on
// every open; with no board on screen it reads them itself.

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import { MemoryRouter } from "react-router";
import { Modal, type ModalController } from "@/client/components/Modal";
import { TodayScope } from "@/client/components/myTasks/TodayScope";
import { ToastProvider } from "@/client/components/Toast";
import { TaskPanelBody } from "@/client/components/tasks/TaskPanelBody";
import { MeContext } from "@/client/contexts/MeContext";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import {
  StatusesProvider,
  usePublishStatuses,
  useStatuses,
} from "@/client/contexts/StatusesContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
  type TasksSocket,
} from "@/client/contexts/TasksLiveContext";
import type { Status } from "@/client/lib/tasks";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { UNPACED } from "../utils/livePace";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

const STATUSES: Status[] = [
  {
    id: "2",
    workflowId: "1",
    name: "A fazer",
    category: "TODO",
    color: "#3b82f6",
    sortOrder: 1,
    isDefault: true,
    externalId: null,
  },
  {
    id: "4",
    workflowId: "1",
    name: "Em progresso",
    category: "IN_PROGRESS",
    color: "#f59e0b",
    sortOrder: 2,
    isDefault: false,
    externalId: null,
  },
];

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

// NOTE: one array for every render, as a board's read hands the same list until it rereads.
const FIRST_ONLY = STATUSES.slice(0, 1);

function Board({ statuses }: { statuses: Status[] | undefined }) {
  usePublishStatuses(statuses);
  return null;
}

const controller: ModalController<void> = {
  isOpen: true,
  payload: undefined,
  open: () => {},
  close: () => {},
};

function Shell({
  children,
  socket = null,
}: {
  children: ReactNode;
  socket?: TasksSocket | null;
}) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={socket} pace={UNPACED}>
              {children}
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

function install() {
  const api = installFakeApi({
    "GET /api/v1/tasks/:id": () => makeTask({ id: "1", title: "Pagar o DAS" }),
    "GET /api/v1/statuses": () => ({ data: STATUSES }),
    "GET /api/v1/views/counts": () => ({}),
  });
  restore = api.restore;
  return {
    statusReads: () =>
      api.calls.filter((c) => c.path === "/api/v1/statuses").length,
  };
}

const options = () =>
  Array.from(
    (screen.getByLabelText(/^Status$/) as HTMLSelectElement).options,
  ).map((option) => option.textContent);

describe("the statuses a task panel offers", () => {
  test("only the statuses of the task's own workflow, when the list holds another workflow's too", async () => {
    install();
    const others: Status[] = [
      {
        ...(STATUSES[0] as Status),
        id: "21",
        workflowId: "2",
        name: "Lead",
      },
    ];
    const all = [...STATUSES, ...others];
    render(
      <Shell>
        <StatusesProvider>
          <Board statuses={all} />
          <Modal modal={controller} variant="side" title="Task">
            <TaskPanelBody taskId="1" />
          </Modal>
        </StatusesProvider>
      </Shell>,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    await act(async () => {});
    expect(options()).toEqual(["A fazer", "Em progresso"]);
  });

  test("taken from the board on screen: opening the panel reads none", async () => {
    const { statusReads } = install();
    render(
      <Shell>
        <StatusesProvider>
          <Board statuses={STATUSES} />
          <Modal modal={controller} variant="side" title="Task">
            <TaskPanelBody taskId="1" />
          </Modal>
        </StatusesProvider>
      </Shell>,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    await act(async () => {});
    expect(options()).toEqual(["A fazer", "Em progresso"]);
    expect(screen.getByLabelText(/^Status$/)).not.toBeDisabled();
    expect(statusReads()).toBe(0);
  });

  test("with no board on screen the panel reads them itself", async () => {
    const { statusReads } = install();
    render(
      <Shell>
        <StatusesProvider>
          <Modal modal={controller} variant="side" title="Task">
            <TaskPanelBody taskId="1" />
          </Modal>
        </StatusesProvider>
      </Shell>,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    await waitFor(() => expect(options()).toEqual(["A fazer", "Em progresso"]));
    expect(statusReads()).toBe(1);
  });

  test("the board's newer list reaches an open panel, and a board that leaves hands the panel back to its own read", async () => {
    const { statusReads } = install();
    let setBoard: (statuses: Status[] | undefined | null) => void = () => {};
    function Host() {
      const [list, set] = useState<Status[] | undefined | null>(STATUSES);
      setBoard = set;
      return list === null ? null : <Board statuses={list} />;
    }
    render(
      <Shell>
        <StatusesProvider>
          <Host />
          <Modal modal={controller} variant="side" title="Task">
            <TaskPanelBody taskId="1" />
          </Modal>
        </StatusesProvider>
      </Shell>,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    act(() =>
      setBoard([
        ...STATUSES,
        { ...(STATUSES[0] as Status), id: "7", name: "Revisão" },
      ]),
    );
    await waitFor(() =>
      expect(options()).toEqual(["A fazer", "Em progresso", "Revisão"]),
    );
    expect(statusReads()).toBe(0);
    act(() => setBoard(null));
    await waitFor(() => expect(statusReads()).toBe(1));
    await waitFor(() => expect(options()).toEqual(["A fazer", "Em progresso"]));
  });

  test("a board leaving after another one published does not take that one's list away", async () => {
    const { statusReads } = install();
    let showFirst: (show: boolean) => void = () => {};
    function Host() {
      const [first, set] = useState(true);
      showFirst = set;
      return (
        <>
          {first && <Board statuses={STATUSES} />}
          <Board statuses={FIRST_ONLY} />
        </>
      );
    }
    render(
      <Shell>
        <StatusesProvider>
          <Host />
          <Modal modal={controller} variant="side" title="Task">
            <TaskPanelBody taskId="1" />
          </Modal>
        </StatusesProvider>
      </Shell>,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    await waitFor(() => expect(options()).toEqual(["A fazer"]));
    act(() => showFirst(false));
    await act(async () => {});
    expect(options()).toEqual(["A fazer"]);
    expect(statusReads()).toBe(0);
  });

  test("a board publishes the statuses it reads: a reader beside it reads none of its own", async () => {
    const api = installFakeApi({
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/saved-views": () => ({ data: [] }),
      "GET /api/v1/views/reviews": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/views/mine/today": () => ({
        overdue: [],
        today: [
          { ...makeTask({ id: "2", title: "Pagar o DAS" }), reason: "due" },
        ],
        inProgress: [],
        counts: { overdue: 0, today: 1, todayTotal: 1, inProgress: 0 },
      }),
    });
    restore = api.restore;
    function Reader() {
      const statuses = useStatuses();
      return <output>{statuses.data?.map((s) => s.name).join(",")}</output>;
    }
    // NOTE: the panel opens over a board that has loaded, so the reader comes once its rows are on
    // screen.
    let showReader: (show: boolean) => void = () => {};
    function Host() {
      const [show, set] = useState(false);
      showReader = set;
      return show ? <Reader /> : null;
    }
    render(
      <Shell>
        <SavedViewsProvider>
          <StatusesProvider>
            <TodayScope />
            <Host />
          </StatusesProvider>
        </SavedViewsProvider>
      </Shell>,
    );
    await screen.findByRole("link", { name: "Pagar o DAS" });
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.path === "/api/v1/statuses").length,
      ).toBe(1),
    );
    await act(async () => {});
    act(() => showReader(true));
    await waitFor(() =>
      expect(document.querySelector("output")?.textContent).toBe(
        "A fazer,Em progresso",
      ),
    );
    expect(api.calls.filter((c) => c.path === "/api/v1/statuses").length).toBe(
      1,
    );
  });

  // NOTE: Codex r3 on #312. Replacing the list (an admin, an agent through REST or MCP) used to publish
  // nothing, so a board kept its list, and every panel opened over it the same, until some unrelated
  // live round; before #312 each open read them fresh.
  describe("a replaced list reaches the board and the panel without a reload", () => {
    const REVIEW: Status = {
      ...(STATUSES[0] as Status),
      id: "7",
      name: "Revisão",
      isDefault: false,
      sortOrder: 3,
    };
    const settle = () =>
      act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
        );
      });

    test("a board on screen, and a panel opened over it after the change", async () => {
      let statuses = STATUSES;
      const api = installFakeApi({
        "GET /api/v1/statuses": () => ({ data: statuses }),
        "GET /api/v1/tasks/:id": () =>
          makeTask({ id: "2", title: "Pagar o DAS" }),
        "GET /api/v1/views/counts": () => ({}),
        "GET /api/v1/saved-views": () => ({ data: [] }),
        "GET /api/v1/views/reviews": () => ({
          data: [],
          total: 0,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/views/mine/today": () => ({
          overdue: [],
          today: [
            { ...makeTask({ id: "2", title: "Pagar o DAS" }), reason: "due" },
          ],
          inProgress: [],
          counts: { overdue: 0, today: 1, todayTotal: 1, inProgress: 0 },
        }),
      });
      restore = api.restore;
      const sockets = fakeSockets();
      let openPanel: (show: boolean) => void = () => {};
      function Host() {
        const [show, set] = useState(false);
        openPanel = set;
        return show ? (
          <Modal modal={controller} variant="side" title="Task">
            <TaskPanelBody taskId="2" />
          </Modal>
        ) : null;
      }
      render(
        <Shell socket={sockets.factory}>
          <SavedViewsProvider>
            <StatusesProvider>
              <TodayScope />
              <Host />
            </StatusesProvider>
          </SavedViewsProvider>
        </Shell>,
      );
      act(() => sockets.opened[0]?.open());
      await screen.findByRole("link", { name: "Pagar o DAS" });
      await settle();
      statuses = [...STATUSES, REVIEW];
      act(() => sockets.opened[0]?.message({ type: "statuses.changed" }));
      await settle();
      act(() => openPanel(true));
      await screen.findByDisplayValue("Pagar o DAS");
      await waitFor(() =>
        expect(options()).toEqual(["A fazer", "Em progresso", "Revisão"]),
      );
    });

    test("a panel with no board under it", async () => {
      let statuses = STATUSES;
      const api = installFakeApi({
        "GET /api/v1/statuses": () => ({ data: statuses }),
        "GET /api/v1/tasks/:id": () =>
          makeTask({ id: "1", title: "Pagar o DAS" }),
        "GET /api/v1/views/counts": () => ({}),
      });
      restore = api.restore;
      const sockets = fakeSockets();
      render(
        <Shell socket={sockets.factory}>
          <StatusesProvider>
            <Modal modal={controller} variant="side" title="Task">
              <TaskPanelBody taskId="1" />
            </Modal>
          </StatusesProvider>
        </Shell>,
      );
      act(() => sockets.opened[0]?.open());
      await screen.findByDisplayValue("Pagar o DAS");
      await waitFor(() =>
        expect(options()).toEqual(["A fazer", "Em progresso"]),
      );
      await settle();
      statuses = [...STATUSES, REVIEW];
      act(() => sockets.opened[0]?.message({ type: "statuses.changed" }));
      await waitFor(() =>
        expect(options()).toEqual(["A fazer", "Em progresso", "Revisão"]),
      );
    });
  });
});
