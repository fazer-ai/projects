/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import type { ProjectDetail } from "@/client/lib/projects";
import { fakeSockets } from "@/tests/client/utils/fakeSockets";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import {
  cutMidBody,
  deferred,
  type FakeCall,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { holdMidday } from "../utils/middayClock";
import { findToast } from "../utils/toasts";

holdMidday();

await stubModule("react-i18next", reactI18nextMock());

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "USER", email: "a@example.com" } }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { ProjectActionsProvider } = await import(
  "@/client/components/projects/ProjectActions"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { SavedViewsProvider } = await import(
  "@/client/contexts/SavedViewsContext"
);
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { LIVE_DEBOUNCE_MS, TasksLiveProvider, useTasksLive } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { MeContext } = await import("@/client/contexts/MeContext");
const { ProjectPage } = await import("@/client/pages/ProjectPage");
const { Breadcrumbs } = await import("@/client/components/Breadcrumbs");
const { PageTrailProvider } = await import(
  "@/client/contexts/PageTrailContext"
);

function project(
  id: string,
  title: string,
  extra: Partial<ProjectDetail> = {},
): ProjectDetail {
  return {
    id,
    title,
    kind: "STANDARD",
    parentId: null,
    color: null,
    icon: { kind: "color" },
    workflowId: "1",
    isPrivate: false,
    access: extra.isPrivate ? "PRIVATE" : "PUBLIC",
    parentVisibility: null,
    accessFromId: null,
    inheritingBelow: 0,
    visibility: "public",
    archivedAt: null,
    mergedIntoId: null,
    merged: false,
    sortOrder: 1024,
    openCount: 0,
    hasClosedTasks: false,
    memberIds: [],
    canManage: true,
    description: null,
    ownerId: "1",
    path: [],
    children: [],
    ...extra,
  };
}

let projects: Map<string, ProjectDetail>;
let failDetail = false;
// NOTE: a GET of a project id listed here waits for its promise, to answer out of order.
let held: Map<string, Promise<void>>;
let api: ReturnType<typeof installFakeApi>;

function released() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const idOf = (call: FakeCall) => call.path.split("/")[4] as string;
const notFound = () => reply(404, { error: "Project not found" });

// NOTE: the server derives `visibility` from the chain (fazer-ai/projects#204); these fixtures are
// roots, so a privacy change is the whole answer.
function patched(
  found: ProjectDetail,
  body: Partial<ProjectDetail>,
): ProjectDetail {
  const next = { ...found, ...body };
  if (body.isPrivate !== undefined) {
    next.visibility = body.isPrivate ? "members" : "public";
    next.access = body.isPrivate ? "PRIVATE" : "PUBLIC";
  }
  return next;
}

function routes() {
  return {
    "GET /api/v1/projects/tree": () => ({ data: [...projects.values()] }),
    "POST /api/v1/projects/:id/merge": (call: FakeCall) => {
      const source = projects.get(idOf(call)) as ProjectDetail;
      const merged = {
        ...source,
        mergedIntoId: (call.body as { intoId: string }).intoId,
        merged: true,
        archivedAt: "2026-09-23T00:00:00.000Z",
      };
      projects.set(source.id, merged);
      return merged;
    },
    "GET /api/v1/projects/:id": async (call: FakeCall) => {
      const id = idOf(call);
      await held.get(id);
      if (failDetail) return reply(500, { error: "boom" });
      return projects.get(id) ?? notFound();
    },
    "DELETE /api/v1/projects/:id": (call: FakeCall) => {
      const found = projects.get(idOf(call));
      if (!found) return notFound();
      projects.delete(found.id);
      return { success: true };
    },
    "PATCH /api/v1/projects/:id": (call: FakeCall) => {
      const found = projects.get(idOf(call));
      if (!found) return notFound();
      const next = patched(found, call.body as Partial<ProjectDetail>);
      projects.set(found.id, next);
      return next;
    },
    // NOTE: the project's tasks are the board's own tests; here the board is only there.
    "POST /api/v1/tasks/search": () => ({
      data: [],
      total: 0,
      limit: 200,
      offset: 0,
    }),
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

// NOTE: ProjectActionsProvider needs the router (it navigates), so it sits inside the route.
// `extra` renders beside the page, inside the same providers (the app header's breadcrumbs).
function renderPage(
  entries: string[],
  extra?: ReactNode,
  { me }: { me?: unknown } = {},
) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:id",
        element: (
          <ProjectActionsProvider>
            {extra}
            <ProjectPage />
            <LocationProbe />
          </ProjectActionsProvider>
        ),
      },
      { path: "*", element: <LocationProbe /> },
    ],
    { initialEntries: entries, initialIndex: entries.length - 1 },
  );
  render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <ProjectTreeProvider>
          <SavedViewsProvider>
            <PageTrailProvider>
              {me === undefined ? (
                <RouterProvider router={router} />
              ) : (
                <MeContext.Provider
                  value={{
                    me: me as never,
                    timezone: "America/Sao_Paulo",
                    refresh: async () => {},
                  }}
                >
                  <RouterProvider router={router} />
                </MeContext.Provider>
              )}
            </PageTrailProvider>
          </SavedViewsProvider>
        </ProjectTreeProvider>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
  return router;
}

// NOTE: a press outside an open popover or menu the way a browser runs it: pointerdown (which
// closes it), the browser's own focus move (onto what was pressed when it takes the focus, off to
// the body when it is an empty area), pointerup and click (which is where Radix dismisses a popover).
async function pressOutside(target: HTMLElement, takesFocus: boolean) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  fireEvent.pointerDown(target, { button: 0 });
  act(() => {
    if (takesFocus) target.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
  });
  fireEvent.pointerUp(target, { button: 0 });
  fireEvent.click(target, { button: 0 });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

async function pickFromMenu(title: string, item: string | RegExp) {
  const trigger = await screen.findByRole("button", {
    name: `Actions for ${title}`,
  });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
  });
}

// NOTE: what a write that takes the open project away must not do: read it again after the write.
function readAfter(method: string, path: string, read: string) {
  const at = api.calls.findIndex(
    (call) => call.method === method && call.path === path,
  );
  expect(at).toBeGreaterThanOrEqual(0);
  return api.calls
    .slice(at + 1)
    .filter((call) => call.method === "GET" && call.path === read);
}

async function deleteFromMenu(title: string) {
  await pickFromMenu(title, /^Delete/);
  const confirm = await screen.findByRole("dialog", {
    name: `Delete “${title}”?`,
  });
  await act(async () => {
    fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
  });
}

beforeEach(() => {
  localStorage.clear();
  failDetail = false;
  held = new Map();
  projects = new Map([
    ["2", project("2", "fazer.ai")],
    [
      "3",
      project("3", "Clientes", {
        parentId: "2",
        path: [
          { id: "2", title: "fazer.ai", color: null, icon: { kind: "color" } },
        ],
        description: "Contratos e propostas.",
      }),
    ],
    ["10", project("10", "Notas", { parentId: "99" })],
    [
      "9",
      project("9", "Antigo", {
        mergedIntoId: "3",
        merged: true,
        archivedAt: "2026-09-01T00:00:00.000Z",
      }),
    ],
    [
      "11",
      project("11", "Onboarding", {
        // NOTE: separate paragraphs (blank line between), not a single soft-wrapped line: a bare
        // `\n` inside one CommonMark paragraph renders as a space, not a line break, which would
        // make every "line" below the same text node once expanded.
        description: "Linha um.\n\nLinha dois.\n\nLinha três.\n\nLinha quatro.",
      }),
    ],
  ]);
  api = installFakeApi(routes());
});

afterEach(() => {
  cleanup();
  api.restore();
});

describe("ProjectPage", () => {
  // NOTE: fazer-ai/projects#1057. With the toolbar's count gone, the tab carries the board's total.
  test("the tab says the project's name and the board's total", async () => {
    // NOTE: a total the page can only have read from the board's answer, not a placeholder zero.
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/search": () => ({
        data: [],
        total: 7,
        limit: 200,
        offset: 0,
      }),
    });
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await waitFor(() =>
      expect(document.title).toBe("Clientes (7) · fazer.ai projects"),
    );
  });

  // NOTE: fazer-ai/projects#1343 (verifier on #1344). A project that never had a task says there is
  // none yet and invites the first, in every layout; one whose tasks are all closed says none is open.
  for (const layout of ["list", "kanban", "gantt"]) {
    test(`a project that never had a task invites the first one in the ${layout} layout, one with only closed tasks says none is open`, async () => {
      renderPage([`/p/10?layout=${layout}`]);
      const first = expectEmptyState(await screen.findByText("No tasks yet"));
      expect(first.textContent).toContain(
        "Create the first one with New task.",
      );
      expect(screen.queryByText("No open tasks")).toBeNull();
      cleanup();
      projects.set(
        "10",
        project("10", "Notas", { parentId: "99", hasClosedTasks: true }),
      );
      renderPage([`/p/10?layout=${layout}`]);
      const closed = expectEmptyState(await screen.findByText("No open tasks"));
      expect(closed.textContent).not.toContain("Create the first one");
    });
  }

  test("a project that never had a task still invites the first one with a subproject below it, until the board reads the subtree", async () => {
    // NOTE: Codex r5 on fazer-ai/projects#1344. The count is the project's own, so it speaks while
    // the board reads the project alone, and the subtree's board says none is open.
    projects.set(
      "10",
      project("10", "Notas", {
        parentId: "99",
        children: [project("11", "Rascunhos", { parentId: "10" })],
      }),
    );
    renderPage(["/p/10"]);
    expectEmptyState(await screen.findByText("No tasks yet"));
    cleanup();
    renderPage(["/p/10?sub=1"]);
    expectEmptyState(await screen.findByText("No open tasks"));
  });

  test("an address with leading zeros opens the project the API answers for it", async () => {
    // NOTE: #103 r3. The API reads `/p/003` as project 3 and answers `id: "3"`; the page compared
    // that with the address and sat on its skeleton forever.
    projects.set("003", projects.get("3") as ProjectDetail);
    renderPage(["/p/003"]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Clientes" }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#289. A one-line description with a bare address used to pass for plain
  // text and be shown whole as text, with no way to reach the link: an address is formatting, so the
  // line opens like any other, and the address in it is a link.
  test("a bare address in the description is a link once it is open", async () => {
    projects.set(
      "12",
      project("12", "Site", { description: "Docs em https://fazer.ai/docs" }),
    );
    renderPage(["/p/12"]);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Docs em https://fazer.ai/docs",
      }),
    );
    expect(
      screen.getByRole("link", { name: "https://fazer.ai/docs" }),
    ).toHaveAttribute("href", "https://fazer.ai/docs");
  });

  test("one header line: the title, and the description as a one-line subtitle; the trail is not repeated in the page", async () => {
    renderPage(["/p/3"]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Clientes" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("navigation", { name: "Project path" }),
    ).toBeNull();
    expect(screen.queryByRole("link", { name: "fazer.ai" })).toBeNull();
    expect(screen.getByText("Contratos e propostas.")).toBeInTheDocument();
  });

  test("the app header's breadcrumbs carry the ancestors as links and the project as the current crumb", async () => {
    renderPage(["/p/3"], <Breadcrumbs />);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    const trail = await screen.findByRole("navigation", {
      name: "Breadcrumbs",
    });
    await waitFor(() =>
      expect(
        within(trail).getByRole("link", { name: "fazer.ai" }),
      ).toHaveAttribute("href", "/p/2"),
    );
    expect(within(trail).getByText("Clientes")).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  test("the trail comes from the project's own path: an archived project and a child of one keep theirs with archived projects hidden in the sidebar", async () => {
    projects.set(
      "20",
      project("20", "Legado", {
        parentId: "2",
        archivedAt: "2026-09-01T00:00:00.000Z",
        path: [
          { id: "2", title: "fazer.ai", color: null, icon: { kind: "color" } },
        ],
      }),
    );
    projects.set(
      "21",
      project("21", "Migração", {
        parentId: "20",
        path: [
          { id: "2", title: "fazer.ai", color: null, icon: { kind: "color" } },
          { id: "20", title: "Legado", color: null, icon: { kind: "color" } },
        ],
      }),
    );
    // NOTE: what the tree answers with "Show archived" off: no archived project in it.
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/tree": () => ({
        data: [...projects.values()].filter((p) => p.archivedAt === null),
      }),
    });
    const trailLinks = async () => {
      const trail = await screen.findByRole("navigation", {
        name: "Breadcrumbs",
      });
      return within(trail)
        .queryAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href")]);
    };

    renderPage(["/p/20"], <Breadcrumbs />);
    await screen.findByRole("heading", { level: 1, name: "Legado" });
    await waitFor(async () =>
      expect(await trailLinks()).toEqual([["fazer.ai", "/p/2"]]),
    );
    expect(
      within(screen.getByRole("navigation", { name: "Breadcrumbs" })).getByText(
        "Legado",
      ),
    ).toHaveAttribute("aria-current", "page");
    cleanup();

    renderPage(["/p/21"], <Breadcrumbs />);
    await screen.findByRole("heading", { level: 1, name: "Migração" });
    await waitFor(async () =>
      expect(await trailLinks()).toEqual([
        ["fazer.ai", "/p/2"],
        ["Legado", "/p/20"],
      ]),
    );
  });

  test("on a phone the project's trail still shows, folded to its parent with the rest behind a menu", async () => {
    projects.set(
      "21",
      project("21", "Contratos 2026", {
        parentId: "3",
        path: [
          { id: "2", title: "fazer.ai", color: null, icon: { kind: "color" } },
          { id: "3", title: "Clientes", color: null, icon: { kind: "color" } },
        ],
      }),
    );
    renderPage(["/p/21"], <Breadcrumbs />);
    await screen.findByRole("heading", { level: 1, name: "Contratos 2026" });
    const trail = await screen.findByRole("navigation", {
      name: "Breadcrumbs",
    });
    // NOTE: a page's own trail is not the desktop-only nav the other routes get.
    expect(trail).not.toHaveClass("hidden");
    const grandparent = within(trail).getByRole("link", { name: "fazer.ai" });
    expect(grandparent.closest("li")).toHaveClass("hidden", "md:flex");
    expect(
      within(trail).getByRole("link", { name: "Clientes" }).closest("li"),
    ).not.toHaveClass("hidden");
    // NOTE: the page's own heading carries the title on a phone; the crumb stays for screen readers.
    expect(within(trail).getByText("Contratos 2026").closest("li")).toHaveClass(
      "sr-only",
      "md:not-sr-only",
    );
    const more = within(trail).getByRole("button", {
      name: "Show the rest of the path",
    });
    expect(more.closest("li")).toHaveClass("md:hidden");
    act(() => {
      fireEvent.pointerDown(more, { button: 0, ctrlKey: false });
      fireEvent.click(more);
    });
    expect(
      await screen.findByRole("menuitem", { name: "fazer.ai" }),
    ).toHaveAttribute("href", "/p/2");
  });

  test("a root project's trail is only its own title, with nothing folded", async () => {
    renderPage(["/p/2"], <Breadcrumbs />);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    const trail = await screen.findByRole("navigation", {
      name: "Breadcrumbs",
    });
    expect(within(trail).queryAllByRole("link")).toEqual([]);
    expect(
      within(trail).queryByRole("button", {
        name: "Show the rest of the path",
      }),
    ).toBeNull();
  });

  test("a description with no text of its own (only an image) still has a named button that opens it", async () => {
    projects.set(
      "12",
      project("12", "Marca", {
        description: "![](https://cdn.fazer.ai/logo.png)",
      }),
    );
    renderPage(["/p/12"]);
    await screen.findByRole("heading", { level: 1, name: "Marca" });
    const subtitle = screen.getByRole("button", { name: "Show description" });
    expect(subtitle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(subtitle);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    cleanup();

    // NOTE: only blank lines is no description at all.
    projects.set("13", project("13", "Vazio", { description: "  \n\n " }));
    renderPage(["/p/13"]);
    await screen.findByRole("heading", { level: 1, name: "Vazio" });
    expect(
      screen.queryByRole("button", { name: /Show description|^$/ }),
    ).toBeNull();
  });

  test("the project's menu closed by a press on an empty area gives the focus back to its button; a press on a control keeps it there", async () => {
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    const trigger = await screen.findByRole("button", {
      name: "Actions for Clientes",
    });
    const open = () =>
      act(() => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.click(trigger);
      });
    open();
    expect(
      screen.getByRole("menuitem", { name: "Rename" }),
    ).toBeInTheDocument();
    await pressOutside(document.body, false);
    expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    open();
    const mine = await screen.findByRole("button", {
      name: "Mine and unassigned ones I created",
    });
    await pressOutside(mine, true);
    expect(screen.queryByRole("menuitem", { name: "Rename" })).toBeNull();
    expect(document.activeElement).toBe(mine);
  });

  test("expanding or folding the description moves the focus to the control that takes the pressed one's place", async () => {
    // NOTE: the pressed button goes away, and the focus went to the body (holdout note).
    renderPage(["/p/11"]);
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    const summary = screen.getByRole("button", { name: "Linha um." });
    act(() => summary.focus());
    fireEvent.click(summary);
    const less = screen.getByRole("button", { name: "Show less" });
    expect(document.activeElement).toBe(less);
    fireEvent.click(less);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Linha um." }),
    );
  });

  test("an expanded description scrolls within a capped height, and the Kanban keeps a useful height under it", async () => {
    // NOTE: a description taller than the screen took the whole page, and the Kanban's columns
    // (which fill what is left) collapsed to nothing (R6 review).
    renderPage(["/p/11?layout=kanban"]);
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    fireEvent.click(screen.getByRole("button", { name: "Linha um." }));
    const body = screen.getByRole("region", { name: "Description" });
    expect(body).toHaveClass("max-h-[40vh]", "overflow-y-auto");
    expect(body).toHaveAttribute("tabindex", "0");
    expect(body).toHaveTextContent("Linha quatro.");
    const toolbar = await screen.findByRole("toolbar");
    expect(toolbar.parentElement).toHaveClass("min-h-80", "flex-1");
    expect(toolbar.parentElement).not.toHaveClass("min-h-0");
  });

  test("a description opens collapsed to its first line and expands in place; without one it takes no space", async () => {
    // NOTE: verifier round (r39 review-loop) — collapsed shows exactly its first line, never a
    // partial second one, whatever its length. #81 made that line the subtitle itself: a click on
    // it opens the rest in place.
    renderPage(["/p/11"]);
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    const subtitle = screen.getByRole("button", { name: "Linha um." });
    expect(subtitle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Linha dois.")).toBeNull();
    fireEvent.click(subtitle);
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByText("Linha dois.")).toBeInTheDocument();
    expect(screen.getByText("Linha quatro.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.queryByText("Linha dois.")).toBeNull();
    cleanup();

    renderPage(["/p/2"]);
    const heading = await screen.findByRole("heading", {
      level: 1,
      name: "fazer.ai",
    });
    // NOTE: the menu and the thread's button (fazer-ai/projects#340); nothing for a description.
    expect(
      [...(heading.closest("header")?.querySelectorAll("button") ?? [])].map(
        (button) => button.getAttribute("aria-label"),
      ),
    ).toEqual(["Actions for fazer.ai", "Comments"]);
  });

  test("add and edit description, rename and color live in the ⋯ menu", async () => {
    renderPage(["/p/2"]);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    await pickFromMenu("fazer.ai", "Add description");
    expect(
      await screen.findByRole("dialog", { name: "Project description" }),
    ).toBeInTheDocument();
    cleanup();

    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    const trigger = await screen.findByRole("button", {
      name: "Actions for Clientes",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    for (const item of [
      "Rename",
      "Edit description",
      "Color",
      "Move to…",
      "Merge into…",
      "Archive",
    ]) {
      expect(screen.getByRole("menuitem", { name: item })).toBeInTheDocument();
    }
  });

  test("an archived project unarchives from the ⋯ menu, with no separate button", async () => {
    projects.set(
      "2",
      project("2", "fazer.ai", { archivedAt: "2026-09-01T00:00:00.000Z" }),
    );
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/projects/:id/unarchive": (call: FakeCall) => {
        const found = projects.get(idOf(call)) as ProjectDetail;
        const next = { ...found, archivedAt: null };
        projects.set(found.id, next);
        return next;
      },
    });
    renderPage(["/p/2"]);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    expect(screen.getByText("Archived")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unarchive" })).toBeNull();
    await pickFromMenu("fazer.ai", "Unarchive");
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.method === "POST" &&
            call.path === "/api/v1/projects/2/unarchive",
        ),
      ).toBe(true),
    );
  });

  test("the Inbox's own page keeps rename, color, icon and description in its menu, and nothing structural", async () => {
    projects.set(
      "20",
      project("20", "Inbox", { kind: "PERSONAL", isPrivate: true }),
    );
    renderPage(["/p/20"]);
    await screen.findByRole("heading", { level: 1, name: "Inbox" });
    const trigger = await screen.findByRole("button", {
      name: "Actions for Inbox",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Rename", "Add description", "Color", "Icon"]);
  });

  test("the description editor is disabled while a save is in flight, so an edit made then is not silently dropped", async () => {
    // NOTE: `onSave` captures `text` at the moment `handleSubmit` runs; typing while that request
    // is pending only changes what's on screen, and a successful save then closes the modal,
    // discarding that edit as if it had gone through (round 10 review).
    const gate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "PATCH /api/v1/projects/:id": async (call: FakeCall) => {
        await gate.promise;
        const found = projects.get(idOf(call));
        if (!found) return notFound();
        const next = patched(found, call.body as Partial<ProjectDetail>);
        projects.set(found.id, next);
        return next;
      },
    });
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await pickFromMenu("Clientes", "Edit description");
    const dialog = await screen.findByRole("dialog", {
      name: "Project description",
    });
    const editor = within(dialog).getByRole("textbox", {
      name: "Description",
    });
    fireEvent.change(editor, { target: { value: "Novo texto." } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(editor).toBeDisabled());
    fireEvent.change(editor, { target: { value: "Nunca enviado." } });
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Project description" }),
      ).toBeNull(),
    );
    expect(screen.getByText("Novo texto.")).toBeInTheDocument();
    expect(screen.queryByText("Nunca enviado.")).toBeNull();
    const patch = api.calls.find((call) => call.method === "PATCH");
    expect(patch?.body).toEqual({ description: "Novo texto." });
  });

  // NOTE: fazer-ai/projects#66, Codex r1. When a write lands but its answer is cut mid-body, the
  // toast asks to check whether the change was made; the open page must then show what landed, not
  // the value from before, and the editor reopened over it must start from it too. Rereading only
  // the tree left the page on its own copy, which reloads on the tree's revision.
  async function closeDialog(name: string) {
    const dialog = screen.getByRole("dialog", { name });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    });
    const discard = screen.queryByRole("button", { name: "Discard" });
    if (discard) {
      await act(async () => {
        fireEvent.click(discard);
      });
    }
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name })).toBeNull(),
    );
  }

  function cutAfterWriting() {
    return (call: FakeCall) => {
      const found = projects.get(idOf(call));
      if (!found) return notFound();
      const next = patched(found, call.body as Partial<ProjectDetail>);
      projects.set(found.id, next);
      return cutMidBody(200, next);
    };
  }

  test("a description saved but whose answer was cut shows on the page, and the reopened editor starts from it", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "PATCH /api/v1/projects/:id": cutAfterWriting(),
    });
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await pickFromMenu("Clientes", "Edit description");
    const dialog = await screen.findByRole("dialog", {
      name: "Project description",
    });
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Description" }),
      {
        target: { value: "Novo texto." },
      },
    );
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    expect(
      await findToast(
        "The connection dropped before the answer arrived. Check whether the change was made before trying again.",
      ),
    ).toBeInTheDocument();
    await closeDialog("Project description");
    await waitFor(() =>
      expect(screen.getByText("Novo texto.")).toBeInTheDocument(),
    );
    expect(screen.queryByText("Contratos e propostas.")).toBeNull();

    await pickFromMenu("Clientes", "Edit description");
    const reopened = await screen.findByRole("dialog", {
      name: "Project description",
    });
    expect(
      within(reopened).getByRole("textbox", { name: "Description" }),
    ).toHaveValue("Novo texto.");
  });

  // NOTE: fazer-ai/projects#204. The header tells a project that decides its own people (Private at
  // the root, Restricted below it) from one closed by its branch, which names the ancestor its
  // access comes from when the reader sees it.
  test("the header tells private, restricted and inherited access apart", async () => {
    projects.set(
      "6",
      project("6", "Sigilo", { isPrivate: true, visibility: "members" }),
    );
    projects.set(
      "7",
      project("7", "Contratos", {
        parentId: "6",
        access: "INHERIT",
        visibility: "members",
        parentVisibility: "members",
        accessFromId: "6",
        path: [
          { id: "6", title: "Sigilo", color: null, icon: { kind: "color" } },
        ],
      }),
    );
    projects.set(
      "8",
      project("8", "Restrito", {
        parentId: "6",
        isPrivate: true,
        access: "RESTRICTED",
        visibility: "members",
        parentVisibility: "members",
        path: [
          { id: "6", title: "Sigilo", color: null, icon: { kind: "color" } },
        ],
      }),
    );
    const header = async (title: string) =>
      (await screen.findByRole("heading", { level: 1, name: title }))
        .parentElement as HTMLElement;

    renderPage(["/p/6"]);
    expect(await header("Sigilo")).toHaveTextContent("Private");
    cleanup();
    renderPage(["/p/7"]);
    expect(await header("Contratos")).toHaveTextContent(
      "Inherits private access from Sigilo",
    );
    cleanup();
    renderPage(["/p/8"]);
    const restricted = await header("Restrito");
    expect(restricted).toHaveTextContent("Restricted");
    expect(restricted).not.toHaveTextContent("Private");
  });

  test("privacy saved but whose answer was cut shows on the page, and the reopened dialog starts from it", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": () => ({ data: [] }),
      "PATCH /api/v1/projects/:id": cutAfterWriting(),
    });
    renderPage(["/p/2"]);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    expect(screen.queryByText("Private")).toBeNull();
    await pickFromMenu("fazer.ai", "Privacy and members");
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    fireEvent.click(
      await within(dialog).findByRole("switch", { name: "Private project" }),
    );
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    expect(
      await findToast(
        "The connection dropped before the answer arrived. Check whether the change was made before trying again.",
      ),
    ).toBeInTheDocument();
    await closeDialog("Privacy and members");
    await waitFor(() =>
      expect(screen.getByText("Private")).toBeInTheDocument(),
    );

    await pickFromMenu("fazer.ai", "Privacy and members");
    const reopened = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    expect(
      await within(reopened).findByRole("switch", { name: "Private project" }),
    ).toBeChecked();
  });

  test("the description editor's Cancel button closes the dialog without throwing", async () => {
    // NOTE: `onClick={requestClose}` (bare) hands the click's SyntheticEvent through as
    // `requestClose`'s `action` argument, which is truthy but not callable — `requestClose`
    // would try to call the event itself and throw. Fixed to `onClick={() => requestClose()}`
    // across all five modals that had it (round 12 review); this pins the one behind
    // `ProjectDescriptionModal`'s own Cancel button.
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await pickFromMenu("Clientes", "Edit description");
    const dialog = await screen.findByRole("dialog", {
      name: "Project description",
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Project description" }),
      ).toBeNull(),
    );
  });

  test("a project the caller cannot see is not found, the same as one that does not exist", async () => {
    renderPage(["/p/404"]);
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to the home page" }),
    ).toHaveAttribute("href", "/");
  });

  test("an id no project can have is not found without asking the server", async () => {
    renderPage(["/p/abc"]);
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
    expect(
      api.calls.some((call) => call.path.startsWith("/api/v1/projects/abc")),
    ).toBe(false);
  });

  test("a merged project redirects to its target with a notice, and Back skips it", async () => {
    const router = renderPage(["/p/2", "/p/9?layout=kanban"]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/p/3?layout=kanban",
      ),
    );
    const notice = await screen.findByText(
      "“Antigo” was merged into this project, so its link now opens here.",
    );
    // NOTE: one line from `sm` up; on a phone it wraps instead of being cut (holdout note).
    expect(notice).toHaveClass("sm:truncate");
    expect(notice).not.toHaveClass("truncate");
    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("location")).toHaveTextContent("/p/2");
  });

  // NOTE: fazer-ai/projects#371. Merged into a project this reader cannot see, the detail comes with
  // `merged: true` and no target: there is nowhere to send them, so it reads as not found, which is
  // where following the merge used to end.
  test("a project merged into one the reader cannot see reads as not found, and stays put", async () => {
    projects.set(
      "12",
      project("12", "Fundido", {
        mergedIntoId: null,
        merged: true,
        archivedAt: "2026-09-01T00:00:00.000Z",
      }),
    );
    renderPage(["/p/12"]);
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/p/12");
    expect(
      screen.queryByRole("heading", { level: 1, name: "Fundido" }),
    ).toBeNull();
  });

  test("the layout comes from the URL and switching it writes the URL", async () => {
    renderPage(["/p/3?layout=kanban"]);
    const kanban = await screen.findByRole("radio", { name: "Kanban" });
    expect(kanban).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/p/3?layout=list",
    );
    expect(screen.getByRole("radio", { name: "List" })).toBeChecked();
  });

  test("an unknown layout falls back to the list; the Gantt is a known one (#89)", async () => {
    renderPage(["/p/3?layout=timeline"]);
    expect(await screen.findByRole("radio", { name: "List" })).toBeChecked();
    cleanup();
    renderPage(["/p/3?layout=gantt"]);
    expect(await screen.findByRole("radio", { name: "Gantt" })).toBeChecked();
  });

  test("a failed load offers a retry that loads the project", async () => {
    failDetail = true;
    renderPage(["/p/3"]);
    const retry = await screen.findByRole("button", { name: "Retry" });
    failDetail = false;
    fireEvent.click(retry);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Clientes" }),
    ).toBeInTheDocument();
  });

  test("renaming from the ⋯ menu sends only the title and the page shows the new one", async () => {
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await pickFromMenu("Clientes", "Rename");
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Clientes ativos" },
    });
    await act(async () => {
      fireEvent.submit(
        within(dialog)
          .getByRole("textbox", { name: "Name" })
          .closest("form") as HTMLFormElement,
      );
    });
    expect(
      await screen.findByRole("heading", { level: 1, name: "Clientes ativos" }),
    ).toBeInTheDocument();
    const patches = api.calls.filter((call) => call.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]?.body).toEqual({ title: "Clientes ativos" });
  });

  test("deleting the open project leaves for its parent, or home when the parent is hidden", async () => {
    renderPage(["/p/3"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await deleteFromMenu("Clientes");
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/p\/2$/),
    );
    expect(
      readAfter("DELETE", "/api/v1/projects/3", "/api/v1/projects/3"),
    ).toEqual([]);
    cleanup();

    renderPage(["/p/10"]);
    await screen.findByRole("heading", { level: 1, name: "Notas" });
    await deleteFromMenu("Notas");
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(/^\/$/),
    );
  });

  test("merging the open project from its own menu lands on the target with the notice, without reading it again", async () => {
    const router = renderPage(["/p/10", "/p/3?layout=kanban"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await pickFromMenu("Clientes", "Merge into…");
    const picker = await screen.findByRole("dialog", {
      name: "Merge “Clientes” into…",
    });
    fireEvent.click(within(picker).getByRole("radio", { name: /^fazer\.ai/ }));
    await act(async () => {
      fireEvent.click(within(picker).getByRole("button", { name: "Continue" }));
    });
    const confirm = await screen.findByRole("dialog", {
      name: "Merge “Clientes” into “fazer.ai”?",
    });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Merge" }));
    });

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        /^\/p\/2\?layout=kanban$/,
      ),
    );
    expect(
      await screen.findByText(
        "“Clientes” was merged into this project, so its link now opens here.",
      ),
    ).toBeInTheDocument();
    expect(
      readAfter("POST", "/api/v1/projects/3/merge", "/api/v1/projects/3"),
    ).toEqual([]);
    await act(async () => {
      await router.navigate(-1);
    });
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/p\/10$/);
  });

  test("a slow answer for the project left behind never replaces the one now open", async () => {
    const slow = released();
    held.set("2", slow.promise);
    const router = renderPage(["/p/2"]);
    await act(async () => {
      await router.navigate("/p/3");
    });
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await act(async () => {
      slow.release();
      await slow.promise;
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/projects/2"),
      ).toHaveLength(1),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      screen.getByRole("heading", { level: 1, name: "Clientes" }),
    ).toBeInTheDocument();
  });

  test("a task write refreshes this project's own openCount, so a newly-created task disables Delete", async () => {
    // NOTE: only a real TasksLiveProvider tells the difference the finding was about: the tree's
    // `revision` (what the shared `renderPage` reacts to) never bumps on a task write, only
    // `useTasksLive().invalidate()` does.
    let live: () => Promise<void> = async () => {};
    function LiveHandle() {
      const { invalidate } = useTasksLive();
      live = invalidate;
      return null;
    }
    // NOTE: the shared fixture parents "Clientes" (id "3") under "fazer.ai", which alone makes
    // Delete permanently disabled (a project with a sub-project is never deletable). This test is
    // about the openCount refresh specifically, so it needs "fazer.ai" childless to see Delete
    // toggle on that signal alone.
    projects.delete("3");
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
    });
    const router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
              <LocationProbe />
            </ProjectActionsProvider>
          ),
        },
        { path: "*", element: <LocationProbe /> },
      ],
      { initialEntries: ["/p/2"] },
    );
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <LiveHandle />
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <RouterProvider router={router} />
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );

    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    const trigger = await screen.findByRole("button", {
      name: "Actions for fazer.ai",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    expect(
      screen.getByRole("menuitem", { name: /^Delete/ }),
    ).not.toHaveAttribute("aria-disabled");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // NOTE: a task landing in "fazer.ai" from anywhere (the board here, a create elsewhere) is
    // what this page must catch up with; simulate the write already having happened server-side
    // and only fire the live signal, the same as a WebSocket `tasks.changed` would.
    (projects.get("2") as ProjectDetail).openCount = 1;
    const before = api.calls.filter(
      (call) => call.path === "/api/v1/projects/2",
    ).length;
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/projects/2").length,
      ).toBeGreaterThan(before),
    );

    const trigger2 = screen.getByRole("button", {
      name: "Actions for fazer.ai",
    });
    act(() => {
      fireEvent.pointerDown(trigger2, { button: 0, ctrlKey: false });
      fireEvent.click(trigger2);
    });
    expect(screen.getByRole("menuitem", { name: /^Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  test("renaming the project's own title from its menu invalidates open task views too", async () => {
    // NOTE: same class as the openCount test above, for the page header's "Rename" (#81 moved it
    // into the ⋯ menu, so it is `submitForm`'s rename now): a rename changes `task.project.title`,
    // embedded in every task the project owns, but the write has nothing of its own to tell an open
    // task list to reread — only the tree's own revision moves. `affectsTasks` is the fix
    // merge/delete already needed for the same reason (round 16 review).
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
    });
    const router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
              <LocationProbe />
            </ProjectActionsProvider>
          ),
        },
        { path: "*", element: <LocationProbe /> },
      ],
      { initialEntries: ["/p/2"] },
    );
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <RouterProvider router={router} />
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    const before = api.calls.filter(
      (call) => call.path === "/api/v1/views/counts",
    ).length;
    await pickFromMenu("fazer.ai", "Rename");
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "fazer.ai 2" } });
    await act(async () => {
      fireEvent.submit(name.closest("form") as HTMLFormElement);
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/views/counts").length,
      ).toBeGreaterThan(before),
    );
  });
});

// NOTE: #113. The counters, the project tree and the project read at once on a new tab, the socket
// opened a moment later, and its open read all three again about 300 ms after: two reads of each
// per load. Their first read now waits for the socket, as the board's search does (#102, #103).
describe("one read of each resource per load, across the socket's open", () => {
  function renderLive(entry: string) {
    const sockets = fakeSockets();
    const router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
              <LocationProbe />
            </ProjectActionsProvider>
          ),
        },
        { path: "*", element: <LocationProbe /> },
      ],
      { initialEntries: [entry] },
    );
    render(
      <MeContext.Provider
        value={{
          me: undefined,
          timezone: "America/Sao_Paulo",
          refresh: async () => {},
        }}
      >
        <TooltipPrimitive.Provider>
          <ToastProvider>
            <TasksLiveProvider enabled socket={sockets.factory} pace={UNPACED}>
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <PageTrailProvider>
                    <RouterProvider router={router} />
                  </PageTrailProvider>
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </ToastProvider>
        </TooltipPrimitive.Provider>
      </MeContext.Provider>,
    );
    return { sockets, router };
  }

  const reads = () => {
    const count = (path: string) =>
      api.calls.filter((call) => call.method === "GET" && call.path === path)
        .length;
    return {
      counts: count("/api/v1/views/counts"),
      tree: count("/api/v1/projects/tree"),
      project: count("/api/v1/projects/3"),
      search: api.calls.filter((call) => call.path === "/api/v1/tasks/search")
        .length,
    };
  };

  const idle = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });

  beforeEach(() => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
    });
  });

  test("the counters, the tree and the project wait for the socket and are read once", async () => {
    const { sockets } = renderLive("/p/3");
    await waitFor(() => expect(sockets.opened).toHaveLength(1));
    await idle(50);
    expect(reads()).toEqual({ counts: 0, tree: 0, project: 0, search: 0 });
    act(() => sockets.opened[0]?.open());
    expect(
      await screen.findByRole("heading", { name: "Clientes" }),
    ).toBeInTheDocument();
    await idle(LIVE_DEBOUNCE_MS + 200);
    expect(reads()).toEqual({ counts: 1, tree: 1, project: 1, search: 1 });
  });

  test("a first read still waiting for the socket does not land over the address that replaced it", async () => {
    const { sockets, router } = renderLive("/p/3");
    await waitFor(() => expect(sockets.opened).toHaveLength(1));
    await act(async () => {
      await router.navigate("/p/abc");
    });
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
    act(() => sockets.opened[0]?.open());
    await idle(LIVE_DEBOUNCE_MS + 200);
    expect(screen.getByText("Project not found")).toBeInTheDocument();
    expect(reads().project).toBe(0);
  });
});

// fazer-ai/projects#69: every task invalidation reads the open project again, and a failed reread
// set the page to its full error screen, which unmounted the header and the board and lost a title
// typed in the board's "New task" row. Once the project is on screen, a failed background read keeps
// it (and the draft) and a notice says the page may be out of date until a read works again; only the
// first load falls back to the error screen, and a 404 still means the project is gone.
describe("a background reread of the open project that fails (#69)", () => {
  let live: () => Promise<void> = async () => {};
  let detailAnswer: "ok" | "500" | "drop" | "cut" | "404" = "ok";
  let router: ReturnType<typeof createMemoryRouter>;
  const STALE =
    "Could not refresh the project, so what you see may be out of date.";

  function LiveHandle() {
    const { invalidate } = useTasksLive();
    live = invalidate;
    return null;
  }

  beforeEach(() => {
    detailAnswer = "ok";
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/projects/:id": async (call: FakeCall) => {
        await held.get(idOf(call));
        const found = projects.get(idOf(call));
        if (detailAnswer === "500") return reply(500, { error: "boom" });
        if (detailAnswer === "drop") throw new TypeError("Failed to fetch");
        if (detailAnswer === "cut") return cutMidBody(200, found);
        if (detailAnswer === "404") return notFound();
        return found ?? notFound();
      },
    });
    router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
            </ProjectActionsProvider>
          ),
        },
        { path: "/elsewhere", element: <h1>Elsewhere</h1> },
      ],
      { initialEntries: ["/p/3"] },
    );
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <LiveHandle />
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <RouterProvider router={router} />
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
  });

  async function typeDraft(title: string) {
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    fireEvent.click(await screen.findByRole("button", { name: "New task" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New task" }), {
      target: { value: title },
    });
  }
  async function reread() {
    const before = api.calls.filter(
      (call) => call.path === "/api/v1/projects/3",
    ).length;
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/projects/3").length,
      ).toBeGreaterThan(before),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  for (const answer of ["500", "drop", "cut"] as const) {
    test(`a ${answer === "500" ? "5xx" : answer === "drop" ? "read nobody answered" : "read cut mid-body"} keeps the project and the draft on screen and says so`, async () => {
      await typeDraft("Rascunho");
      detailAnswer = answer;
      await reread();
      expect(
        screen.getByRole("heading", { level: 1, name: "Clientes" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "New task" })).toHaveValue(
        "Rascunho",
      );
      expect(screen.queryByText("Could not load the project.")).toBeNull();
      expect(await screen.findByText(STALE)).toBeInTheDocument();
    });
  }

  test("the notice stays through failures in a row, and the next good read removes it and shows the fresh project", async () => {
    await typeDraft("Rascunho");
    for (const answer of ["500", "drop", "cut"] as const) {
      detailAnswer = answer;
      await reread();
    }
    expect(screen.getByRole("textbox", { name: "New task" })).toHaveValue(
      "Rascunho",
    );
    expect(screen.getAllByText(STALE)).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent(STALE);
    detailAnswer = "ok";
    projects.set("3", {
      ...(projects.get("3") as ProjectDetail),
      title: "Clientes ativos",
    });
    await reread();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Clientes ativos" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(STALE)).toBeNull();
    expect(screen.getByRole("textbox", { name: "New task" })).toHaveValue(
      "Rascunho",
    );
  });

  test("after a good read, the next failure shows the notice again", async () => {
    await typeDraft("Rascunho");
    detailAnswer = "500";
    await reread();
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    detailAnswer = "ok";
    await reread();
    await waitFor(() => expect(screen.queryByText(STALE)).toBeNull());
    detailAnswer = "500";
    await reread();
    expect(await screen.findByText(STALE)).toBeInTheDocument();
  });

  test("the notice's Retry reads the project again, and a read that works removes it", async () => {
    await typeDraft("Rascunho");
    detailAnswer = "500";
    await reread();
    const notice = await screen.findByRole("alert");
    const before = api.calls.filter(
      (call) => call.path === "/api/v1/projects/3",
    ).length;
    detailAnswer = "ok";
    fireEvent.click(within(notice).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(STALE)).toBeNull());
    expect(
      api.calls.filter((call) => call.path === "/api/v1/projects/3").length,
    ).toBeGreaterThan(before);
    expect(screen.getByRole("textbox", { name: "New task" })).toHaveValue(
      "Rascunho",
    );
  });

  test("a failed first read of a project, even one opened while another was on screen, shows the error screen", async () => {
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    const hold = released();
    held.set("2", hold.promise);
    await act(async () => {
      await router.navigate("/p/2");
    });
    // NOTE: back to the project that was on screen before "fazer.ai" answered: the page shows the
    // skeleton, so this read is a first read again, and its failure cannot hide behind a toast.
    detailAnswer = "500";
    await act(async () => {
      await router.navigate("/p/3");
    });
    hold.release();
    expect(
      await screen.findByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(STALE)).toBeNull();
  });

  test("a failed reread after a 404 is not a refresh of a project on screen", async () => {
    await typeDraft("Rascunho");
    detailAnswer = "404";
    await reread();
    await screen.findByText("Project not found");
    detailAnswer = "500";
    await act(async () => {
      await live();
    });
    expect(
      await screen.findByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(STALE)).toBeNull();
  });

  test("a failed read of a project reopened from an invalid address shows the error screen", async () => {
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    await act(async () => {
      await router.navigate("/p/abc");
    });
    await screen.findByText("Project not found");
    detailAnswer = "500";
    await act(async () => {
      await router.navigate("/p/3");
    });
    expect(
      await screen.findByRole("button", { name: "Retry" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Project not found")).toBeNull();
    expect(screen.queryByText(STALE)).toBeNull();
  });

  for (const leave of ["another page", "another project"] as const) {
    test(`a reread that fails after the reader left for ${leave} says nothing`, async () => {
      await screen.findByRole("heading", { level: 1, name: "Clientes" });
      const hold = released();
      held.set("3", hold.promise);
      const reads = () =>
        api.calls.filter((call) => call.path === "/api/v1/projects/3").length;
      const before = reads();
      await act(async () => {
        void live();
      });
      await waitFor(() => expect(reads()).toBe(before + 1));
      await act(async () => {
        await router.navigate(leave === "another page" ? "/elsewhere" : "/p/2");
      });
      await screen.findByRole("heading", {
        level: 1,
        name: leave === "another page" ? "Elsewhere" : "fazer.ai",
      });
      detailAnswer = "500";
      await act(async () => {
        hold.release();
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(screen.queryByText(STALE)).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    });
  }

  test("a 404 on the reread still shows the project is gone", async () => {
    await typeDraft("Rascunho");
    detailAnswer = "404";
    await reread();
    expect(await screen.findByText("Project not found")).toBeInTheDocument();
  });
});

// fazer-ai/projects#137: the description block was keyed by its text, so a reread that brought
// another client's edit remounted it, and a reader who had opened it saw it fold back to its first
// line. The edit now updates the text in place; opening another project still starts folded.
describe("the description when another client edits it (#137)", () => {
  let live: () => Promise<void> = async () => {};
  let router: ReturnType<typeof createMemoryRouter>;

  function LiveHandle() {
    const { invalidate } = useTasksLive();
    live = invalidate;
    return null;
  }

  beforeEach(() => {
    router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
            </ProjectActionsProvider>
          ),
        },
      ],
      { initialEntries: ["/p/11"] },
    );
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <LiveHandle />
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <RouterProvider router={router} />
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
  });

  async function remoteEdit(description: string) {
    projects.set("11", {
      ...(projects.get("11") as ProjectDetail),
      description,
    });
    await act(async () => {
      await live();
    });
  }

  test("an open description stays open and shows the new text", async () => {
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    fireEvent.click(screen.getByRole("button", { name: "Linha um." }));
    await remoteEdit("Linha um revista.\n\nLinha dois.\n\nLinha cinco.");
    expect(await screen.findByText("Linha cinco.")).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "Description" }),
    ).toHaveTextContent("Linha um revista.");
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  test("a folded description stays folded and shows the new first line", async () => {
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    await remoteEdit("Linha um revista.\n\nLinha dois.");
    expect(
      await screen.findByRole("button", { name: "Linha um revista." }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Description" })).toBeNull();
  });

  test("another project's description opens folded", async () => {
    projects.set("3", {
      ...(projects.get("3") as ProjectDetail),
      description: "Contratos e propostas.\n\nMinutas.",
    });
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    fireEvent.click(screen.getByRole("button", { name: "Linha um." }));
    await act(async () => {
      await router.navigate("/p/3");
    });
    expect(
      await screen.findByRole("button", { name: "Contratos e propostas." }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("region", { name: "Description" })).toBeNull();
  });

  // NOTE: fazer-ai/projects#143. Shortened below what the line shows whole, an open description has
  // nothing left to fold: "Show less" goes away with the text still on screen.
  test("an open description that another client shortens to one short line loses its Show less", async () => {
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    fireEvent.click(screen.getByRole("button", { name: "Linha um." }));
    screen.getByRole("button", { name: "Show less" }).focus();
    await remoteEdit("Curta-5");
    expect(await screen.findByText("Curta-5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
    // NOTE: the focus the button held goes to the line that took its place, not to the page.
    expect(document.activeElement).toBe(screen.getByText("Curta-5"));
  });

  // NOTE: Codex r1 on #147. "Show less" pressed by hand goes away holding the focus, which moves to
  // "Show more"; a reader who then went elsewhere keeps their focus when a remote edit shortens it.
  test("a description folded by hand and then left takes no focus back when another client shortens it", async () => {
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    fireEvent.click(screen.getByRole("button", { name: "Linha um." }));
    const less = screen.getByRole("button", { name: "Show less" });
    less.focus();
    fireEvent.click(less);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Linha um." }),
      ),
    );
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    elsewhere.focus();
    await remoteEdit("Curta-5");
    expect(await screen.findByText("Curta-5")).toBeInTheDocument();
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  test("a focused Show more that another client's edit makes unnecessary hands its focus to the line", async () => {
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    screen.getByRole("button", { name: "Linha um." }).focus();
    await remoteEdit("Curta-5");
    expect(await screen.findByText("Curta-5")).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByText("Curta-5"));
  });

  test("a Show less the reader had already left takes no focus with it when it goes", async () => {
    await screen.findByRole("heading", { level: 1, name: "Onboarding" });
    fireEvent.click(screen.getByRole("button", { name: "Linha um." }));
    screen.getByRole("button", { name: "Show less" }).focus();
    const region = screen.getByRole("region", { name: "Description" });
    region.focus();
    await remoteEdit("Curta-5");
    expect(await screen.findByText("Curta-5")).toBeInTheDocument();
    expect(document.activeElement).not.toBe(screen.getByText("Curta-5"));
  });
});

// NOTE: fazer-ai/projects#143. The collapsed line is the description's first line as plain text,
// truncated. When that line already shows it whole there is nothing to expand, so neither "Show
// more" (the line as a button) nor "Show less" is offered. Whether the truncation cuts it is read
// from a hidden copy of the line (`data-description-probe`); happy-dom lays nothing out, so the
// test says how wide the text is against the room it has.
describe("a description the line shows whole (#143)", () => {
  let textWidth = 0;
  const probeOnly = (value: () => number) =>
    function (this: HTMLElement) {
      return this.hasAttribute("data-description-probe") ? value() : 0;
    };
  let observers: Array<() => void> = [];
  const RealResizeObserver = globalThis.ResizeObserver;
  // NOTE: happy-dom defines `clientWidth` on HTMLElement.prototype itself, so deleting the stand-in
  // took the real getter with it: every later file read `undefined`, and the Gantt's day window went
  // NaN (#151). The real descriptors are put back instead.
  const MEASURED = ["scrollWidth", "clientWidth"] as const;
  const originals = MEASURED.map(
    (name) =>
      [
        name,
        Object.getOwnPropertyDescriptor(HTMLElement.prototype, name),
      ] as const,
  );

  beforeEach(() => {
    textWidth = 0;
    observers = [];
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get: probeOnly(() => textWidth),
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: probeOnly(() => 500),
    });
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: () => void) {}
      // NOTE: only the description's copy is driven by the test; the board's toolbar watches
      // its own elements, with entries this stand-in does not make.
      observe(node: Element) {
        if (node.hasAttribute("data-description-probe")) {
          observers.push(this.callback);
        }
      }
      unobserve() {}
      disconnect() {
        observers = observers.filter((callback) => callback !== this.callback);
      }
    } as unknown as typeof ResizeObserver;
  });

  afterEach(() => {
    for (const [name, original] of originals) {
      if (original)
        Object.defineProperty(HTMLElement.prototype, name, original);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    }
    globalThis.ResizeObserver = RealResizeObserver;
  });

  function withDescription(description: string) {
    projects.set("30", project("30", "Curto", { description }));
    renderPage(["/p/30"]);
    return screen.findByRole("heading", { level: 1, name: "Curto" });
  }

  // NOTE: with the live provider, so a reread can bring another client's edit, as in #137's block.
  let live: () => Promise<void> = async () => {};
  function LiveHandle() {
    const { invalidate } = useTasksLive();
    live = invalidate;
    return null;
  }
  function withLiveDescription(description: string) {
    projects.set("30", project("30", "Curto", { description }));
    const router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
            </ProjectActionsProvider>
          ),
        },
      ],
      { initialEntries: ["/p/30"] },
    );
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <LiveHandle />
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <RouterProvider router={router} />
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    return screen.findByRole("heading", { level: 1, name: "Curto" });
  }
  async function remoteEdit(description: string) {
    projects.set("30", {
      ...(projects.get("30") as ProjectDetail),
      description,
    });
    await act(async () => {
      await live();
    });
  }

  test("a short line of plain text is shown whole, with no Show more or Show less", async () => {
    textWidth = 60;
    await withDescription("Curta-5");
    expect(screen.getByText("Curta-5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Show description" }),
    ).toBeNull();
  });

  test("a line exactly as wide as its room is not cut", async () => {
    textWidth = 500;
    await withDescription("Curta-5");
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
  });

  // NOTE: new text in a copy of the same width fires no resize, so the cut is read again on every
  // change of the text too.
  test("a long line another client shortens stops being a Show more without any resize", async () => {
    const long = "Uma linha comprida demais para caber no subtítulo";
    textWidth = 900;
    await withLiveDescription(long);
    expect(screen.getByRole("button", { name: long })).toBeInTheDocument();
    textWidth = 60;
    await remoteEdit("Curta-5");
    expect(await screen.findByText("Curta-5")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
  });

  test("one line the truncation cuts still opens in place and folds back", async () => {
    textWidth = 900;
    const long = "Uma linha comprida demais para caber no subtítulo";
    await withDescription(long);
    fireEvent.click(screen.getByRole("button", { name: long }));
    expect(
      screen.getByRole("region", { name: "Description" }),
    ).toHaveTextContent(long);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(screen.getByRole("button", { name: long })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  test("a short line with formatting the plain line drops still opens, to show it formatted", async () => {
    textWidth = 60;
    await withDescription("**Negrito** curto");
    fireEvent.click(screen.getByRole("button", { name: "Negrito curto" }));
    expect(
      screen
        .getByRole("region", { name: "Description" })
        .querySelector("strong"),
    ).toHaveTextContent("Negrito");
  });

  // NOTE: Codex r1 on #147. Four spaces or a tab in front make a code block, which the plain line
  // would show as ordinary text.
  test.each([
    ["four spaces", "    hello"],
    ["a tab", "\thello"],
  ])(
    "a short line indented by %s is a code block, and still opens to show it",
    async (_label, description) => {
      textWidth = 60;
      await withDescription(description);
      fireEvent.click(screen.getByRole("button", { name: "hello" }));
      expect(
        screen
          .getByRole("region", { name: "Description" })
          .querySelector("pre"),
      ).toHaveTextContent("hello");
    },
  );

  // NOTE: Codex r2 on #147. Plain text is an allowlist (letters, digits, spaces and . , ; : ! ? ' "
  // ( ) / - in the middle of the line); anything else keeps the control, since the rendered
  // description may make something of it the plain line would not show.
  const descriptionControl = () =>
    document.querySelector(
      "header button[aria-expanded='false']:not([aria-haspopup])",
    );

  test.each([
    ["strikethrough", "~obsolete~"],
    ["an entity", "&#x1F680; Launch"],
  ])(
    "a short line with %s, which the rendered description turns into something else, still opens",
    async (_label, description) => {
      textWidth = 60;
      await withDescription(description);
      expect(descriptionControl()).not.toBeNull();
    },
  );

  test.each([
    "~",
    "*",
    "_",
    "`",
    "#",
    ">",
    "[",
    "]",
    "<",
    "&",
    "|",
    "\\",
    "@",
    "=",
    "+",
    "🚀",
  ])("a short line with %s keeps its Show more", async (character) => {
    textWidth = 60;
    await withDescription(`Curta ${character} 5`);
    expect(descriptionControl()).not.toBeNull();
  });

  test.each([
    ["a dash", "- item"],
    ["a number and a dot", "1. item"],
    ["a number and a parenthesis", "2) item"],
    ["a space", " Curta-5"],
  ])(
    "a short line that starts with %s keeps its Show more",
    async (_label, description) => {
      textWidth = 60;
      await withDescription(description);
      expect(descriptionControl()).not.toBeNull();
    },
  );

  test("the harmless punctuation, and letters of any script, are shown whole", async () => {
    textWidth = 60;
    // NOTE: "é" as e and a combining accent, a mark of its own.
    await withDescription(
      `Ação 2: "ok", (sim); não! e/ou 'já'? Fim-5. Ωμέγα cafe\u0301`,
    );
    expect(descriptionControl()).toBeNull();
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
  });

  test("blank lines before a short line are not an indent: it is still shown whole", async () => {
    textWidth = 60;
    await withDescription("\n\nCurta-5");
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
    expect(screen.getByText("Curta-5")).toBeInTheDocument();
  });

  test("a short line with a mention, which the plain line would not mark, still opens", async () => {
    textWidth = 60;
    await withDescription("Com @gabriel");
    fireEvent.click(screen.getByRole("button", { name: "Com @gabriel" }));
    expect(
      screen
        .getByRole("region", { name: "Description" })
        .querySelector("[data-mention]"),
    ).toHaveTextContent("@gabriel");
  });

  test("a line that stops fitting when its room shrinks becomes a Show more, and one that fits again goes back", async () => {
    textWidth = 60;
    await withDescription("Curta-5");
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
    textWidth = 900;
    act(() => {
      for (const callback of observers) callback();
    });
    expect(screen.getByRole("button", { name: "Curta-5" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    textWidth = 60;
    act(() => {
      for (const callback of observers) callback();
    });
    expect(screen.queryByRole("button", { name: "Curta-5" })).toBeNull();
    expect(screen.getByText("Curta-5")).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#340. A project's thread opens in a sheet: by its button, or by the address
// (`/p/<id>#c-<id>`, where a notification of a comment on the project lands), on that comment.
describe("the project's comments (fazer-ai/projects#340)", () => {
  const comment = (id: string, body: string, authorId = "2") => ({
    id,
    entityType: "PROJECT",
    entityId: "3",
    authorId,
    author: {
      id: authorId,
      handle: authorId === "1" ? "gabriel" : "lucas",
      name: authorId === "1" ? "Gabriel" : "Lucas",
      kind: "HUMAN",
      avatarUrl: null,
    },
    authorVia: "WEB",
    body,
    mentionUserIds: [],
    mentionedHandles: [],
    reactions: [],
    editedAt: null,
    createdAt: "2026-09-02T12:00:00.000Z",
    updatedAt: "2026-09-02T12:00:00.000Z",
  });
  let scrolled: Element[] = [];
  let copied: string[] = [];
  const realScroll = Element.prototype.scrollIntoView;
  const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  beforeEach(() => {
    scrolled = [];
    copied = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    } as typeof Element.prototype.scrollIntoView;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [comment("7", "O escopo fecha na sexta"), comment("8", "Ok")],
        total: 2,
        limit: 200,
        offset: 0,
      }),
    });
  });
  afterEach(() => {
    Element.prototype.scrollIntoView = realScroll;
    if (realClipboard)
      Object.defineProperty(navigator, "clipboard", realClipboard);
  });
  const item = (id: string) =>
    document.querySelector<HTMLElement>(`[data-comment-id="${id}"]`);

  test("an address on a comment opens the thread on it, tinted and focused", async () => {
    renderPage(["/p/3#c-7"]);
    const sheet = await screen.findByRole("dialog", {
      name: "Comments on Clientes",
    });
    await waitFor(() => expect(scrolled).toContain(item("7") as Element));
    expect(within(sheet).getByText("O escopo fecha na sexta")).toBeVisible();
    expect(item("7")?.getAttribute("data-deeplink-target")).toBe("on");
    expect(document.activeElement).toBe(item("7"));
  });

  // NOTE: fazer-ai/projects#408. The sheet is a modal over the header's bell, so it carries its own,
  // as the task panel does (#389): reachable inside it, and a notification opened from it goes there.
  test("the open thread carries the bell, and a notification opened from it goes where it points", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [comment("7", "O escopo fecha na sexta")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/notifications": () => ({
        data: [
          {
            id: "1",
            kind: "mention",
            actor: { id: "2", handle: "lucas", name: "Lucas", kind: "HUMAN" },
            entityType: "TASK",
            entityId: "51",
            path: "/t/51#c-71",
            task: {
              id: "51",
              title: "Tarefa 51",
              color: null,
              icon: { kind: "color" },
            },
            project: {
              id: "3",
              title: "Clientes",
              color: null,
              icon: { kind: "color" },
            },
            excerpt: null,
            dueAt: null,
            readAt: null,
            archivedAt: null,
            createdAt: "2026-09-27T12:00:00.000Z",
          },
        ],
        total: 1,
        unread: 1,
        limit: 8,
        offset: 0,
      }),
      "POST /api/v1/notifications/read": () => ({ updated: 1, unread: 0 }),
    });
    renderPage(["/p/3#c-7"]);
    const sheet = await screen.findByRole("dialog", {
      name: "Comments on Clientes",
    });
    fireEvent.click(within(sheet).getByRole("button", { name: /^Inbox/ }));
    const row = await waitFor(() =>
      within(sheet).getByRole("button", { name: /Tarefa 51/ }),
    );
    await act(async () => {
      fireEvent.click(row);
    });
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/51"),
    );
  });

  test("a comment no longer there opens the thread with a notice", async () => {
    renderPage(["/p/3#c-99"]);
    expect(
      await screen.findByText("That comment was removed."),
    ).toBeInTheDocument();
    expect(scrolled).toHaveLength(0);
  });

  // NOTE: Codex r8 on #392. With the thread already open and scrolled, a link to a comment no
  // longer there brings the thread to its top, as the task panel does.
  test("on an open, scrolled thread, a comment no longer there brings it to its top", async () => {
    const router = renderPage(["/p/3#c-7"]);
    await screen.findByRole("dialog", { name: "Comments on Clientes" });
    await waitFor(() => expect(scrolled).toContain(item("7") as Element));
    const mark = document.querySelector(
      "[data-project-comments]",
    ) as HTMLElement;
    const scroller = mark.parentElement as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    scroller.scrollTop = 300;
    await act(async () => {
      await router.navigate("/p/3#c-99");
    });
    expect(
      await screen.findByText("That comment was removed."),
    ).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(0);
  });

  // NOTE: Codex r13 on #356. A copied link to another comment of the same project (`/p/3#c-7`) is a
  // same-document link: the app takes it, so it moves to that comment through the router and never
  // changes the address natively past the draft's guard.
  test("a copied link to another comment of the same project moves to it in the thread", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [
          comment("7", "O escopo fecha na sexta"),
          comment("8", "Ver [o outro](http://localhost:3000/p/3#c-7)"),
        ],
        total: 2,
        limit: 200,
        offset: 0,
      }),
    });
    const happyDom = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    happyDom.setURL("http://localhost:3000/p/3");
    const router = renderPage(["/p/3#comentarios"]);
    await waitFor(() => expect(item("8")).not.toBeNull());
    try {
      const followed = fireEvent.click(
        within(item("8") as HTMLElement).getByRole("link", {
          name: "o outro",
        }),
      );
      expect(followed).toBe(false);
    } finally {
      happyDom.setURL("about:blank");
    }
    await waitFor(() => expect(router.state.location.hash).toBe("#c-7"));
    await waitFor(() => expect(scrolled).toContain(item("7") as Element));
    expect(
      screen.getByRole("dialog", { name: "Comments on Clientes" }),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r13 on #392. With a draft in the thread, a link to another comment of the project
  // asks first; Discard drops the draft though the sheet stays open.
  test("Discard before a link to another comment of the project drops the thread's draft", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [
          comment("7", "O escopo fecha na sexta"),
          comment("8", "Ver [o outro](http://localhost:3000/p/3#c-7)"),
        ],
        total: 2,
        limit: 200,
        offset: 0,
      }),
    });
    const happyDom = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    happyDom.setURL("http://localhost:3000/p/3");
    const router = renderPage(["/p/3#comentarios"]);
    await waitFor(() => expect(item("8")).not.toBeNull());
    const composer = () =>
      screen.getByRole("textbox", {
        name: "New comment",
      }) as HTMLTextAreaElement;
    // NOTE: Discard releases the draft's Back trap with a `history.back()`, whose traversal the
    // navigation waits for; it lands here as a popstate, as in the test below.
    const back = window.history.back.bind(window.history);
    window.history.back = () => undefined;
    try {
      fireEvent.change(composer(), { target: { value: "rascunho" } });
      await act(async () => {});
      fireEvent.click(
        within(item("8") as HTMLElement).getByRole("link", { name: "o outro" }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    } finally {
      window.history.back = back;
      happyDom.setURL("about:blank");
    }
    await waitFor(() => expect(router.state.location.hash).toBe("#c-7"));
    await waitFor(() => expect(composer().value).toBe(""));
  });

  // NOTE: Codex r18 on #392. A save of the reader's own comment on its way when Discard mounts the
  // thread afresh stays first in line: an edit of the same comment after it waits for it.
  test("a project comment save on its way keeps its place in line through a Discard", async () => {
    const first = deferred();
    const patches: string[] = [];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [
          comment("7", "Meu comentário", "1"),
          comment("8", "Ver [o outro](http://localhost:3000/p/3#c-7)"),
        ],
        total: 2,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/comments/:id": async (call) => {
        const body = (call.body as { body: string }).body;
        patches.push(`start ${body}`);
        if (body === "primeira") await first.promise;
        patches.push(`end ${body}`);
        return { ...comment("7", body, "1") };
      },
    });
    const happyDom = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    happyDom.setURL("http://localhost:3000/p/3");
    const router = renderPage(["/p/3#comentarios"], undefined, {
      me: {
        user: { id: "1", handle: "gabriel", timezone: "America/Sao_Paulo" },
      },
    });
    await waitFor(() => expect(item("8")).not.toBeNull());
    const edit = async (text: string) => {
      const trigger = within(item("7") as HTMLElement).getByRole("button", {
        name: "Comment actions",
      });
      act(() => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.click(trigger);
      });
      const menu = await screen.findByRole("menu");
      act(() => {
        fireEvent.click(
          within(menu).getByRole("menuitem", { name: "Edit comment" }),
        );
      });
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Edit comment" }),
        { target: { value: text } },
      );
      fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    };
    const back = window.history.back.bind(window.history);
    window.history.back = () => undefined;
    try {
      await edit("primeira");
      await waitFor(() => expect(patches).toEqual(["start primeira"]));
      fireEvent.change(screen.getByRole("textbox", { name: "New comment" }), {
        target: { value: "rascunho" },
      });
      await act(async () => {});
      fireEvent.click(
        within(item("8") as HTMLElement).getByRole("link", { name: "o outro" }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(router.state.location.hash).toBe("#c-7"));
      await waitFor(() => expect(item("7")).not.toBeNull());
      await edit("segunda");
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(patches).toEqual(["start primeira"]);
      await act(async () => first.resolve());
      await waitFor(() =>
        expect(patches).toEqual([
          "start primeira",
          "end primeira",
          "start segunda",
          "end segunda",
        ]),
      );
    } finally {
      window.history.back = back;
      happyDom.setURL("about:blank");
    }
  });

  // NOTE: Codex r9 on #356. A task's address in a project comment opens the task over the project,
  // so closing it returns to the thread, not to Today.
  test("a task link in a project comment opens the task over the project", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [comment("8", "Ver [a tarefa](/t/12#c-4)")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    // NOTE: a page with a real origin, so the link resolves as same-origin (about:blank has none).
    const happyDom = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    happyDom.setURL("http://localhost:3000/p/3");
    const router = renderPage(["/p/3#comentarios"]);
    await waitFor(() => expect(item("8")).not.toBeNull());
    try {
      fireEvent.click(
        within(item("8") as HTMLElement).getByRole("link", {
          name: "a tarefa",
        }),
      );
    } finally {
      happyDom.setURL("about:blank");
    }
    await waitFor(() => expect(router.state.location.pathname).toBe("/t/12"));
    expect(router.state.location.hash).toBe("#c-4");
    const background = (
      router.state.location.state as {
        backgroundLocation?: { pathname: string; hash: string };
      } | null
    )?.backgroundLocation;
    expect(background?.pathname).toBe("/p/3");
    expect(background?.hash).toBe("#comentarios");
  });

  // NOTE: Codex r6 on #356. A same-document link in a comment (`[secao](#foo)`) never changes the
  // address natively: the thread, and the draft in it, stay where they are.
  test("a same-document link in a comment keeps the thread and its draft", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [comment("8", "Veja a [secao](#foo)")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    const router = renderPage(["/p/3#comentarios"]);
    await waitFor(() => expect(item("8")).not.toBeNull());
    const composer = screen.getByRole("textbox", { name: "New comment" });
    fireEvent.change(composer, { target: { value: "rascunho" } });
    // NOTE: a memory router never sees a native fragment change, so what is pinned is that the
    // browser is not left to make one: the click is taken (default prevented).
    const followed = fireEvent.click(
      within(item("8") as HTMLElement).getByRole("link", { name: "secao" }),
    );
    expect(followed).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(router.state.location.hash).toBe("#comentarios");
    expect(
      screen.getByRole("dialog", { name: "Comments on Clientes" }),
    ).toBeInTheDocument();
    expect(
      (
        screen.getByRole("textbox", {
          name: "New comment",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("rascunho");
  });

  // NOTE: Codex r5 on #356. The sheet's open state is the address, so leaving for another page from
  // inside it (an author's card, "View tasks") is the navigation alone: closing it by hand first
  // replaced the destination with the project's address.
  test("View tasks on an author's card leaves for the person's page", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/comments": () => ({
        data: [comment("8", "Ok")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/people/:handle": () => ({
        id: "2",
        handle: "lucas",
        name: "Lucas",
        kind: "HUMAN",
        timezone: "America/Sao_Paulo",
        avatarUrl: null,
        owner: null,
      }),
    });
    const router = renderPage(["/p/3#comentarios"]);
    await waitFor(() => expect(item("8")).not.toBeNull());
    fireEvent.click(
      within(item("8") as HTMLElement).getAllByRole("button", {
        name: "Lucas: open card",
      })[0] as HTMLElement,
    );
    const card = await screen.findByRole("dialog", { name: /'s card$/ });
    await waitFor(() =>
      expect(
        within(card).getByRole("link", { name: "View tasks" }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/pessoas/lucas"),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(router.state.location.pathname).toBe("/pessoas/lucas");
  });

  // NOTE: Codex r7 on #356. A search still in its debounce is written when Comments opens, before
  // the sheet can hold a draft, not 300 ms later under the draft's Back trap.
  test("a board search still in its debounce is written the moment Comments opens", async () => {
    const router = renderPage(["/p/3"]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Filter this list" }),
    );
    fireEvent.change(await screen.findByRole("searchbox"), {
      target: { value: "contrato" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
    await waitFor(
      () => expect(router.state.location.search).toContain("contrato"),
      { timeout: 200 },
    );
    expect(router.state.location.hash).toBe("#comentarios");
  });

  // NOTE: Codex r1 on #392. A navigation that changes the search and the fragment together lands
  // with its own search: the board's draft, one render behind, is the old search, not a pending one.
  test("a navigation that changes the search along with the fragment keeps its own search", async () => {
    const router = renderPage(["/p/3?q=old"]);
    await screen.findByRole("button", { name: "Comments" });
    await act(async () => {
      await router.navigate("/p/3?q=new#comentarios");
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(new URLSearchParams(router.state.location.search).get("q")).toBe(
      "new",
    );
    expect(router.state.location.hash).toBe("#comentarios");
  });

  // NOTE: Codex r4 on #356. A footnote's link in a comment is the page's own anchor: the thread stays
  // open on it and nothing says the link points nowhere.
  test("a footnote's anchor inside the thread keeps it open, with no notice", async () => {
    const router = renderPage(["/p/3#comentarios"]);
    await screen.findByRole("dialog", { name: "Comments on Clientes" });
    await act(async () => {
      await router.navigate("/p/3#user-content-fn-1");
    });
    expect(
      screen.getByRole("dialog", { name: "Comments on Clientes" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("That link points to nothing here.")).toBeNull();
  });

  // NOTE: Codex r3 on #356. A board search still in its debounce when Comments opens lands after
  // the sheet did; it writes the query and keeps the fragment, so the sheet stays open.
  test("a board search that lands after Comments opened keeps the thread open", async () => {
    const router = renderPage(["/p/3"]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Filter this list" }),
    );
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "escopo" } });
    fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
    await waitFor(() =>
      expect(router.state.location.search).toContain("escopo"),
    );
    expect(router.state.location.hash).toBe("#comentarios");
    expect(
      screen.getByRole("dialog", { name: "Comments on Clientes" }),
    ).toBeInTheDocument();
  });

  test("the button opens the thread, Copy link copies the comment's address, and closing takes the fragment off", async () => {
    const router = renderPage(["/p/3"]);
    fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
    // NOTE: the sheet's open state is the address, so a copied page link reopens it.
    await waitFor(() =>
      expect(router.state.location.hash).toBe("#comentarios"),
    );
    await waitFor(() => expect(item("8")).not.toBeNull());
    expect(scrolled).toHaveLength(0);
    const trigger = within(item("8") as HTMLElement).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((node) => node.textContent),
    ).toEqual(["Copy link"]);
    await act(async () => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Copy link" }),
      );
    });
    expect(copied).toEqual([`${window.location.origin}/p/3#c-8`]);

    // NOTE: the date is text (Codex r2 on #356): the address is Copy link's.
    expect(
      (item("8") as HTMLElement).querySelector('a[href="/p/3#c-8"]'),
    ).toBeNull();

    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Comments on Clientes" }))
        .getAllByRole("button", { name: "Close" })
        .at(-1) as HTMLElement,
    );
    await waitFor(() => expect(router.state.location.hash).toBe(""));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Comments on Clientes" }),
      ).toBeNull(),
    );
  });

  // NOTE: Codex r1 on #356. A typed draft keeps a Back-trap sentinel above the page; Discard releases
  // it with a `history.back()`, and the fragment may only come off once that traversal landed, or the
  // replace lands on the sentinel and Back reopens the thread (docs/unsaved-changes.md).
  test("discarding a draft closes the thread only after the Back trap's cleanup landed", async () => {
    const router = renderPage(["/p/3#comentarios"]);
    const sheet = await screen.findByRole("dialog", {
      name: "Comments on Clientes",
    });
    await waitFor(() => expect(item("8")).not.toBeNull());
    fireEvent.change(
      within(sheet).getByRole("textbox", { name: "New comment" }),
      {
        target: { value: "meio pensamento" },
      },
    );
    await act(async () => {});
    const back = window.history.back.bind(window.history);
    let backs = 0;
    window.history.back = () => {
      backs += 1;
    };
    try {
      fireEvent.keyDown(sheet, { key: "Escape" });
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(backs).toBe(1);
      expect(router.state.location.hash).toBe("#comentarios");
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(router.state.location.hash).toBe(""));
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Comments on Clientes" }),
        ).toBeNull(),
      );
    } finally {
      window.history.back = back;
    }
  });
});

// NOTE: fazer-ai/projects#475. The project's page lists the sub-projects right below it (the detail's
// `children`, which the API fills with what this reader sees), each a link to its page, archived
// ones left out as the sidebar leaves them, and nothing at all when there are none to show.
describe("the project's sub-projects", () => {
  const child = (
    id: string,
    title: string,
    extra: Partial<ProjectDetail["children"][number]> = {},
  ): ProjectDetail["children"][number] => ({
    id,
    title,
    color: null,
    icon: { kind: "color" },
    archivedAt: null,
    openCount: 0,
    ...extra,
  });
  const section = () =>
    screen.queryByRole("navigation", { name: "Sub-projects" });

  test("each one is a link to its page with its open tasks, and an archived one is left out", async () => {
    (projects.get("2") as ProjectDetail).children = [
      child("3", "Clientes", { openCount: 4 }),
      child("9", "Antigo", { archivedAt: "2026-10-01T00:00:00.000Z" }),
      child("10", "Vazio"),
    ];
    renderPage(["/p/2"]);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    const nav = section() as HTMLElement;
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "Clientes44 open tasks",
      "Vazio0no open tasks",
    ]);
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/p/3",
      "/p/10",
    ]);
    expect(within(nav).queryByText("Antigo")).toBeNull();
    await act(async () => {
      fireEvent.click(links[0] as HTMLElement);
    });
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/p/3"),
    );
  });

  test("a detail from before the field (kept by the offline cache) opens with no section", async () => {
    const { children: _children, ...older } = projects.get(
      "2",
    ) as ProjectDetail;
    projects.set("2", older as ProjectDetail);
    renderPage(["/p/2"]);
    expect(
      await screen.findByRole("heading", { level: 1, name: "fazer.ai" }),
    ).toBeInTheDocument();
    expect(section()).toBeNull();
  });

  test("a project with none, or only archived ones, shows no section", async () => {
    (projects.get("2") as ProjectDetail).children = [
      child("9", "Antigo", { archivedAt: "2026-10-01T00:00:00.000Z" }),
    ];
    renderPage(["/p/2"]);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    expect(section()).toBeNull();
    expect(screen.queryByText("Sub-projects")).toBeNull();
  });

  test("a sub-project made elsewhere shows up on the next projects.changed", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
    });
    const sockets = fakeSockets();
    const router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <ProjectActionsProvider>
              <ProjectPage />
            </ProjectActionsProvider>
          ),
        },
      ],
      { initialEntries: ["/p/2"] },
    );
    render(
      <MeContext.Provider
        value={{
          me: undefined,
          timezone: "America/Sao_Paulo",
          refresh: async () => {},
        }}
      >
        <TooltipPrimitive.Provider>
          <ToastProvider>
            <TasksLiveProvider enabled socket={sockets.factory} pace={UNPACED}>
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <PageTrailProvider>
                    <RouterProvider router={router} />
                  </PageTrailProvider>
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </ToastProvider>
        </TooltipPrimitive.Provider>
      </MeContext.Provider>,
    );
    await waitFor(() => expect(sockets.opened).toHaveLength(1));
    act(() => sockets.opened[0]?.open());
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    expect(section()).toBeNull();

    (projects.get("2") as ProjectDetail).children = [child("11", "Novo")];
    act(() => {
      sockets.opened[0]?.message({
        type: "projects.changed",
        projectId: "11",
        action: "created",
        origin: "another-tab",
      });
    });
    const nav = await screen.findByRole(
      "navigation",
      { name: "Sub-projects" },
      { timeout: LIVE_DEBOUNCE_MS * 4 },
    );
    expect(within(nav).getByRole("link", { name: /Novo/ })).toHaveAttribute(
      "href",
      "/p/11",
    );
  });
});

// NOTE: fazer-ai/projects#1236. A project with sub-projects offers "Include subprojects" in Display:
// on, the board searches the whole subtree and can group by sub-project, the project's own column
// first and its children in the tree's order, each holding its branch.
describe("the board with the sub-projects in", () => {
  const child = (
    id: string,
    title: string,
  ): ProjectDetail["children"][number] => ({
    id,
    title,
    color: null,
    icon: { kind: "color" },
    archivedAt: null,
    openCount: 0,
  });
  const searches = () =>
    api.calls
      .filter((call) => call.path === "/api/v1/tasks/search")
      .map((call) =>
        JSON.stringify((call.body as { filter?: unknown }).filter),
      );
  async function openDisplay(): Promise<HTMLElement> {
    if (!screen.queryByRole("dialog", { name: "Display" })) {
      fireEvent.click(screen.getByRole("button", { name: /^Display/ }));
    }
    return screen.findByRole("dialog", { name: "Display" });
  }

  beforeEach(() => {
    (projects.get("2") as ProjectDetail).children = [
      child("3", "Clientes"),
      child("12", "Propostas"),
    ];
    projects.set(
      "12",
      project("12", "Propostas", { parentId: "2", sortOrder: 512 }),
    );
    projects.set("13", project("13", "Rascunhos", { parentId: "3" }));
  });

  test("the switch writes sub=1 and the board searches the project with its sub-projects", async () => {
    renderPage(["/p/2"]);
    await screen.findByRole("heading", { level: 1, name: "fazer.ai" });
    const display = await openDisplay();
    const toggle = within(display).getByRole("switch", {
      name: "Include subprojects",
    });
    expect(toggle).not.toBeChecked();
    expect(
      within(display).queryByRole("radio", { name: "Subproject" }),
    ).toBeNull();
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(screen.getByTestId("location").textContent).toBe("/p/2?sub=1");
    await waitFor(() =>
      expect(searches().at(-1)).toContain('"includeChildren":true'),
    );
    expect(
      within(await openDisplay()).getByRole("radio", { name: "Subproject" }),
    ).toBeInTheDocument();
  });

  test("grouped by sub-project, the project comes first, then its children in the tree's order, a grandchild's task in its child's column", async () => {
    api.restore();
    const task = (id: string, projectId: string) => {
      const found = projects.get(projectId) as ProjectDetail;
      return {
        id,
        projectId,
        project: { id: projectId, title: found.title, kind: "STANDARD" },
        statusId: "2",
        status: {
          id: "2",
          workflowId: "1",
          name: "A fazer",
          category: "TODO",
          color: null,
        },
        title: `Tarefa ${id}`,
        priority: 0,
        assignees: [],
        labels: [],
        sortOrder: Number(id) * 1024,
        isOpen: true,
        doneAt: null,
        startAt: null,
        dueAt: null,
        allDay: true,
        timezone: "America/Sao_Paulo",
        updatedAt: "2026-12-18T00:00:00.000Z",
        createdAt: "2026-12-18T00:00:00.000Z",
      };
    };
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/search": () => ({
        data: [task("1", "13"), task("2", "2")],
        total: 2,
        limit: 200,
        offset: 0,
      }),
    });
    renderPage(["/p/2?layout=list&sub=1&group=subproject"]);
    const groupNames = () =>
      screen
        .queryAllByRole("heading", { level: 3 })
        .map((heading) => heading.textContent ?? "");
    // NOTE: the empty Propostas keeps its section, as it keeps its Kanban column.
    await waitFor(() =>
      expect(groupNames()).toEqual(["fazer.ai", "Propostas", "Clientes"]),
    );
    const clientes = screen.getByRole("heading", {
      level: 3,
      name: "Clientes",
    });
    expect(clientes.closest("section")?.textContent).toContain("Tarefa 1");
    const own = screen.getByRole("heading", { level: 3, name: "fazer.ai" });
    expect(own.closest("section")?.textContent).toContain("Tarefa 2");
  });

  test("on the Kanban an empty sub-project is a column too, in the tree's order, and a task created there goes to it", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks": (call: FakeCall) =>
        reply(422, { error: JSON.stringify(call.body) }),
    });
    renderPage(["/p/2?layout=kanban&sub=1&group=subproject"]);
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("region")
          .map((region) => region.getAttribute("aria-label")),
      ).toEqual(expect.arrayContaining(["fazer.ai", "Propostas", "Clientes"])),
    );
    const names = screen
      .getAllByRole("region")
      .map((region) => region.getAttribute("aria-label"))
      .filter((name) =>
        ["fazer.ai", "Propostas", "Clientes"].includes(name ?? ""),
      );
    expect(names).toEqual(["fazer.ai", "Propostas", "Clientes"]);
    fireEvent.click(
      within(screen.getByRole("region", { name: "Propostas" })).getByRole(
        "button",
        { name: "New task" },
      ),
    );
    const input = screen.getByRole("textbox", {
      name: "New task in Propostas",
    });
    fireEvent.change(input, { target: { value: "Nova proposta" } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    await waitFor(() =>
      expect(
        api.calls.find(
          (call) => call.method === "POST" && call.path === "/api/v1/tasks",
        )?.body,
      ).toEqual({ projectId: "12", title: "Nova proposta" }),
    );
  });

  test("a project with no sub-project offers no switch", async () => {
    renderPage(["/p/3?sub=1"]);
    await screen.findByRole("heading", { level: 1, name: "Clientes" });
    const display = await openDisplay();
    expect(
      within(display).queryByRole("switch", { name: "Include subprojects" }),
    ).toBeNull();
    await waitFor(() => expect(searches().length).toBeGreaterThan(0));
    expect(
      searches().every((filter) => !filter.includes("includeChildren")),
    ).toBe(true);
  });
});
