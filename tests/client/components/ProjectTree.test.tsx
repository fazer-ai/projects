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
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { ProjectTreeNode as ProjectNode } from "@/client/lib/projects";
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
import { findToast } from "../utils/toasts";

await stubModule("react-i18next", reactI18nextMock());

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "USER", email: "a@example.com" } }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { ProjectActionsProvider, useProjectActions } = await import(
  "@/client/components/projects/ProjectActions"
);
const { ProjectTree } = await import(
  "@/client/components/projects/ProjectTree"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { useModalController } = await import("@/client/components/Modal");
const { ProjectFormModal } = await import(
  "@/client/components/projects/ProjectFormModal"
);
const { ProjectDescriptionModal } = await import(
  "@/client/components/projects/ProjectDescriptionModal"
);
const { ProjectPickerModal } = await import(
  "@/client/components/projects/ProjectPickerModal"
);
const { ProjectSharingModal } = await import(
  "@/client/components/projects/ProjectSharingModal"
);
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");
const { TasksLiveProvider, useTasksLive } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { MeContext } = await import("@/client/contexts/MeContext");

function node(
  id: string,
  title: string,
  parentId: string | null,
  extra: Partial<ProjectNode> = {},
): ProjectNode {
  return {
    id,
    title,
    kind: "STANDARD",
    parentId,
    color: null,
    icon: { kind: "color" },
    workflowId: "1",
    isPrivate: false,
    access:
      parentId === null
        ? extra.isPrivate
          ? "PRIVATE"
          : "PUBLIC"
        : extra.isPrivate
          ? "RESTRICTED"
          : "INHERIT",
    parentVisibility: parentId === null ? null : "public",
    accessFromId: null,
    visibility: extra.isPrivate ? "members" : "public",
    archivedAt: null,
    mergedIntoId: null,
    merged: false,
    sortOrder: 1024,
    openCount: 0,
    subtreeOpenCount: extra.openCount ?? 0,
    hasClosedTasks: false,
    memberIds: [],
    canManage: true,
    ...extra,
  };
}

let server: ProjectNode[] = [];
let failTree = false;
// NOTE: when set, the next tree read without the archived ones waits for it, to answer out of order.
let holdPlainTree: Promise<void> | null = null;
// NOTE: every task of each project, open and done, as the search counts them; `null` fails the read.
let taskTotals: Record<string, number> | null = {};
let api: ReturnType<typeof installFakeApi>;

function detail(project: ProjectNode) {
  return {
    ...project,
    description: null,
    ownerId: "1",
    path: [],
    inheritingBelow: inheritingBelowOf(project.id),
  };
}

// NOTE: what the server counts (fazer-ai/projects#204): sub-projects at any depth that inherit,
// stopping at a restricted one.
function inheritingBelowOf(id: string): number {
  const children = server.filter((p) => p.parentId === id && !p.isPrivate);
  return children.reduce(
    (sum, child) => sum + 1 + inheritingBelowOf(child.id),
    0,
  );
}

const idOf = (call: FakeCall) => call.path.split("/")[4] as string;

// NOTE: a change of privacy carries the visibility the server would answer with (fazer-ai/projects
// #204), so a later move sees the project as it really stands.
function mark(id: string, change: Partial<ProjectNode>) {
  server = server.map((p) =>
    p.id === id
      ? {
          ...p,
          ...change,
          ...(change.isPrivate === true && {
            visibility: "members" as const,
            access:
              p.parentId === null
                ? ("PRIVATE" as const)
                : ("RESTRICTED" as const),
          }),
        }
      : p,
  );
  return detail(server.find((p) => p.id === id) as ProjectNode);
}

function routes() {
  return {
    "GET /api/v1/projects/tree": async (call: FakeCall) => {
      if (failTree) return reply(500, { error: "boom" });
      const archived = call.query.get("includeArchived") === "true";
      const hold = archived ? null : holdPlainTree;
      if (!archived) holdPlainTree = null;
      const snapshot = [...server];
      await hold;
      return {
        data: snapshot.filter((p) => archived || p.archivedAt === null),
      };
    },
    "POST /api/v1/projects": (call: FakeCall) => {
      const body = call.body as { title: string; parentId: string | null };
      const created = node(
        String(100 + server.length),
        body.title,
        body.parentId,
      );
      server.push(created);
      return reply(201, detail(created));
    },
    "POST /api/v1/projects/:id/merge": (call: FakeCall) =>
      mark(idOf(call), {
        mergedIntoId: (call.body as { intoId: string }).intoId,
        merged: true,
        archivedAt: "2026-09-23T00:00:00.000Z",
      }),
    "POST /api/v1/projects/:id/archive": (call: FakeCall) =>
      mark(idOf(call), { archivedAt: "2026-09-23T00:00:00.000Z" }),
    "POST /api/v1/tasks/search": (call: FakeCall) => {
      if (taskTotals === null) return reply(500, { error: "boom" });
      const filter = (call.body as { filter: { value: string } }).filter;
      return {
        data: [],
        total: taskTotals[filter.value] ?? 0,
        limit: 1,
        offset: 0,
      };
    },
  };
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

function renderTree(path = "/") {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <SidebarProvider>
            <ProjectTreeProvider>
              <ProjectActionsProvider>
                <ProjectTree />
                <Routes>
                  <Route path="*" element={<LocationProbe />} />
                </Routes>
              </ProjectActionsProvider>
            </ProjectTreeProvider>
          </SidebarProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

// NOTE: stands in for the WebSocket: calling `live()` rereads every registered read, as a
// `tasks.changed` from any tab would.
let live: () => Promise<void> = async () => {};
function LiveHandle() {
  const { invalidate } = useTasksLive();
  live = invalidate;
  return null;
}

function projectLink(title: string) {
  const tree = screen.getByRole("navigation", { name: "Projects" });
  return within(tree).getByRole("link", { name: new RegExp(`^${title}\\b`) });
}

function openMenu(title: string) {
  const trigger = screen.getByRole("button", { name: `Actions for ${title}` });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
}

async function pick(item: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: item }));
  });
}

beforeEach(() => {
  localStorage.clear();
  failTree = false;
  holdPlainTree = null;
  taskTotals = { "4": 3 };
  server = [
    node("1", "Pessoal", null, { kind: "PERSONAL", isPrivate: true }),
    node("2", "fazer.ai", null, { openCount: 3 }),
    node("3", "Clientes", "2"),
    node("4", "Duplicado", null, { openCount: 2 }),
    node("5", "Pessoal", null, { isPrivate: true }),
    // NOTE: a public child of a private parent this caller never received.
    node("6", "Notas", "99"),
    node("7", "SoClosed", null, { openCount: 0, hasClosedTasks: true }),
  ];
  api = installFakeApi(routes());
});

afterEach(() => {
  cleanup();
  api.restore();
});

describe("ProjectTree", () => {
  test("pins the personal project on top with no menu, in the reader's language, nests children and shows an orphan at the root", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Personal")).toBeInTheDocument());
    const tree = screen.getByRole("navigation", { name: "Projects" });
    const topLevel = within(tree)
      .getAllByRole("listitem")
      .filter((li) => li.parentElement?.parentElement === tree);
    expect(
      topLevel.map((li) => within(li).getAllByRole("link")[0]?.textContent),
    ).toEqual([
      expect.stringContaining("Personal"),
      expect.stringContaining("fazer.ai"),
      expect.stringContaining("Duplicado"),
      expect.stringContaining("Pessoal"),
      expect.stringContaining("Notas"),
      expect.stringContaining("SoClosed"),
    ]);
    expect(
      screen.queryByRole("button", { name: "Actions for Personal" }),
    ).toBeNull();
    expect(projectLink("Clientes")).toHaveAttribute("href", "/p/3");
    expect(
      within(topLevel[1] as HTMLElement).getByRole("link", {
        name: /^Clientes/,
      }),
    ).toBeInTheDocument();
  });

  test("names the open count and the lock of a private project", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    expect(projectLink("fazer.ai")).toHaveAccessibleName(
      "fazer.ai 3 open tasks",
    );
    expect(projectLink("Pessoal")).toHaveAccessibleName(
      "Pessoal Private no open tasks",
    );
    // NOTE: the personal project is private by definition, so its lock says nothing. A standard
    // project someone titled "Pessoal" (above) keeps its own title: only the personal kind's
    // default is translated.
    expect(projectLink("Personal")).toHaveAccessibleName(
      "Personal no open tasks",
    );
  });

  test("collapsing a parent hides its children, and the choice survives a remount", async () => {
    const first = renderTree();
    await waitFor(() => expect(projectLink("Clientes")).toBeInTheDocument());
    const toggle = screen.getByRole("button", {
      name: "Hide sub-projects of fazer.ai",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(screen.queryByRole("link", { name: /^Clientes/ })).toBeNull();
    first.unmount();

    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: /^Clientes/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Show sub-projects of fazer.ai" }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  test("a collapsed parent shows the server's total for its whole subtree, and expanding goes back to its own number (#227)", async () => {
    server = server.map((p) =>
      p.id === "2"
        ? { ...p, openCount: 0, subtreeOpenCount: 20 }
        : p.id === "3"
          ? { ...p, openCount: 20, subtreeOpenCount: 20 }
          : p,
    );
    renderTree();
    await waitFor(() => expect(projectLink("Clientes")).toBeInTheDocument());
    expect(projectLink("fazer.ai")).toHaveAccessibleName(
      "fazer.ai no open tasks",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Hide sub-projects of fazer.ai" }),
    );
    expect(projectLink("fazer.ai")).toHaveAccessibleName(
      "fazer.ai 20 open tasks, sub-projects included",
    );
    expect(projectLink("fazer.ai").textContent).toContain("20");

    fireEvent.click(
      screen.getByRole("button", { name: "Show sub-projects of fazer.ai" }),
    );
    expect(projectLink("fazer.ai")).toHaveAccessibleName(
      "fazer.ai no open tasks",
    );
    expect(projectLink("Clientes")).toHaveAccessibleName(
      "Clientes 20 open tasks",
    );
  });

  test("a project with no sub-project in the tree shows its own number, whatever the subtree field says, and zero reads as zero (#227)", async () => {
    server = server.map((p) =>
      p.id === "4" ? { ...p, openCount: 2, subtreeOpenCount: 9 } : p,
    );
    server = server.map((p) =>
      p.id === "2" ? { ...p, openCount: 0, subtreeOpenCount: 0 } : p,
    );
    localStorage.setItem(
      "@app:project-tree-collapsed",
      JSON.stringify(["4", "2"]),
    );
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    expect(projectLink("Duplicado")).toHaveAccessibleName(
      "Duplicado 2 open tasks",
    );
    // NOTE: a collapsed parent with nothing open below says so in the same words as any other.
    expect(projectLink("fazer.ai")).toHaveAccessibleName(
      "fazer.ai no open tasks",
    );
  });

  test("show archived asks for them, lists them and still leaves merged ones out", async () => {
    server.push(
      node("7", "Antigo", null, { archivedAt: "2026-09-01T00:00:00.000Z" }),
      node("8", "Fundido", null, {
        archivedAt: "2026-09-01T00:00:00.000Z",
        mergedIntoId: "2",
        merged: true,
      }),
    );
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: /^Antigo/ })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: "Show archived projects" }),
    );
    await waitFor(() => expect(projectLink("Antigo")).toBeInTheDocument());
    expect(projectLink("Antigo")).toHaveAccessibleName(
      "Antigo Archived no open tasks",
    );
    expect(screen.queryByRole("link", { name: /^Fundido/ })).toBeNull();
    expect(
      api.calls.some(
        (call) =>
          call.path === "/api/v1/projects/tree" &&
          call.query.get("includeArchived") === "true",
      ),
    ).toBe(true);
    expect(localStorage.getItem("@app:project-tree-show-archived")).toBe(
      "true",
    );
  });

  test("an older answer that arrives last does not overwrite the newer one", async () => {
    server.push(
      node("7", "Antigo", null, { archivedAt: "2026-09-01T00:00:00.000Z" }),
    );
    let release = () => {};
    holdPlainTree = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderTree();
    fireEvent.click(
      screen.getByRole("button", { name: "Show archived projects" }),
    );
    await waitFor(() => expect(projectLink("Antigo")).toBeInTheDocument());
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(projectLink("Antigo")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1343. The sidebar's narrow empty state: icon beside the text, left-aligned,
  // with the way to make the first project as its action.
  test("with only the personal project, the tree says there are no projects yet and offers to create one", async () => {
    server = [
      node("1", "Pessoal", null, { kind: "PERSONAL", isPrivate: true }),
    ];
    renderTree();
    const state = expectEmptyState(
      await screen.findByText("No projects yet"),
      "inline",
    );
    // NOTE: an action button carries an icon and its label (AGENTS.md).
    expect(
      within(state)
        .getByRole("button", { name: "Create a project" })
        .querySelector("svg"),
    ).not.toBeNull();
  });

  test("a failed load says so and retry loads the tree", async () => {
    failTree = true;
    renderTree();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load the projects.",
    );
    failTree = false;
    fireEvent.click(retry);
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
  });

  test("delete is only offered for an empty project", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    openMenu("fazer.ai");
    expect(screen.getByRole("menuitem", { name: /^Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    openMenu("Clientes");
    expect(
      screen.getByRole("menuitem", { name: /^Delete/ }),
    ).not.toHaveAttribute("aria-disabled");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // NOTE: openCount alone is not "empty": deleting also trashes closed tasks
    // (`deleteAllFromProject`), so a project holding only completed/cancelled ones must stay
    // undeletable too, or "The project is empty" in the confirmation would be a lie.
    openMenu("SoClosed");
    expect(screen.getByRole("menuitem", { name: /^Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  test("a delete refused because a sub-project landed just before it rereads the tree, so Delete stops being offered", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Clientes")).toBeInTheDocument());
    api.restore();
    api = installFakeApi({
      ...routes(),
      // NOTE: the server re-checks `has_children` at delete time under its own tree lock;
      // simulate a sub-project having landed under "Clientes" between the tree's last read (still
      // showing it childless) and this delete (round 6 review).
      "DELETE /api/v1/projects/:id": () =>
        reply(422, { error: "A project with sub-projects cannot be deleted" }),
      "GET /api/v1/projects/tree": async (call: FakeCall) => {
        const archived = call.query.get("includeArchived") === "true";
        const snapshot = [...server, node("8", "Contratos", "3")];
        return {
          data: snapshot.filter((p) => archived || p.archivedAt === null),
        };
      },
    });
    openMenu("Clientes");
    expect(
      screen.getByRole("menuitem", { name: /^Delete/ }),
    ).not.toHaveAttribute("aria-disabled");
    await pick("Delete");
    const confirm = await screen.findByRole("dialog", {
      name: "Delete “Clientes”?",
    });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    });
    expect(
      await screen.findByText("A project with sub-projects cannot be deleted"),
    ).toBeInTheDocument();
    // NOTE: `ConfirmDialog` keeps the dialog open when `onConfirm` throws, so the person can see
    // the failure and retry; the tree behind it must already reflect the sub-project that landed.
    expect(
      screen.getByRole("dialog", { name: "Delete “Clientes”?" }),
    ).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    openMenu("Clientes");
    expect(screen.getByRole("menuitem", { name: /^Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  test("a delete refused because a task landed just before it rereads the tree, instead of silently trashing it", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Pessoal")).toBeInTheDocument());
    api.restore();
    let deleteBody: unknown = null;
    api = installFakeApi({
      ...routes(),
      // NOTE: the server re-checks emptiness atomically at delete time when `ifEmpty` is sent
      // (round 8 review) — simulate a task having landed in "Pessoal" between the tree's last
      // read (still showing it empty) and this delete.
      "DELETE /api/v1/projects/:id": (call: FakeCall) => {
        deleteBody = call.body;
        return reply(422, {
          error:
            "A task was added to this project since it was last read; refresh and try again",
        });
      },
      "GET /api/v1/projects/tree": async (call: FakeCall) => {
        const archived = call.query.get("includeArchived") === "true";
        const snapshot = server.map((p) =>
          p.id === "5" ? { ...p, openCount: 1 } : p,
        );
        return {
          data: snapshot.filter((p) => archived || p.archivedAt === null),
        };
      },
    });
    openMenu("Pessoal");
    expect(
      screen.getByRole("menuitem", { name: /^Delete/ }),
    ).not.toHaveAttribute("aria-disabled");
    await pick("Delete");
    const confirm = await screen.findByRole("dialog", {
      name: "Delete “Pessoal”?",
    });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
    });
    expect(deleteBody).toEqual({ ifEmpty: true });
    expect(
      await screen.findByText(
        "A task was added to this project since it was last read; refresh and try again",
      ),
    ).toBeInTheDocument();
    // NOTE: `ConfirmDialog` keeps the dialog open when `onConfirm` throws, so the person can see
    // the failure and retry; the tree behind it must already reflect the task that landed.
    expect(
      screen.getByRole("dialog", { name: "Delete “Pessoal”?" }),
    ).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    openMenu("Pessoal");
    expect(screen.getByRole("menuitem", { name: /^Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  // NOTE: fazer-ai/projects#204, Codex r2 on #213. Under a private project a new sub-project
  // inherits it: the create dialog offers to restrict it, not to make it public, and says what it
  // inherits; and a project that inherits a private parent carries the lock like the parent.
  test("under a private project, the create dialog offers a restriction and says it inherits the parent's people, and an inheriting child shows the lock", async () => {
    server = [
      ...server,
      node("8", "Sigilo", null, { isPrivate: true }),
      node("9", "Contratos", "8", {
        visibility: "members",
        parentVisibility: "members",
        accessFromId: "8",
      }),
    ];
    renderTree();
    await waitFor(() => expect(projectLink("Contratos")).toBeInTheDocument());
    expect(
      within(projectLink("Sigilo")).getByRole("img", { name: "Private" }),
    ).toBeInTheDocument();
    expect(
      within(projectLink("Contratos")).getByRole("img", {
        name: "Inherits private access from Sigilo",
      }),
    ).toBeInTheDocument();
    openMenu("Sigilo");
    await pick("New sub-project");
    const dialog = await screen.findByRole("dialog", {
      name: "New sub-project",
    });
    expect(
      within(dialog).getByRole("switch", {
        name: "Restrict to the people of this project",
      }),
    ).not.toBeChecked();
    expect(dialog).toHaveTextContent(
      "It inherits who sees it from Sigilo: its people, plus the members below.",
    );
    expect(dialog).not.toHaveTextContent(
      "Everyone in the workspace can see it.",
    );
  });

  test("creating a sub-project posts the parent and lands on the new project under it", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Clientes")).toBeInTheDocument());
    openMenu("Clientes");
    await pick("New sub-project");
    const dialog = await screen.findByRole("dialog", {
      name: "New sub-project",
    });
    expect(dialog).toHaveAccessibleDescription("Inside Clientes.");
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "  Construtora Alfa  " },
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    });

    await waitFor(() =>
      expect(projectLink("Construtora Alfa")).toBeInTheDocument(),
    );
    const post = api.calls.find(
      (call) => call.method === "POST" && call.path === "/api/v1/projects",
    );
    expect(post?.body).toEqual({
      title: "Construtora Alfa",
      parentId: "3",
      color: null,
      isPrivate: false,
    });
    const created = server.find((p) => p.title === "Construtora Alfa");
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/p/${created?.id}`,
    );
    const parentItem = projectLink("Clientes").closest("li") as HTMLElement;
    expect(
      within(parentItem).getByRole("link", {
        name: /^Construtora Alfa no open tasks$/,
      }),
    ).toBeInTheDocument();
  });

  test("a new top-level project refuses a blank name, then carries its color and privacy", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "   " } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    });
    expect(name).toHaveAccessibleDescription("Give the project a name.");
    expect(api.calls.some((call) => call.method === "POST")).toBe(false);

    fireEvent.change(name, { target: { value: "Financeiro" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Blue" }));
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    });
    await waitFor(() => expect(projectLink("Financeiro")).toBeInTheDocument());
    const post = api.calls.find((call) => call.method === "POST");
    expect(post?.body).toEqual({
      title: "Financeiro",
      parentId: null,
      color: "#3b82f6",
      isPrivate: true,
    });
  });

  test("the create form's fields are disabled while a create is in flight, so an edit made then is not silently dropped", async () => {
    // NOTE: `onSubmit` captures title/color/isPrivate at the moment it runs; editing any of them
    // while the request is pending only changes what's on screen, and a successful create then
    // closes the modal, discarding that edit as if it had gone through (round 10 review).
    const gate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/projects": async (call: FakeCall) => {
        await gate.promise;
        const body = call.body as { title: string; parentId: string | null };
        const created = node(
          String(100 + server.length),
          body.title,
          body.parentId,
        );
        server.push(created);
        return reply(201, detail(created));
      },
    });
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "Financeiro" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    });
    await waitFor(() => expect(name).toBeDisabled());
    expect(within(dialog).getByRole("radio", { name: "Blue" })).toBeDisabled();
    expect(
      within(dialog).getByRole("switch", { name: "Private project" }),
    ).toBeDisabled();
    fireEvent.change(name, { target: { value: "Never sent" } });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Blue" }));
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(projectLink("Financeiro")).toBeInTheDocument());
    expect(screen.queryByText("Never sent")).toBeNull();
    const post = api.calls.find((call) => call.method === "POST");
    expect(post?.body).toEqual({
      title: "Financeiro",
      parentId: null,
      color: null,
      isPrivate: false,
    });
  });

  test("picking a color or privacy before typing a name still asks before discarding (round 21)", async () => {
    // NOTE: `unsavedChanges` used to compare only the title against its default
    // (`trimmed !== initialTitle`), so choosing a color or flipping "Private" before ever typing a
    // name left it false and Cancel discarded both silently — the create-form dirty rule is "at
    // least one field differs from its default", not "the name field differs"
    // (docs/unsaved-changes.md#L64, round 21 review).
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    fireEvent.click(within(dialog).getByRole("radio", { name: "Blue" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
  });

  test("the new-project dialog's Cancel button closes it without throwing", async () => {
    // NOTE: `onClick={requestClose}` (bare) hands the click's SyntheticEvent through as
    // `requestClose`'s `action` argument, which is truthy but not callable — `requestClose`
    // would try to call the event itself and throw. Fixed to `onClick={() => requestClose()}`
    // across all five modals that had it (round 12 review); this pins the one behind
    // `ProjectFormModal`'s own Cancel button.
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "New project" }));
    const dialog = await screen.findByRole("dialog", { name: "New project" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "New project" })).toBeNull(),
    );
  });

  // NOTE: fazer-ai/projects#204. A private root and a restricted child decide their own people and
  // carry the lock, each with its own name; an inheriting child closed by its branch carries a
  // lighter mark that names where its access comes from, or says only that it inherits when the
  // reader does not see that ancestor. A public project carries none. The move picker reads the same.
  test("the tree and the move picker tell private, restricted and inherited access apart", async () => {
    server = [
      ...server,
      node("8", "Sigilo", null, { isPrivate: true }),
      node("9", "Contratos", "8", {
        visibility: "members",
        parentVisibility: "members",
        accessFromId: "8",
      }),
      node("10", "Restrito", "8", {
        isPrivate: true,
        parentVisibility: "members",
      }),
      node("11", "Solto", "99", {
        visibility: "members",
        parentVisibility: "members",
      }),
    ];
    renderTree();
    await waitFor(() => expect(projectLink("Restrito")).toBeInTheDocument());
    const marks = (title: string) =>
      within(projectLink(title))
        .queryAllByRole("img")
        .map((img) => img.getAttribute("aria-label"))
        .filter((label) => label !== "Archived");
    expect(marks("Sigilo")).toEqual(["Private"]);
    expect(marks("Restrito")).toEqual(["Restricted"]);
    expect(marks("Contratos")).toEqual(["Inherits private access from Sigilo"]);
    expect(marks("Solto")).toEqual(["Inherits private access"]);
    expect(marks("Duplicado")).toEqual([]);

    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    const option = (title: string) =>
      within(picker).getByRole("radio", { name: new RegExp(`^${title}`) })
        .parentElement as HTMLElement;
    expect(
      within(option("Sigilo")).getByRole("img", { name: "Private" }),
    ).toBeInTheDocument();
    expect(
      within(option("Restrito")).getByRole("img", { name: "Restricted" }),
    ).toBeInTheDocument();
    expect(
      within(option("Contratos")).getByRole("img", {
        name: "Inherits private access from Sigilo",
      }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1343 (Codex r2 on #1344). A filter that leaves no project is an empty state.
  test("a filter in the move picker that matches no project says so in an empty state", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    fireEvent.change(within(picker).getByLabelText("Filter projects"), {
      target: { value: "nada-casa-com-isto" },
    });
    expectEmptyState(
      await within(picker).findByText("No project matches this filter"),
    );
  });

  test("the move picker's Cancel button closes it without throwing", async () => {
    // NOTE: same class as the new-project dialog above, for `ProjectPickerModal`'s own Cancel
    // button (round 12 review).
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Move “Duplicado”" }),
      ).toBeNull(),
    );
  });

  test.each([
    ["Move to…", "Move “Duplicado”"],
    ["Merge into…", "Merge “Duplicado” into…"],
  ] as const)(
    "picking a target in the %s picker still asks before discarding (round 23)",
    async (action, dialogName) => {
      // NOTE: `ProjectPickerModal` had no `unsavedChanges` at all -- `filter` is the search box,
      // excluded per docs/unsaved-changes.md ("ephemeral fields that are never saved"), but
      // `selected` is the one field this form actually saves. Picking a target is a real choice,
      // not text, but the same "isDirty compares every editable field" rule from the
      // create-project form (round 21) applies to it too: Escape, an outside click or Cancel used
      // to discard a picked target with no confirmation (round 23 review).
      renderTree();
      await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
      openMenu("Duplicado");
      await pick(action);
      const picker = await screen.findByRole("dialog", { name: dialogName });
      fireEvent.click(
        within(picker).getByRole("radio", { name: /^fazer\.ai/ }),
      );
      fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
      expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    },
  );

  test("merge: the picker leaves out the project itself, the dialog counts what moves and confirm merges", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Merge into…");
    const picker = await screen.findByRole("dialog", {
      name: "Merge “Duplicado” into…",
    });
    expect(
      within(picker).getByRole("radio", { name: /^Duplicado/ }),
    ).toBeDisabled();
    expect(within(picker).queryByRole("radio", { name: /^Inbox/ })).toBeNull();
    fireEvent.click(within(picker).getByRole("radio", { name: /^fazer\.ai/ }));
    await act(async () => {
      fireEvent.click(within(picker).getByRole("button", { name: "Continue" }));
    });

    const confirm = await screen.findByRole("dialog", {
      name: "Merge “Duplicado” into “fazer.ai”?",
    });
    // NOTE: every task goes, the done one too: the count is the search's, not the open count.
    expect(confirm).toHaveAccessibleDescription(
      expect.stringContaining("3 tasks will move to “fazer.ai”."),
    );
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Merge" }));
    });

    await waitFor(() =>
      expect(screen.queryByRole("link", { name: /^Duplicado/ })).toBeNull(),
    );
    const call = api.calls.find((c) => c.path === "/api/v1/projects/4/merge");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({ intoId: "2" });
  });

  test("merge of a project with no task says so instead of counting zero, and without the count it says what it knows", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Pessoal")).toBeInTheDocument());
    openMenu("Pessoal");
    await pick("Merge into…");
    const picker = await screen.findByRole("dialog", {
      name: "Merge “Pessoal” into…",
    });
    fireEvent.click(within(picker).getByRole("radio", { name: /^fazer\.ai/ }));
    await act(async () => {
      fireEvent.click(within(picker).getByRole("button", { name: "Continue" }));
    });
    const confirm = await screen.findByRole("dialog", {
      name: "Merge “Pessoal” into “fazer.ai”?",
    });
    expect(confirm).toHaveAccessibleDescription(
      expect.stringContaining("It has no tasks to move."),
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    taskTotals = null;
    openMenu("Duplicado");
    await pick("Merge into…");
    const again = await screen.findByRole("dialog", {
      name: "Merge “Duplicado” into…",
    });
    fireEvent.click(within(again).getByRole("radio", { name: /^fazer\.ai/ }));
    await act(async () => {
      fireEvent.click(within(again).getByRole("button", { name: "Continue" }));
    });
    expect(
      await screen.findByRole("dialog", {
        name: "Merge “Duplicado” into “fazer.ai”?",
      }),
    ).toHaveAccessibleDescription(
      expect.stringContaining(
        "2 open tasks (and any completed ones) will move to “fazer.ai”.",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // NOTE: with no open task the fallback says so instead of counting zero of them.
    openMenu("Clientes");
    await pick("Merge into…");
    const third = await screen.findByRole("dialog", {
      name: "Merge “Clientes” into…",
    });
    fireEvent.click(within(third).getByRole("radio", { name: /^Duplicado/ }));
    await act(async () => {
      fireEvent.click(within(third).getByRole("button", { name: "Continue" }));
    });
    expect(
      await screen.findByRole("dialog", {
        name: "Merge “Clientes” into “Duplicado”?",
      }),
    ).toHaveAccessibleDescription(
      expect.stringContaining(
        "No open task will move to “Duplicado”; completed ones, if any, will.",
      ),
    );
  });

  test("delete and privacy are offered only to who may change them", async () => {
    server = server.map((p) => (p.id === "3" ? { ...p, canManage: false } : p));
    renderTree();
    await waitFor(() => expect(projectLink("Clientes")).toBeInTheDocument());
    openMenu("Clientes");
    expect(
      screen.getByRole("menuitem", { name: "Rename" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /^Delete/ })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Privacy and members" }),
    ).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    openMenu("fazer.ai");
    expect(
      screen.getByRole("menuitem", { name: "Privacy and members" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /^Delete/ }),
    ).toBeInTheDocument();
  });

  test("move: a descendant is not a place the project can go", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    openMenu("fazer.ai");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “fazer.ai”",
    });
    expect(
      within(picker).getByRole("radio", { name: /^Clientes/ }),
    ).toBeDisabled();
    expect(
      within(picker).getByRole("radio", {
        name: "Top level (no parent) current place",
      }),
    ).toBeDisabled();
    expect(
      within(picker).getByRole("radio", { name: /^Pessoal/ }),
    ).toBeEnabled();
  });

  // NOTE: fazer-ai/projects#581. The filter matched case but not accents, and kept the tree's order.
  test("move: the picker's filter folds accents, ranks a name that starts with it first and says where each hit is", async () => {
    server = [
      ...server,
      node("42", "Operações", null),
      node("43", "Apoio às operações", "3"),
    ];
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    fireEvent.change(within(picker).getByRole("searchbox"), {
      target: { value: "operacoes" },
    });
    expect(
      within(picker)
        .getAllByRole("radio")
        .map((radio) => radio.closest("label")?.textContent),
    ).toEqual(["Operações", "fazer.ai › Clientes › Apoio às operações"]);
  });

  // NOTE: fazer-ai/projects#264. A sub-project whose parent the reader cannot see comes with
  // `parentId: null` and shows at the root of the sidebar, but it is not at the root: moving it
  // there is a real move.
  test("move: a sub-project under a parent the reader cannot see may still go to the top level", async () => {
    server = [
      ...server,
      node("41", "Sob oculto", null, {
        access: "INHERIT",
        visibility: "members",
        parentVisibility: "members",
      }),
    ];
    renderTree();
    await waitFor(() => expect(projectLink("Sob oculto")).toBeInTheDocument());
    openMenu("Sob oculto");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Sob oculto”",
    });
    expect(
      within(picker).getByRole("radio", { name: "Top level (no parent)" }),
    ).toBeEnabled();
  });

  test("move: a move that changes who sees the project asks first, and only the confirmation sends it (#204)", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    fireEvent.click(within(picker).getByRole("radio", { name: /^Pessoal/ }));
    await act(async () => {
      fireEvent.click(
        within(picker).getByRole("button", { name: "Move here" }),
      );
    });
    const confirmation = await screen.findByRole("dialog", {
      name: "Move “Duplicado”?",
    });
    expect(confirmation).toHaveTextContent(
      "“Duplicado” and the sub-projects that inherit from it will be visible only to those who see “Pessoal”, no longer to everyone in the workspace. Its own owner and members, those of the sub-projects, and admins keep access.",
    );
    expect(
      api.calls.filter((call) => call.path.endsWith("/move")),
    ).toHaveLength(0);
    await act(async () => {
      fireEvent.click(
        within(confirmation).getByRole("button", { name: "Move" }),
      );
    });
    await waitFor(() =>
      expect(
        api.calls.filter(
          (call) =>
            call.method === "POST" && call.path === "/api/v1/projects/4/move",
        ),
      ).toHaveLength(1),
    );
    // NOTE: Codex r1 on #213: the confirmed move goes out keyed, like every other move, so a retry
    // after a lost answer replays it instead of moving again.
    const [moved] = api.calls.filter((call) => call.path.endsWith("/move"));
    expect(moved?.headers["idempotency-key"]).toBeTruthy();
  });

  // NOTE: Codex r18 and r19 on #213. A move that changes who sees the project needs its owner or an
  // admin, and the server is the judge: the tree cannot tell two private branches with the same
  // people apart, so a reader without canManage still sends the move, and only a 403 refuses it.
  test("move: a reader who may not change privacy still sends a move between two private branches, and the server decides (#204)", async () => {
    server.push(
      node("8", "Alfa", null, { isPrivate: true }),
      node("9", "Beta", null, { isPrivate: true }),
      node("10", "Contrato", "8", {
        visibility: "members",
        parentVisibility: "members",
        canManage: false,
      }),
    );
    api.restore();
    api = installFakeApi({
      "POST /api/v1/projects/:id/move": (call: FakeCall) =>
        mark(idOf(call), {
          parentId: (call.body as { parentId: string }).parentId,
        }),
      ...routes(),
    });
    renderTree();
    await waitFor(() => expect(projectLink("Contrato")).toBeInTheDocument());
    openMenu("Contrato");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Contrato”",
    });
    fireEvent.click(within(picker).getByRole("radio", { name: /^Beta/ }));
    await act(async () => {
      fireEvent.click(
        within(picker).getByRole("button", { name: "Move here" }),
      );
    });
    const confirmation = await screen.findByRole("dialog", {
      name: "Move “Contrato”?",
    });
    await act(async () => {
      fireEvent.click(
        within(confirmation).getByRole("button", { name: "Move" }),
      );
    });
    await waitFor(() =>
      expect(
        api.calls.filter(
          (call) =>
            call.method === "POST" && call.path === "/api/v1/projects/10/move",
        ),
      ).toHaveLength(1),
    );
    expect(
      screen.queryByText(
        "This move changes who can see “Contrato”, and only its owner or an admin can do that.",
      ),
    ).not.toBeInTheDocument();
  });

  test("move: the server's refusal of a move that changes who sees the project names the move (#204)", async () => {
    server = server.map((p) => (p.id === "4" ? { ...p, canManage: false } : p));
    api.restore();
    api = installFakeApi({
      "POST /api/v1/projects/:id/move": () =>
        reply(403, {
          error:
            "Only the project owner or an admin can change its privacy or members",
        }),
      ...routes(),
    });
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    fireEvent.click(within(picker).getByRole("radio", { name: /^Pessoal/ }));
    await act(async () => {
      fireEvent.click(
        within(picker).getByRole("button", { name: "Move here" }),
      );
    });
    const confirmation = await screen.findByRole("dialog", {
      name: "Move “Duplicado”?",
    });
    await act(async () => {
      fireEvent.click(
        within(confirmation).getByRole("button", { name: "Move" }),
      );
    });
    expect(
      await screen.findByText(
        "This move changes who can see “Duplicado”, and only its owner or an admin can do that.",
      ),
    ).toBeInTheDocument();
    expect(
      api.calls.filter((call) => call.path === "/api/v1/projects/4/move"),
    ).toHaveLength(1);
  });

  test("the move picker's radios are disabled while a move is in flight, so a later pick is not silently dropped", async () => {
    // NOTE: `selected` is captured into `target` at the moment `handleSubmit` runs; picking a
    // different radio while that request is pending only changes what's checked on screen, and a
    // successful move then closes the modal, discarding that pick as if it had gone through
    // (round 10 review).
    const gate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/projects/:id/move": async (call: FakeCall) => {
        await gate.promise;
        return mark(idOf(call), {
          parentId: (call.body as { parentId: string | null }).parentId,
        });
      },
    });
    renderTree();
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Move to…");
    const picker = await screen.findByRole("dialog", {
      name: "Move “Duplicado”",
    });
    const clientes = within(picker).getByRole("radio", { name: /^Clientes/ });
    const pessoal = within(picker).getByRole("radio", { name: /^Pessoal/ });
    fireEvent.click(clientes);
    await act(async () => {
      fireEvent.click(
        within(picker).getByRole("button", { name: "Move here" }),
      );
    });
    await waitFor(() => expect(pessoal).toBeDisabled());
    fireEvent.click(pessoal);
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const move = api.calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/move"),
    );
    expect(move?.body).toEqual({ parentId: "3" });
  });

  test("a refusal from the server is shown and the tree stays as it was", async () => {
    renderTree();
    await waitFor(() => expect(projectLink("fazer.ai")).toBeInTheDocument());
    api.restore();
    api = installFakeApi({
      "POST /api/v1/projects/2/archive": () =>
        reply(403, { error: "Não pode." }),
      ...routes(),
    });
    openMenu("fazer.ai");
    await pick("Archive");
    expect(await screen.findByText("Não pode.")).toBeInTheDocument();
    expect(projectLink("fazer.ai")).toBeInTheDocument();
  });

  test("a task write anywhere rereads the tree, so the open counts follow", async () => {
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
            <TasksLiveProvider enabled socket={null}>
              <LiveHandle />
              <MemoryRouter initialEntries={["/"]}>
                <SidebarProvider>
                  <ProjectTreeProvider>
                    <ProjectActionsProvider>
                      <ProjectTree />
                    </ProjectActionsProvider>
                  </ProjectTreeProvider>
                </SidebarProvider>
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    await waitFor(() =>
      expect(projectLink("Duplicado")).toHaveAccessibleName(/2 open tasks/),
    );
    server = server.map((p) => (p.id === "4" ? { ...p, openCount: 5 } : p));
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(projectLink("Duplicado")).toHaveAccessibleName(/5 open tasks/),
    );
  });

  test("merging a project invalidates open task views, not just the tree", async () => {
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
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter initialEntries={["/"]}>
                <SidebarProvider>
                  <ProjectTreeProvider>
                    <ProjectActionsProvider>
                      <ProjectTree />
                    </ProjectActionsProvider>
                  </ProjectTreeProvider>
                </SidebarProvider>
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    // NOTE: `views/counts` reloads only from `useTasksLive().invalidate()`, so a fresh call to it
    // after the write is proof the merge invalidated task views and not just the tree.
    const before = api.calls.filter(
      (call) => call.path === "/api/v1/views/counts",
    ).length;
    openMenu("Duplicado");
    await pick("Merge into…");
    const picker = await screen.findByRole("dialog", {
      name: "Merge “Duplicado” into…",
    });
    fireEvent.click(within(picker).getByRole("radio", { name: /^fazer\.ai/ }));
    await act(async () => {
      fireEvent.click(within(picker).getByRole("button", { name: "Continue" }));
    });
    const confirm = await screen.findByRole("dialog", {
      name: "Merge “Duplicado” into “fazer.ai”?",
    });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Merge" }));
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/views/counts").length,
      ).toBeGreaterThan(before),
    );
  });

  test("renaming a project invalidates open task views, not just the tree", async () => {
    // NOTE: a rename changes `task.project.title`, embedded in every task the renamed project
    // owns, but the write itself has nothing of its own to tell an open task list to reread — only
    // the tree's own revision moves. Without `affectsTasks` on the rename write, Today, Upcoming
    // and any open saved view kept showing the OLD title until an unrelated task write, or a tab
    // focus, happened to reread them (round 16 review). Same proof as the merge test above:
    // `views/counts` only reloads from `useTasksLive().invalidate()`.
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "PATCH /api/v1/projects/:id": (call: FakeCall) =>
        mark(idOf(call), call.body as Partial<ProjectNode>),
    });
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
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter initialEntries={["/"]}>
                <SidebarProvider>
                  <ProjectTreeProvider>
                    <ProjectActionsProvider>
                      <ProjectTree />
                    </ProjectActionsProvider>
                  </ProjectTreeProvider>
                </SidebarProvider>
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    const before = api.calls.filter(
      (call) => call.path === "/api/v1/views/counts",
    ).length;
    openMenu("Duplicado");
    await pick("Rename");
    const dialog = await screen.findByRole("dialog", {
      name: "Rename project",
    });
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Name/ }), {
      target: { value: "Duplicado 2" },
    });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/views/counts").length,
      ).toBeGreaterThan(before),
    );
  });

  // NOTE: fazer-ai/projects#225. Archiving takes the project's tasks out of My tasks, Today, Next 7
  // days and their counters, and unarchiving puts them back, so both writes reread the task views
  // themselves, without waiting for the socket's `projects.changed`. Same proof as the two above.
  test("archiving and unarchiving a project invalidate the open task views and the counters", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "POST /api/v1/projects/:id/unarchive": (call: FakeCall) =>
        mark(idOf(call), { archivedAt: null }),
    });
    localStorage.setItem("@app:project-tree-show-archived", "true");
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
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter initialEntries={["/"]}>
                <SidebarProvider>
                  <ProjectTreeProvider>
                    <ProjectActionsProvider>
                      <ProjectTree />
                    </ProjectActionsProvider>
                  </ProjectTreeProvider>
                </SidebarProvider>
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    const countsReads = () =>
      api.calls.filter((call) => call.path === "/api/v1/views/counts").length;
    for (const action of ["Archive", "Unarchive"]) {
      const before = countsReads();
      openMenu("Duplicado");
      await pick(action);
      await waitFor(() =>
        expect(
          api.calls.some(
            (call) =>
              call.path === `/api/v1/projects/4/${action.toLowerCase()}`,
          ),
        ).toBe(true),
      );
      await waitFor(() => expect(countsReads()).toBeGreaterThan(before));
    }
  });
});

// NOTE: fazer-ai/projects#66. The connection can drop in two places. Before any answer (a handler that
// throws), Eden resolves `{ error }` and the modal already recovered. While the client reads the
// answer's body (`cutMidBody`), Eden REJECTS: the rejection escaped every submit handler, `busy`
// stayed set, and `closeDisabled` shut every way out of the dialog until a reload. The server has
// already written in that case, so the tree is read again.
describe("a project modal whose submission loses its answer (#66)", () => {
  function DescriptionOpener() {
    const { editDescription } = useProjectActions();
    return (
      <button
        type="button"
        onClick={() =>
          editDescription({
            ...detail(server.find((p) => p.id === "4") as ProjectNode),
          } as never)
        }
      >
        Open description
      </button>
    );
  }

  type Flow = {
    name: string;
    route: string;
    write: (call: FakeCall) => unknown;
    failure: string;
    open: () => Promise<HTMLElement>;
    submit: string;
  };
  const flows: Flow[] = [
    {
      name: "the new-project form",
      route: "POST /api/v1/projects",
      write: (call) => {
        const created = node(
          "100",
          (call.body as { title: string }).title,
          null,
        );
        server.push(created);
        return reply(201, detail(created));
      },
      failure: "Could not create the project.",
      open: async () => {
        fireEvent.click(screen.getByRole("button", { name: "New project" }));
        const dialog = await screen.findByRole("dialog", {
          name: "New project",
        });
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Name" }),
          {
            target: { value: "Financeiro" },
          },
        );
        return dialog;
      },
      submit: "Create",
    },
    {
      name: "the rename form",
      route: "PATCH /api/v1/projects/:id",
      write: (call) => mark(idOf(call), call.body as Partial<ProjectNode>),
      failure: "Could not rename the project.",
      open: async () => {
        openMenu("Duplicado");
        await pick("Rename");
        const dialog = await screen.findByRole("dialog", {
          name: "Rename project",
        });
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: /Name/ }),
          {
            target: { value: "Duplicado 2" },
          },
        );
        return dialog;
      },
      submit: "Save",
    },
    {
      name: "the sharing dialog",
      route: "PATCH /api/v1/projects/:id",
      write: (call) => mark(idOf(call), call.body as Partial<ProjectNode>),
      failure: "Could not save privacy and members.",
      open: async () => {
        openMenu("Duplicado");
        await pick("Privacy and members");
        const dialog = await screen.findByRole("dialog", {
          name: "Privacy and members",
        });
        const privacy = await within(dialog).findByRole("switch", {
          name: "Private project",
        });
        fireEvent.click(privacy);
        return dialog;
      },
      submit: "Save",
    },
    {
      name: "the description dialog",
      route: "PATCH /api/v1/projects/:id",
      write: (call) => mark(idOf(call), call.body as Partial<ProjectNode>),
      failure: "Could not save the description.",
      open: async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Open description" }),
        );
        const dialog = await screen.findByRole("dialog", {
          name: "Project description",
        });
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Description" }),
          {
            target: { value: "Uma descrição" },
          },
        );
        return dialog;
      },
      submit: "Save",
    },
    {
      name: "the move picker",
      route: "POST /api/v1/projects/:id/move",
      write: (call) =>
        mark(idOf(call), {
          parentId: (call.body as { parentId: string | null }).parentId,
        }),
      failure: "Could not move the project.",
      open: async () => {
        openMenu("Duplicado");
        await pick("Move to…");
        const dialog = await screen.findByRole("dialog", {
          name: "Move “Duplicado”",
        });
        fireEvent.click(
          within(dialog).getByRole("radio", { name: /^Clientes/ }),
        );
        return dialog;
      },
      submit: "Move here",
    },
  ];

  function renderWith(write: (call: FakeCall) => unknown, route: string) {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": () => ({ data: [] }),
      "GET /api/v1/projects/:id": (call: FakeCall) =>
        detail(server.find((p) => p.id === idOf(call)) as ProjectNode),
      [route]: write,
    });
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MemoryRouter initialEntries={["/"]}>
            <SidebarProvider>
              <ProjectTreeProvider>
                <ProjectActionsProvider>
                  <ProjectTree />
                  <DescriptionOpener />
                </ProjectActionsProvider>
              </ProjectTreeProvider>
            </SidebarProvider>
          </MemoryRouter>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
  }

  async function submitAndSettle(dialog: HTMLElement, submit: string) {
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: submit }));
    });
  }

  for (const flow of flows) {
    test(`${flow.name}: an answer cut mid-body leaves it usable, says the answer was lost and rereads the tree`, async () => {
      renderWith((call) => {
        const answer = flow.write(call) as { status?: number; body?: unknown };
        return cutMidBody(
          answer && "status" in answer && "body" in answer
            ? (answer.status as number)
            : 200,
          answer && "status" in answer && "body" in answer
            ? answer.body
            : answer,
        );
      }, flow.route);
      await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
      const dialog = await flow.open();
      await submitAndSettle(dialog, flow.submit);
      expect(
        await findToast(
          "The connection dropped before the answer arrived. Check whether the change was made before trying again.",
        ),
      ).toBeInTheDocument();
      const [method, pattern] = flow.route.split(" ") as [string, string];
      const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, "[^/]+")}$`);
      const writeAt = api.calls.findIndex(
        (c) => c.method === method && re.test(c.path),
      );
      expect(writeAt).toBeGreaterThan(-1);
      await waitFor(() =>
        expect(
          api.calls
            .slice(writeAt + 1)
            .some((c) => c.path === "/api/v1/projects/tree"),
        ).toBe(true),
      );
      await waitFor(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toBeEnabled();
      expect(
        within(dialog).getByRole("button", { name: "Close" }),
      ).toBeEnabled();
    });

    test(`${flow.name}: no answer at all leaves it usable and says to check the connection (#129)`, async () => {
      renderWith(() => {
        throw new TypeError("Failed to fetch");
      }, flow.route);
      await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
      const dialog = await flow.open();
      await submitAndSettle(dialog, flow.submit);
      expect(
        await findToast(
          "Could not reach the server. Check your connection and try again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByText(flow.failure)).not.toBeInTheDocument();
      await waitFor(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      expect(
        within(dialog).getByRole("button", { name: "Cancel" }),
      ).toBeEnabled();
    });
  }

  // NOTE: #129: the project modals read Eden's `{ error }` themselves, so they follow the #62 rule
  // through `apiErrorMessage`: a 5xx body is never shown, a 4xx keeps the API's words, and a 429 gets
  // the screen's own line because <GlobalApiToasts> already says "Too many requests".
  const refusals: Array<{
    name: string;
    status: number;
    body: unknown;
    shows: (flow: Flow) => string;
    hides?: string;
  }> = [
    {
      name: "a 500 shows the translated server line, not the body",
      status: 500,
      body: { error: "Internal Server Error" },
      shows: () =>
        "Something went wrong on the server. Try again in a few moments.",
      hides: "Internal Server Error",
    },
    {
      name: "a 503 shows the unavailable line, not the body",
      status: 503,
      body: { error: "Service temporarily unavailable" },
      shows: () =>
        "The server is unavailable right now. Try again in a few moments.",
      hides: "Service temporarily unavailable",
    },
    {
      name: "a 4xx keeps the API's own words",
      status: 409,
      body: { error: "Esse nome já existe aqui." },
      shows: () => "Esse nome já existe aqui.",
    },
    {
      name: "a 429 shows the modal's own line, not the rate limit again",
      status: 429,
      body: { error: "Too many requests" },
      shows: (flow) => flow.failure,
      hides: "Too many requests",
    },
    {
      name: "Elysia's validation report gets the modal's own line",
      status: 422,
      body: { type: "validation", on: "body", summary: "Expected string" },
      shows: (flow) => flow.failure,
      hides: "Expected string",
    },
  ];

  for (const flow of flows) {
    for (const refusal of refusals) {
      test(`${flow.name}: ${refusal.name} (#129)`, async () => {
        renderWith(() => reply(refusal.status, refusal.body), flow.route);
        await waitFor(() =>
          expect(projectLink("Duplicado")).toBeInTheDocument(),
        );
        const dialog = await flow.open();
        await submitAndSettle(dialog, flow.submit);
        expect(await findToast(refusal.shows(flow))).toBeInTheDocument();
        if (refusal.hides)
          expect(screen.queryByText(refusal.hides)).not.toBeInTheDocument();
        await waitFor(() =>
          expect(
            within(dialog).getByRole("button", { name: flow.submit }),
          ).toBeEnabled(),
        );
      });
    }
  }

  test("a create whose answer was cut shows the project it made once the tree is read again", async () => {
    renderWith((call) => {
      const created = node("100", (call.body as { title: string }).title, null);
      server.push(created);
      return cutMidBody(201, detail(created));
    }, "POST /api/v1/projects");
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    const dialog = await flows[0]?.open();
    if (!dialog) throw new Error("no dialog");
    await submitAndSettle(dialog, "Create");
    // NOTE: the open dialog hides the tree from the accessibility tree, hence `hidden`.
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: /^Financeiro\b/, hidden: true }),
      ).toBeInTheDocument(),
    );
  });

  // NOTE: busy is cleared on a failure only, never in a `finally`: after a success `modal.close()`
  // starts the exit animation, the dialog stays mounted and clickable, and a Save that came back
  // there ran the write twice (docs/modals.md). happy-dom plays no animation, so these render each
  // modal with a `close` that leaves it open, which is what the animation window looks like.
  function HeldOpen({
    which,
    onDone,
    reject,
  }: {
    which: "form" | "description" | "picker" | "sharing";
    onDone: () => Promise<boolean>;
    reject?: boolean;
  }) {
    const real = useModalController<unknown>();
    const modal = { ...real, close: () => {} } as never;
    const target = server.find((p) => p.id === "4") as ProjectNode;
    const submit = () =>
      reject ? Promise.reject(new TypeError("Failed to fetch")) : onDone();
    return (
      <>
        <button
          type="button"
          onClick={() =>
            real.open(
              (which === "form"
                ? { mode: "rename", node: target }
                : which === "description"
                  ? { node: target, description: null }
                  : which === "picker"
                    ? { mode: "move", node: target }
                    : target) as never,
            )
          }
        >
          Open
        </button>
        {which === "form" && (
          <ProjectFormModal modal={modal} onSubmit={submit} />
        )}
        {which === "description" && (
          <ProjectDescriptionModal modal={modal} onSave={submit} />
        )}
        {which === "picker" && (
          <ProjectPickerModal modal={modal} nodes={server} onPick={submit} />
        )}
        {which === "sharing" && (
          <ProjectSharingModal
            modal={modal}
            parentOf={() => null}
            onSave={submit}
          />
        )}
      </>
    );
  }

  const held: {
    which: "form" | "description" | "picker" | "sharing";
    edit: (dialog: HTMLElement) => Promise<void>;
    submit: string;
  }[] = [
    {
      which: "form",
      edit: async (dialog) => {
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: /Name/ }),
          {
            target: { value: "Duplicado 2" },
          },
        );
      },
      submit: "Save",
    },
    {
      which: "description",
      edit: async (dialog) => {
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Description" }),
          {
            target: { value: "Uma descrição" },
          },
        );
      },
      submit: "Save",
    },
    {
      which: "picker",
      edit: async (dialog) => {
        fireEvent.click(
          within(dialog).getByRole("radio", { name: /^Clientes/ }),
        );
      },
      submit: "Move here",
    },
    {
      which: "sharing",
      edit: async (dialog) => {
        fireEvent.click(
          await within(dialog).findByRole("switch", {
            name: "Private project",
          }),
        );
      },
      submit: "Save",
    },
  ];

  for (const { which, edit, submit } of held) {
    for (const outcome of ["success", "rejection"] as const) {
      test(`the ${which} modal ${outcome === "success" ? "keeps Save disabled after a success, while it is still on screen" : "comes back usable after a rejected call"}`, async () => {
        api.restore();
        api = installFakeApi({
          ...routes(),
          "GET /api/v1/people": () => ({ data: [] }),
          "GET /api/v1/projects/:id": (call: FakeCall) =>
            detail(server.find((p) => p.id === idOf(call)) as ProjectNode),
        });
        let calls = 0;
        render(
          <TooltipPrimitive.Provider>
            <ToastProvider>
              <MemoryRouter>
                <HeldOpen
                  which={which}
                  reject={outcome === "rejection"}
                  onDone={async () => {
                    calls++;
                    return true;
                  }}
                />
              </MemoryRouter>
            </ToastProvider>
          </TooltipPrimitive.Provider>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Open" }));
        const dialog = await screen.findByRole("dialog");
        await edit(dialog);
        const button = within(dialog).getByRole("button", { name: submit });
        await act(async () => {
          fireEvent.click(button);
        });
        if (outcome === "success") {
          expect(calls).toBe(1);
          expect(button).toBeDisabled();
          await act(async () => {
            fireEvent.click(button);
          });
          expect(calls).toBe(1);
        } else {
          await waitFor(() => expect(button).toBeEnabled());
          expect(
            within(dialog).getByRole("button", { name: "Cancel" }),
          ).toBeEnabled();
        }
      });
    }
  }
});

// NOTE: fazer-ai/projects#128. The project modals sent no Idempotency-Key, so a retry after a lost
// answer (the server had already written) wrote again: through a cutting proxy, three attempts left
// three identical projects. Each modal submission now carries one, reused on a retry of the SAME
// submission, and new for a different body, after a success, after a final 4xx, and on a new open.
// The fake below keeps a ledger like the API's: a key it has recorded answers the recorded result
// without writing again.
describe("project modal submissions carry an Idempotency-Key (#128)", () => {
  function DescriptionOpener() {
    const { editDescription } = useProjectActions();
    return (
      <button
        type="button"
        onClick={() =>
          editDescription({
            ...detail(server.find((p) => p.id === "4") as ProjectNode),
          } as never)
        }
      >
        Open description
      </button>
    );
  }

  type Answer = "ok" | "cut" | "500" | "422";
  type Flow = {
    name: string;
    route: string;
    write: (call: FakeCall) => unknown;
    open: (value: string) => Promise<HTMLElement>;
    edit: (dialog: HTMLElement, value: string) => void;
    submit: string;
  };
  const renameInput = (dialog: HTMLElement) =>
    within(dialog).getByRole("textbox", { name: /Name/ });
  const flows: Flow[] = [
    {
      name: "the new-project form",
      route: "POST /api/v1/projects",
      write: (call) => {
        const created = node(
          String(100 + server.length),
          (call.body as { title: string }).title,
          null,
        );
        server.push(created);
        return detail(created);
      },
      open: async (value) => {
        fireEvent.click(screen.getByRole("button", { name: "New project" }));
        const dialog = await screen.findByRole("dialog", {
          name: "New project",
        });
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Name" }),
          {
            target: { value },
          },
        );
        return dialog;
      },
      edit: (dialog, value) =>
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Name" }),
          {
            target: { value },
          },
        ),
      submit: "Create",
    },
    {
      name: "the rename form",
      route: "PATCH /api/v1/projects/:id",
      write: (call) => mark(idOf(call), call.body as Partial<ProjectNode>),
      open: async (value) => {
        openMenu("Duplicado");
        await pick("Rename");
        const dialog = await screen.findByRole("dialog", {
          name: "Rename project",
        });
        fireEvent.change(renameInput(dialog), { target: { value } });
        return dialog;
      },
      edit: (dialog, value) =>
        fireEvent.change(renameInput(dialog), { target: { value } }),
      submit: "Save",
    },
    {
      name: "the description dialog",
      route: "PATCH /api/v1/projects/:id",
      write: (call) => mark(idOf(call), call.body as Partial<ProjectNode>),
      open: async (value) => {
        fireEvent.click(
          screen.getByRole("button", { name: "Open description" }),
        );
        const dialog = await screen.findByRole("dialog", {
          name: "Project description",
        });
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Description" }),
          {
            target: { value },
          },
        );
        return dialog;
      },
      edit: (dialog, value) =>
        fireEvent.change(
          within(dialog).getByRole("textbox", { name: "Description" }),
          {
            target: { value },
          },
        ),
      submit: "Save",
    },
  ];

  let answers: Answer[] = [];
  let writes = 0;
  let ledger = new Map<string, unknown>();
  function renderWith(flow: Flow) {
    answers = [];
    writes = 0;
    ledger = new Map();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": () => ({ data: [] }),
      "GET /api/v1/projects/:id": (call: FakeCall) =>
        detail(server.find((p) => p.id === idOf(call)) as ProjectNode),
      "POST /api/v1/projects/:id/move": (call: FakeCall) =>
        answerWith(call, (c) =>
          mark(idOf(c), {
            parentId: (c.body as { parentId: string | null }).parentId,
          }),
        ),
      [flow.route]: (call: FakeCall) => answerWith(call, flow.write),
    });
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MemoryRouter initialEntries={["/"]}>
            <SidebarProvider>
              <ProjectTreeProvider>
                <ProjectActionsProvider>
                  <ProjectTree />
                  <DescriptionOpener />
                </ProjectActionsProvider>
              </ProjectTreeProvider>
            </SidebarProvider>
          </MemoryRouter>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
  }
  function answerWith(call: FakeCall, write: (call: FakeCall) => unknown) {
    const key = call.headers["idempotency-key"];
    const answer = answers.shift() ?? "ok";
    if (answer === "422") return reply(422, { error: "Recusado." });
    if (answer === "500") return reply(500, { error: "boom" });
    let result: unknown;
    if (key && ledger.has(key)) result = ledger.get(key);
    else {
      writes++;
      result = write(call);
      if (key) ledger.set(key, result);
    }
    return answer === "cut" ? cutMidBody(200, result) : result;
  }
  const keysSent = (route: string) => {
    const [method, pattern] = route.split(" ") as [string, string];
    const re = new RegExp(`^${pattern.replace(/:[a-zA-Z]+/g, "[^/]+")}$`);
    return api.calls
      .filter((c) => c.method === method && re.test(c.path))
      .map((c) => c.headers["idempotency-key"]);
  };
  async function submitAndSettle(dialog: HTMLElement, submit: string) {
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: submit }));
    });
    await waitFor(() => {
      const button = screen.queryByRole("button", {
        name: submit,
        hidden: true,
      });
      if (button) expect(button).not.toHaveAttribute("aria-busy", "true");
    });
    await act(async () => {});
  }
  const until = async (fn: () => void) => waitFor(fn);

  for (const flow of flows) {
    test(`${flow.name}: a retry after a lost answer reuses the key, and the write happens once`, async () => {
      renderWith(flow);
      await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
      const dialog = await flow.open("Novo valor");
      answers = ["cut"];
      await submitAndSettle(dialog, flow.submit);
      await until(() => expect(keysSent(flow.route)).toHaveLength(1));
      await until(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      await submitAndSettle(dialog, flow.submit);
      await until(() => expect(keysSent(flow.route)).toHaveLength(2));
      const [first, second] = keysSent(flow.route);
      expect(first).toBeTruthy();
      expect(second).toBe(first);
      expect(writes).toBe(1);
    });

    test(`${flow.name}: a 5xx keeps the key for the retry; a 422 or a changed body gets a new one`, async () => {
      renderWith(flow);
      await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
      const dialog = await flow.open("Valor A");
      answers = ["500", "422", "500"];
      await submitAndSettle(dialog, flow.submit);
      await until(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      await submitAndSettle(dialog, flow.submit);
      await until(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      await submitAndSettle(dialog, flow.submit);
      await until(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      flow.edit(dialog, "Valor B");
      await submitAndSettle(dialog, flow.submit);
      await until(() => expect(keysSent(flow.route)).toHaveLength(4));
      const [afterServerError, afterRefusal, sameBodyAgain, changedBody] =
        keysSent(flow.route);
      // NOTE: 500 then retry: same key. 422 is final: the next attempt, same body, is a new key.
      expect(afterRefusal).toBe(afterServerError);
      expect(sameBodyAgain).not.toBe(afterRefusal);
      expect(changedBody).not.toBe(sameBodyAgain);
    });

    test(`${flow.name}: a new open is a new submission, with a new key, even with the same values`, async () => {
      renderWith(flow);
      await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
      let dialog = await flow.open("Mesmo valor");
      answers = ["500"];
      await submitAndSettle(dialog, flow.submit);
      await until(() =>
        expect(
          within(dialog).getByRole("button", { name: flow.submit }),
        ).toBeEnabled(),
      );
      await act(async () => {
        fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      });
      const discard = screen.queryByRole("button", { name: "Discard" });
      if (discard) {
        await act(async () => {
          fireEvent.click(discard);
        });
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      dialog = await flow.open("Mesmo valor");
      await submitAndSettle(dialog, flow.submit);
      await until(() => expect(keysSent(flow.route)).toHaveLength(2));
      const [first, second] = keysSent(flow.route);
      expect(second).not.toBe(first);
    });
  }

  test("the sharing dialog and the move picker send the key and reuse it after a lost answer", async () => {
    renderWith({ ...flows[1], route: "PATCH /api/v1/projects/:id" } as Flow);
    await waitFor(() => expect(projectLink("Duplicado")).toBeInTheDocument());
    openMenu("Duplicado");
    await pick("Privacy and members");
    let dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    fireEvent.click(
      await within(dialog).findByRole("switch", { name: "Private project" }),
    );
    answers = ["cut"];
    await submitAndSettle(dialog, "Save");
    await until(() =>
      expect(
        within(dialog).getByRole("button", { name: "Save" }),
      ).toBeEnabled(),
    );
    await submitAndSettle(dialog, "Save");
    await until(() =>
      expect(keysSent("PATCH /api/v1/projects/:id")).toHaveLength(2),
    );
    const [shareFirst, shareSecond] = keysSent("PATCH /api/v1/projects/:id");
    expect(shareFirst).toBeTruthy();
    expect(shareSecond).toBe(shareFirst);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    openMenu("Duplicado");
    await pick("Move to…");
    dialog = await screen.findByRole("dialog", { name: "Move “Duplicado”" });
    fireEvent.click(within(dialog).getByRole("radio", { name: /^Clientes/ }));
    answers = ["cut"];
    await submitAndSettle(dialog, "Move here");
    await until(() =>
      expect(
        within(dialog).getByRole("button", { name: "Move here" }),
      ).toBeEnabled(),
    );
    await submitAndSettle(dialog, "Move here");
    await until(() =>
      expect(keysSent("POST /api/v1/projects/:id/move")).toHaveLength(2),
    );
    const [moveFirst, moveSecond] = keysSent("POST /api/v1/projects/:id/move");
    expect(moveFirst).toBeTruthy();
    expect(moveSecond).toBe(moveFirst);
    expect(moveFirst).not.toBe(shareFirst);
  });
});

// NOTE: fazer-ai/projects#302 and the review on #309. The tree lives in the mobile drawer too, a
// Radix dialog that takes Escape back from a toast raised over it. A project's menu open in the
// drawer is portaled inside it, so it is a layer between the focus and the drawer: Escape there,
// with a toast raised after the menu opened, must not close the drawer behind the menu.
describe("ProjectTree in the mobile drawer", () => {
  test("Escape in a project's menu with a toast raised over it leaves the drawer open", async () => {
    const { Sidebar } = await import("@/client/components/Sidebar");
    const { useSidebar } = await import("@/client/contexts/SidebarContext");
    const { useToast } = await import("@/client/components/Toast");
    const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
    const handles: {
      sidebar?: ReturnType<typeof useSidebar>;
      toasts?: ReturnType<typeof useToast>;
    } = {};
    function Handles() {
      handles.sidebar = useSidebar();
      handles.toasts = useToast();
      return null;
    }
    render(
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <ThemeProvider>
            <MemoryRouter>
              <SidebarProvider>
                <ProjectTreeProvider>
                  <ProjectActionsProvider>
                    <Handles />
                    <Sidebar
                      sections={(options) => <ProjectTree {...options} />}
                    />
                  </ProjectActionsProvider>
                </ProjectTreeProvider>
              </SidebarProvider>
            </MemoryRouter>
          </ThemeProvider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    act(() => handles.sidebar?.setMobileOpen(true));
    const drawer = screen.getByRole("dialog");
    await waitFor(() =>
      expect(
        within(drawer).getByRole("button", { name: "Actions for fazer.ai" }),
      ).toBeInTheDocument(),
    );
    const trigger = within(drawer).getByRole("button", {
      name: "Actions for fazer.ai",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = within(drawer).getByRole("menu");
    act(() => handles.toasts?.showToast("Too many requests"));
    expect(
      document.querySelector('li[data-swipe-direction][data-state="open"]'),
    ).not.toBeNull();

    fireEvent.keyDown(within(menu).getAllByRole("menuitem")[0] as Element, {
      key: "Escape",
    });

    expect(handles.sidebar?.mobileOpen).toBe(true);
    expect(screen.getByRole("dialog")).toBe(drawer);
  });
});
