/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import {
  type Location,
  MemoryRouter,
  type NavigateFunction,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import type { TaskLink } from "@/client/lib/tasks";
import { stubModule } from "../../utils/stub-module";

// NOTE: fazer-ai/projects#530. A task opened from the panel's Links section pushes an entry over the
// same view, so Back and Forward walk the tasks in the order they were opened, and closing the panel
// still returns to the view in one step.
const GRAPH: Record<string, string[]> = { "42": ["99"], "99": ["7"], "7": [] };

function linksOf(taskId: string): TaskLink[] {
  return (GRAPH[taskId] ?? []).map(
    (to) =>
      ({
        id: `${taskId}-${to}`,
        kind: "RELATED",
        task: { id: to, title: `Task ${to}`, doneAt: null },
      }) as unknown as TaskLink,
  );
}

await stubModule("@/client/lib/tasks", {
  fetchLinks: async (taskId: string) => linksOf(taskId),
});

const { useUnsavedChanges } = await import("@/client/components/Modal");
const { TaskPanelHost } = await import("@/client/components/TaskPanel");
const { ToastProvider } = await import("@/client/components/Toast");
const { backgroundLocationOf } = await import("@/client/lib/taskLinks");
const { TaskLinks } = await import("@/client/components/tasks/TaskLinks");

const PANEL = { name: /^Task #/ };

let currentLocation: Location | null = null;
let navigateTo: NavigateFunction | null = null;

function Probe() {
  currentLocation = useLocation();
  navigateTo = useNavigate();
  return null;
}

function Views() {
  const location = useLocation();
  return (
    <Routes location={backgroundLocationOf(location) ?? location}>
      <Route path="/" element={<p>today view</p>} />
      <Route path="/proximas" element={<p>upcoming view</p>} />
    </Routes>
  );
}

function Body({ taskId }: { taskId: string }) {
  const [draft, setDraft] = useState("");
  useUnsavedChanges(draft !== "");
  return (
    <>
      <textarea
        aria-label="Draft"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <TaskLinks taskId={taskId} />
    </>
  );
}

const FROM_UPCOMING = [
  "/proximas",
  {
    pathname: "/t/42",
    state: {
      backgroundLocation: {
        pathname: "/proximas",
        search: "",
        hash: "",
        state: null,
        key: "upcoming",
      },
    },
  },
];

function renderPanel() {
  return render(
    <TooltipProvider>
      <ToastProvider>
        <MemoryRouter initialEntries={FROM_UPCOMING} initialIndex={1}>
          <Views />
          <TaskPanelHost
            renderBody={(id) => <Body key={id} taskId={id} />}
            enabled
          />
          <Probe />
        </MemoryRouter>
      </ToastProvider>
    </TooltipProvider>,
  );
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function follow(id: string) {
  fireEvent.click(
    await screen.findByRole("link", { name: new RegExp(`^#${id} `) }),
  );
  await flush();
  expect(currentLocation?.pathname).toBe(`/t/${id}`);
}

async function go(delta: number) {
  await act(async () => {
    navigateTo?.(delta);
  });
  await flush();
}

describe("a linked task opened from the panel", () => {
  afterEach(() => {
    cleanup();
    currentLocation = null;
    navigateTo = null;
  });

  test("Back walks the tasks opened through links in reverse, and Forward walks them again", async () => {
    renderPanel();
    await follow("99");
    await follow("7");

    await go(-1);
    expect(currentLocation?.pathname).toBe("/t/99");
    await go(-1);
    expect(currentLocation?.pathname).toBe("/t/42");
    await go(1);
    expect(currentLocation?.pathname).toBe("/t/99");
    await go(-1);
    await go(-1);
    expect(currentLocation?.pathname).toBe("/proximas");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("every task reached through a link keeps the view behind the panel", async () => {
    renderPanel();
    await follow("99");
    await follow("7");
    expect(backgroundLocationOf(currentLocation as Location)?.pathname).toBe(
      "/proximas",
    );
    expect(screen.getByText("upcoming view")).toBeInTheDocument();
  });

  test("Escape after walking two links closes the panel to the view in one step", async () => {
    renderPanel();
    await follow("99");
    await follow("7");

    fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
    await flush();
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(currentLocation?.pathname).toBe("/proximas");
    await go(1);
    expect(currentLocation?.pathname).toBe("/t/42");
  });

  test("a link followed from a dirty panel asks first, and Discard opens the linked task as a new step", async () => {
    renderPanel();
    fireEvent.change(await screen.findByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });
    fireEvent.click(await screen.findByRole("link", { name: /^#99 / }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await flush();
    await flush();
    expect(currentLocation?.pathname).toBe("/t/99");

    await go(-1);
    expect(currentLocation?.pathname).toBe("/t/42");
  });
});
