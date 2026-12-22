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
import { MemoryRouter } from "react-router";
import type { ProjectNode } from "@/client/lib/projects";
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

await stubModule("react-i18next", reactI18nextMock());

let user = { id: "1", role: "USER", email: "gabriel@example.com" };
let organizationRole: "owner" | "admin" | "member" | null = "member";
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user, organizationRole }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { ProjectActionsProvider } = await import(
  "@/client/components/projects/ProjectActions"
);
const { ProjectTree } = await import(
  "@/client/components/projects/ProjectTree"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");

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
    hasClosedTasks: false,
    memberIds: [],
    canManage: true,
    ...extra,
  };
}

const PEOPLE: Array<{
  id: string;
  handle: string;
  name: string;
  email: string | null;
  kind: "HUMAN" | "AGENT";
}> = [
  { id: "1", handle: "gabriel", name: "Gabriel", email: "g@x", kind: "HUMAN" },
  { id: "7", handle: "lucas", name: "Lucas", email: "l@x", kind: "HUMAN" },
  { id: "8", handle: "bia", name: "Bia", email: "b@x", kind: "HUMAN" },
];

// NOTE: what /people answers for a call, honoring `q` and `kind` like the API does.
function peopleMatching<T extends (typeof PEOPLE)[number]>(
  call: FakeCall,
  people: T[] = PEOPLE as T[],
) {
  const q = call.query.get("q")?.toLowerCase() ?? "";
  const kind = call.query.get("kind");
  return people.filter(
    (person) =>
      person.name.toLowerCase().includes(q) && (!kind || person.kind === kind),
  );
}

let server: ProjectNode[] = [];
let owners: Record<string, string> = {};
let api: ReturnType<typeof installFakeApi>;

function detail(project: ProjectNode) {
  return {
    ...project,
    description: null,
    ownerId: owners[project.id] ?? "1",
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

function routes() {
  const find = (call: FakeCall) =>
    server.find((p) => p.id === call.path.split("/")[4]);
  return {
    "GET /api/v1/projects/tree": () => ({ data: server }),
    "GET /api/v1/people": (call: FakeCall) => {
      return { data: peopleMatching(call) };
    },
    "GET /api/v1/people/:handle": (call: FakeCall) => {
      const found = PEOPLE.find((p) => p.handle === call.path.split("/")[4]);
      return found
        ? {
            id: found.id,
            handle: found.handle,
            name: found.name,
            kind: found.kind,
            timezone: "America/Sao_Paulo",
            avatarUrl: null,
            owner: null,
          }
        : reply(404, { error: "Person not found" });
    },
    "GET /api/v1/projects/:id": (call: FakeCall) => {
      const found = find(call);
      return found ? detail(found) : reply(404, { error: "Project not found" });
    },
    "PATCH /api/v1/projects/:id": (call: FakeCall) => {
      const found = find(call);
      if (!found) return reply(404, { error: "Project not found" });
      const updated = { ...found, ...(call.body as Partial<ProjectNode>) };
      server = server.map((p) => (p.id === found.id ? updated : p));
      return detail(updated);
    },
  };
}

function renderTree() {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter>
          <SidebarProvider>
            <ProjectTreeProvider>
              <ProjectActionsProvider>
                <ProjectTree />
              </ProjectActionsProvider>
            </ProjectTreeProvider>
          </SidebarProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

async function openSharing(title: string) {
  renderTree();
  const trigger = await screen.findByRole("button", {
    name: `Actions for ${title}`,
  });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  await act(async () => {
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Privacy and members" }),
    );
  });
  const dialog = await screen.findByRole("dialog", {
    name: "Privacy and members",
  });
  await within(dialog).findByRole("switch", { name: "Private project" });
  return dialog;
}

function patches() {
  return api.calls.filter((call) => call.method === "PATCH");
}

beforeEach(() => {
  user = { id: "1", role: "USER", email: "gabriel@example.com" };
  organizationRole = "member";
  owners = {};
  server = [
    node("2", "fazer.ai", null),
    node("3", "Clientes", "2"),
    node("5", "Pessoal", null, { isPrivate: true, memberIds: ["7"] }),
  ];
  api = installFakeApi(routes());
});

afterEach(() => {
  cleanup();
  api.restore();
});

describe("ProjectSharingModal", () => {
  // NOTE: fazer-ai/projects#211. Members and the people to add are listed people first, agents in
  // their own section, and a search asks for each kind apart.
  test("members and search results put people first and agents in their own section", async () => {
    const agent = {
      id: "20",
      handle: "lucas-bot",
      name: "Lucas Bot",
      email: null,
      kind: "AGENT" as const,
      owner: { id: "7", handle: "lucas", name: "Lucas", avatarUrl: null },
    };
    PEOPLE.push(agent);
    server = server.map((p) =>
      p.id === "5" ? { ...p, memberIds: ["20", "7"] } : p,
    );
    try {
      const dialog = await openSharing("Pessoal");
      const members = within(dialog).getByRole("list", { name: "People" });
      expect(
        within(members)
          .getAllByRole("listitem")
          .map((li) => li.textContent),
      ).toEqual([
        expect.stringContaining("@gabriel"),
        expect.stringContaining("@lucas"),
      ]);
      const memberAgents = within(dialog).getByRole("list", { name: "Agents" });
      expect(within(memberAgents).getByRole("listitem")).toHaveTextContent(
        "@lucas-bot",
      );
      // NOTE: fazer-ai/projects#337. The agent's avatar carries its owner's badge.
      expect(
        within(memberAgents)
          .getByRole("listitem")
          .querySelector("[data-owner-badge]"),
      ).toHaveAttribute("data-owner-badge", "lucas");

      fireEvent.change(within(dialog).getByRole("searchbox"), {
        target: { value: "lu" },
      });
      await waitFor(() =>
        expect(
          api.calls
            .filter(
              (c) => c.path === "/api/v1/people" && c.query.get("q") === "lu",
            )
            .map((c) => c.query.get("kind"))
            .sort(),
        ).toEqual(["AGENT", "HUMAN"]),
      );
    } finally {
      PEOPLE.pop();
    }
  });

  // NOTE: fazer-ai/projects#1343 (Codex r2 on #1344). A search that finds nobody is the narrow empty state.
  test("a search that finds nobody to add says so in an empty state", async () => {
    const dialog = await openSharing("Pessoal");
    fireEvent.change(within(dialog).getByRole("searchbox"), {
      target: { value: "nada-casa-com-isto" },
    });
    expectEmptyState(
      await within(dialog).findByText("Nobody else matches this search"),
      "inline",
    );
  });

  test("the arrows walk the search box and the people to add as one list, across both sections", async () => {
    const agent = {
      id: "21",
      handle: "bia-bot",
      name: "Bia Bot",
      email: null,
      kind: "AGENT" as const,
    };
    PEOPLE.push(agent);
    try {
      const dialog = await openSharing("Pessoal");
      const search = within(dialog).getByRole("searchbox");
      fireEvent.change(search, { target: { value: "bia" } });
      const agents = await within(dialog).findByRole("list", {
        name: "Agents to add",
      });
      const people = within(dialog).getByRole("list", {
        name: "People to add",
      });
      const bia = within(people).getByRole("button", { name: /^Add Bia/ });
      const bot = within(agents).getByRole("button", { name: /^Add Bia Bot/ });

      search.focus();
      fireEvent.keyDown(search, { key: "ArrowDown" });
      expect(document.activeElement).toBe(bia);
      fireEvent.keyDown(bia, { key: "ArrowDown" });
      expect(document.activeElement).toBe(bot);
      // NOTE: the last result is the end of the list, not a wrap back to the top.
      fireEvent.keyDown(bot, { key: "ArrowDown" });
      expect(document.activeElement).toBe(bot);
      fireEvent.keyDown(bot, { key: "ArrowUp" });
      expect(document.activeElement).toBe(bia);
      fireEvent.keyDown(bia, { key: "ArrowUp" });
      expect(document.activeElement).toBe(search);
    } finally {
      PEOPLE.pop();
    }
  });

  // NOTE: fazer-ai/projects#204. The dialog lists who sees the project now and where each person's
  // access comes from, as the server answers it, with the admins line; an ancestor the reader does
  // not see is not named. A failure of that list leaves the editor usable.
  test("lists who can see the project and why, naming only ancestors the server named", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/audience": () => ({
        everyone: false,
        admins: true,
        people: [
          {
            id: "1",
            handle: "gabriel",
            name: "Gabriel",
            kind: "HUMAN",
            sources: [{ via: "owner", projectId: null, title: null }],
          },
          {
            id: "7",
            handle: "lucas",
            name: "Lucas",
            kind: "HUMAN",
            sources: [
              { via: "ancestorMember", projectId: "2", title: "fazer.ai" },
            ],
          },
          {
            id: "8",
            handle: "bia",
            name: null,
            kind: "HUMAN",
            sources: [
              { via: "member", projectId: null, title: null },
              { via: "ancestorOwner", projectId: null, title: null },
            ],
          },
        ],
      }),
    });
    const dialog = await openSharing("Pessoal");
    const list = await within(dialog).findByRole("region", {
      name: "Who can see it now",
    });
    await waitFor(() => expect(list).toHaveTextContent("GabrielOwner"));
    expect(list).toHaveTextContent("LucasMember of fazer.ai");
    expect(list).toHaveTextContent("@biaMember, Owner of a project above");
    expect(list).toHaveTextContent("Admins can always see it.");
    expect(list).not.toHaveTextContent("Everyone in the workspace");
  });

  // NOTE: fazer-ai/projects#248 over #204. The people of "Who can see it now" are people shown like
  // any other: each name opens the person card, inside the dialog (#237), and the reason beside it
  // stays plain text. Lucas is both a member and in that list, so the same card has two triggers.
  test("a person in the list of who can see it opens the person card, inside the dialog", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/audience": () => ({
        everyone: false,
        admins: true,
        people: [
          {
            id: "7",
            handle: "lucas",
            name: "Lucas",
            kind: "HUMAN",
            sources: [{ via: "member", projectId: null, title: null }],
          },
          {
            id: "8",
            handle: "bia",
            name: null,
            kind: "HUMAN",
            sources: [
              { via: "ancestorMember", projectId: "2", title: "fazer.ai" },
            ],
          },
        ],
      }),
    });
    const dialog = await openSharing("Pessoal");
    const list = await within(dialog).findByRole("region", {
      name: "Who can see it now",
    });
    const bia = await within(list).findByRole("button", {
      name: "@bia: open card",
    });
    expect(bia).toHaveTextContent(/^@bia$/);
    expect(
      within(list).getByRole("button", { name: "Lucas: open card" }),
    ).toHaveTextContent(/^Lucas$/);
    expect(list).toHaveTextContent("@biaMember of fazer.ai");
    // NOTE: only the people are buttons: the admins line names nobody.
    expect(within(list).getAllByRole("button")).toHaveLength(2);

    fireEvent.click(bia);
    const card = await screen.findByRole("dialog", { name: "@bia's card" });
    expect(dialog.contains(card)).toBe(true);
    expect(
      await within(card).findByText(/^Sao Paulo \(GMT/),
    ).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Privacy and members" }),
      ).toBeNull(),
    );
  });

  // NOTE: Codex r8 on #213. A rejected audience request (the connection dropped mid-answer) used to
  // reject the dialog's whole load, which then sat on its skeleton: it now marks only that list.
  test("a dropped audience request leaves the editor usable and says the list is missing", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/audience": () =>
        cutMidBody(200, { everyone: true, admins: true, people: [] }),
    });
    const dialog = await openSharing("fazer.ai");
    expect(
      await within(dialog).findByText(
        "Could not load who can see this project.",
      ),
    ).toBeInTheDocument();
    const privacy = within(dialog).getByRole("switch", {
      name: "Private project",
    });
    expect(privacy).toBeEnabled();
    fireEvent.click(privacy);
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(patches()).toHaveLength(1));
  });

  // NOTE: fazer-ai/projects#612. The editor and the list of who can see it come in together: the
  // editor painted first and the list a frame or more later changed the dialog's height twice, and
  // it slid to the center of one, then back to the center of the other.
  test("the editor waits for the list of who can see it, and comes in with it", async () => {
    const audienceGate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id/audience": async () => {
        await audienceGate.promise;
        return { everyone: true, admins: true, people: [] };
      },
    });
    renderTree();
    const trigger = await screen.findByRole("button", {
      name: "Actions for fazer.ai",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Privacy and members" }),
      );
    });
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    // NOTE: the project and the directory have answered once the directory was asked for and a
    // few turns of the event loop went by; the audience is the one still pending.
    await waitFor(() =>
      expect(api.calls.some((call) => call.path === "/api/v1/people")).toBe(
        true,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      within(dialog).queryByRole("switch", { name: "Private project" }),
    ).toBeNull();
    expect(within(dialog).getByRole("status")).toBeInTheDocument();
    await act(async () => {
      audienceGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      await within(dialog).findByRole("switch", { name: "Private project" }),
    ).toBeEnabled();
    expect(
      within(dialog).getByText("Everyone in the workspace (public)"),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#612. A failed load says so at once, without waiting on the audience.
  test("a refused project load shows its error while the list of who can see it is still pending", async () => {
    const audienceGate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/projects/:id": () => reply(403, { error: "Forbidden" }),
      "GET /api/v1/projects/:id/audience": async () => {
        await audienceGate.promise;
        return { everyone: true, admins: true, people: [] };
      },
    });
    renderTree();
    const trigger = await screen.findByRole("button", {
      name: "Actions for fazer.ai",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Privacy and members" }),
      );
    });
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    audienceGate.resolve();
  });

  test("says when the list of who can see it did not load, and still lets the owner edit", async () => {
    const dialog = await openSharing("fazer.ai");
    expect(
      await within(dialog).findByText(
        "Could not load who can see this project.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("switch", { name: "Private project" }),
    ).toBeEnabled();
  });

  // NOTE: fazer-ai/projects#248. A member of the list is the button that opens the person card.
  test("a member in the list opens the person card, with the link to that person's tasks", async () => {
    const dialog = await openSharing("Pessoal");
    const member = await within(dialog).findByRole("button", {
      name: "Lucas: open card",
    });
    expect(member).toHaveTextContent("@lucas");

    fireEvent.click(member);
    const card = await screen.findByRole("dialog", { name: "Lucas's card" });
    expect(
      await within(card).findByText(/^Sao Paulo \(GMT/),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("link", { name: "View tasks" }),
    ).toHaveAttribute("href", "/pessoas/lucas");
    // NOTE: the card sits over the modal and leaves it open.
    expect(dialog).toBeInTheDocument();
  });

  // NOTE: the dialog is mounted by `ProjectActionsProvider`, which stays across routes: left open,
  // it sat over the person's page the link had just gone to (Codex r5 on #252).
  test("the card's link to the person's tasks closes the dialog as it leaves", async () => {
    const dialog = await openSharing("Pessoal");
    fireEvent.click(
      await within(dialog).findByRole("button", { name: "Lucas: open card" }),
    );
    const card = await screen.findByRole("dialog", { name: "Lucas's card" });
    fireEvent.click(within(card).getByRole("link", { name: "View tasks" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Privacy and members" }),
      ).toBeNull(),
    );
    expect(screen.queryByRole("dialog", { name: "Lucas's card" })).toBeNull();
  });

  test("the owner makes a project private, warns about the child that inherits it, adds someone found by search and saves both", async () => {
    const dialog = await openSharing("fazer.ai");
    const privacy = within(dialog).getByRole("switch", {
      name: "Private project",
    });
    expect(privacy).not.toBeChecked();
    fireEvent.click(privacy);
    expect(dialog).toHaveTextContent(
      "1 sub-project inherits from this one and changes with it.",
    );

    const search = within(dialog).getByRole("searchbox", {
      name: "Add someone by name, email or @handle",
    });
    fireEvent.change(search, { target: { value: "luc" } });
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.path === "/api/v1/people" && call.query.get("q") === "luc",
        ),
      ).toBe(true),
    );
    const people = within(dialog).getByRole("list", { name: "People to add" });
    await waitFor(() =>
      expect(within(people).queryByRole("button", { name: /^Add Bia/ })).toBe(
        null,
      ),
    );
    fireEvent.click(within(people).getByRole("button", { name: /^Add Lucas/ }));
    expect(search).toHaveValue("");
    expect(
      within(dialog).getByRole("button", { name: "Remove Lucas" }),
    ).toBeInTheDocument();
    // NOTE: the owner is listed as such and cannot be removed.
    expect(
      within(dialog).queryByRole("button", { name: "Remove Gabriel" }),
    ).toBeNull();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Privacy and members" }),
      ).toBeNull(),
    );
    expect(patches().map((call) => [call.path, call.body])).toEqual([
      ["/api/v1/projects/2", { isPrivate: true, memberIds: ["7"] }],
    ]);
  });

  // NOTE: fazer-ai/projects#204, Codex r1 on #213. The parent of a restricted child can be missing
  // from the tree (archived, or restricted away from this reader); what lifting the restriction
  // would let in comes from the server's `parentVisibility`, not from a guess.
  test("lifting the restriction of a child whose parent is not in the tree says what the server says it would inherit", async () => {
    server = [
      ...server,
      node("8", "Filho de arquivado", "9", {
        isPrivate: true,
        access: "RESTRICTED",
        visibility: "members",
        parentVisibility: "public",
      }),
    ];
    renderTree();
    const trigger = await screen.findByRole("button", {
      name: "Actions for Filho de arquivado",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Privacy and members" }),
      );
    });
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    const restriction = await within(dialog).findByRole("switch", {
      name: "Restrict to the people of this project",
    });
    expect(restriction).toBeChecked();
    fireEvent.click(restriction);
    expect(dialog).toHaveTextContent(
      "It inherits who sees it from the project above: everyone in the workspace.",
    );
  });

  // NOTE: fazer-ai/projects#264. A sub-project under a parent this reader cannot see comes with
  // `parentId: null`; it is still a sub-project, so the dialog offers the restriction, not the
  // root's privacy.
  test("a child whose parent the reader cannot see is edited as a child", async () => {
    server = [
      ...server,
      node("8", "Filho de oculto", null, {
        isPrivate: true,
        access: "RESTRICTED",
        visibility: "members",
        parentVisibility: "members",
      }),
    ];
    renderTree();
    const trigger = await screen.findByRole("button", {
      name: "Actions for Filho de oculto",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Privacy and members" }),
      );
    });
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    const restriction = await within(dialog).findByRole("switch", {
      name: "Restrict to the people of this project",
    });
    expect(restriction).toBeChecked();
    fireEvent.click(restriction);
    expect(dialog).toHaveTextContent(
      "It inherits who sees it from the project above: its people, plus the members below.",
    );
  });

  test("typing a new query while an older search is still in flight does not let its stale answer win", async () => {
    // NOTE: clearing the debounce timer only cancels a search that has not fired yet; one already
    // past its debounce and awaiting the network is not stopped by it. Without bumping the session
    // on every new search (not just on close/reopen/add), the "luc" request answers after the "bia"
    // one and overwrites its results (round 4 review).
    const lucasGate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": async (call: FakeCall) => {
        const q = call.query.get("q")?.toLowerCase() ?? "";
        if (q === "luc") await lucasGate.promise;
        return {
          data: peopleMatching(call),
        };
      },
    });
    const dialog = await openSharing("fazer.ai");
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    const search = within(dialog).getByRole("searchbox", {
      name: "Add someone by name, email or @handle",
    });

    fireEvent.change(search, { target: { value: "luc" } });
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.path === "/api/v1/people" && call.query.get("q") === "luc",
        ),
      ).toBe(true),
    );

    fireEvent.change(search, { target: { value: "bia" } });
    const people = within(dialog).getByRole("list", { name: "People to add" });
    // NOTE: "bia"'s own answer has landed once Lucas, who the directory listed before any search,
    // is gone and Bia is there. Waiting for Bia alone passed at once, on the directory's list, and
    // the test then only held while something else (the old, slow printing of DOM nodes in a
    // failed assertion or a warning) happened to outlast the debounce (fazer-ai/projects#118).
    await waitFor(() =>
      expect(
        within(people).queryByRole("button", { name: /^Add Lucas/ }),
      ).toBeNull(),
    );
    expect(
      within(people).getByRole("button", { name: /^Add Bia/ }),
    ).toBeInTheDocument();

    // The "luc" request answers only now, after "bia"'s own answer already landed.
    await act(async () => {
      lucasGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      within(people).queryByRole("button", { name: /^Add Lucas/ }),
    ).toBeNull();
    expect(
      within(people).getByRole("button", { name: /^Add Bia/ }),
    ).toBeInTheDocument();
  });

  test("adding someone while a search is still in flight does not let its stale answer overwrite the cleared results", async () => {
    // NOTE: `add()` clears the search and shows the directory again ahead of any answer; without
    // bumping the session there too, a search that was already in flight when "Add" was clicked
    // still lands afterwards and overwrites that reset with its own, unrelated results. "Duda"
    // does not match "luc", so she tells the two outcomes apart: still a candidate after the reset
    // wins, gone if the stale "luc"-filtered answer overwrites it.
    const withDuda = [
      ...PEOPLE,
      {
        id: "9",
        handle: "duda",
        name: "Duda",
        email: "d@x",
        kind: "HUMAN" as const,
      },
    ];
    const lucasGate = deferred<void>();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": async (call: FakeCall) => {
        const q = call.query.get("q")?.toLowerCase() ?? "";
        if (q === "luc") await lucasGate.promise;
        return { data: peopleMatching(call, withDuda) };
      },
    });
    const dialog = await openSharing("fazer.ai");
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    const search = within(dialog).getByRole("searchbox", {
      name: "Add someone by name, email or @handle",
    });
    const people = within(dialog).getByRole("list", { name: "People to add" });

    fireEvent.change(search, { target: { value: "luc" } });
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.path === "/api/v1/people" && call.query.get("q") === "luc",
        ),
      ).toBe(true),
    );

    // Added straight off the directory still shown while "luc" is in flight.
    fireEvent.click(within(people).getByRole("button", { name: /^Add Bia/ }));
    expect(search).toHaveValue("");

    await act(async () => {
      lucasGate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      within(dialog).getByRole("button", { name: "Remove Bia" }),
    ).toBeInTheDocument();
    expect(
      within(people).queryByRole("button", { name: /^Add Duda/ }),
    ).not.toBeNull();
  });

  test("removing a member saves the shorter list, and saving with nothing changed sends nothing", async () => {
    const dialog = await openSharing("Pessoal");
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Privacy and members" }),
      ).toBeNull(),
    );
    expect(patches()).toEqual([]);

    const again = await (async () => {
      const trigger = screen.getByRole("button", {
        name: "Actions for Pessoal",
      });
      act(() => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.click(trigger);
      });
      await act(async () => {
        fireEvent.click(
          screen.getByRole("menuitem", { name: "Privacy and members" }),
        );
      });
      return screen.findByRole("dialog", { name: "Privacy and members" });
    })();
    fireEvent.click(
      await within(again).findByRole("button", { name: "Remove Lucas" }),
    );
    await act(async () => {
      fireEvent.click(within(again).getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]?.body).toEqual({ isPrivate: true, memberIds: [] });
  });

  test("someone who is neither owner nor admin sees who has access, read-only", async () => {
    owners = { "5": "8" };
    const dialog = await openSharing("Pessoal");
    expect(dialog).toHaveTextContent(
      "Only the project owner or an admin can change who sees it.",
    );
    expect(
      within(dialog).getByRole("switch", { name: "Private project" }),
    ).toBeDisabled();
    expect(dialog).toHaveTextContent("Bia");
    expect(dialog).toHaveTextContent("Lucas");
    expect(
      within(dialog).queryByRole("button", { name: "Remove Lucas" }),
    ).toBeNull();
    expect(within(dialog).queryByRole("searchbox")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Save" })).toBeNull();
  });

  // NOTE: an admin of the organization, by their role in it (fazer-ai/projects#646).
  test("an admin of the organization may change a project someone else owns", async () => {
    owners = { "5": "8" };
    organizationRole = "admin";
    const dialog = await openSharing("Pessoal");
    expect(
      within(dialog).getByRole("switch", { name: "Private project" }),
    ).toBeEnabled();
    expect(
      within(dialog).getByRole("button", { name: "Remove Lucas" }),
    ).toBeInTheDocument();
  });

  test("a member outside the first directory page still shows as an active person, not 'Inactive user'", async () => {
    // NOTE: DIRECTORY_LIMIT is 200; a member (or the owner) named on the project can be anyone,
    // not just someone among the first page of active people. "Zeca" is #201, so the initial
    // directory load alone never resolves them.
    const bigDirectory = Array.from({ length: 200 }, (_, i) => ({
      id: `d${i}`,
      handle: `pessoa${i}`,
      name: `Pessoa ${i}`,
      email: `p${i}@x`,
      kind: "HUMAN" as const,
    }));
    const zeca = {
      id: "99",
      handle: "zeca",
      name: "Zeca",
      email: "zeca@x",
      kind: "HUMAN" as const,
    };
    const gabriel = PEOPLE.find((p) => p.id === "1");
    if (!gabriel) throw new Error("PEOPLE fixture must include Gabriel");
    const allPeople = [gabriel, ...bigDirectory, zeca];
    server = [node("2", "fazer.ai", null, { memberIds: ["99"] })];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": (call: FakeCall) => {
        const limit = Number(call.query.get("limit") ?? "200");
        const offset = Number(call.query.get("offset") ?? "0");
        const matching = peopleMatching(call, allPeople);
        return {
          data: matching.slice(offset, offset + limit),
          total: matching.length,
          limit,
          offset,
        };
      },
    });

    const dialog = await openSharing("fazer.ai");
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    await waitFor(() => expect(dialog).toHaveTextContent("Zeca"));
    expect(dialog).not.toHaveTextContent("Inactive user");
  });

  test("a search made while the directory is still paging past the first page does not cancel that pagination", async () => {
    // NOTE: round 4 made `search()` bump the SAME session `load()`'s own pagination loop checks
    // (`if (session !== sessionRef.current) return;`), so typing a query while page 2 of the
    // directory is still in flight discarded that page's answer once it landed, leaving "Zeca"
    // mislabeled "Inactive user" for the rest of the session even though the pagination itself
    // succeeded. `searchSessionRef` is search's own token now; only `sessionRef` (open/close/load)
    // may cancel the pagination (round 6 review).
    const bigDirectory = Array.from({ length: 200 }, (_, i) => ({
      id: `d${i}`,
      handle: `pessoa${i}`,
      name: `Pessoa ${i}`,
      email: `p${i}@x`,
      kind: "HUMAN" as const,
    }));
    const zeca = {
      id: "99",
      handle: "zeca",
      name: "Zeca",
      email: "zeca@x",
      kind: "HUMAN" as const,
    };
    const gabriel = PEOPLE.find((p) => p.id === "1");
    if (!gabriel) throw new Error("PEOPLE fixture must include Gabriel");
    const allPeople = [gabriel, ...bigDirectory, zeca];
    const page2Gate = deferred<void>();
    server = [node("2", "fazer.ai", null, { memberIds: ["99"] })];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": async (call: FakeCall) => {
        const limit = Number(call.query.get("limit") ?? "200");
        const offset = Number(call.query.get("offset") ?? "0");
        if (offset === 200) await page2Gate.promise;
        const matching = peopleMatching(call, allPeople);
        return {
          data: matching.slice(offset, offset + limit),
          total: matching.length,
          limit,
          offset,
        };
      },
    });

    const dialog = await openSharing("fazer.ai");
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.path === "/api/v1/people" &&
            call.query.get("offset") === "200",
        ),
      ).toBe(true),
    );

    const search = within(dialog).getByRole("searchbox", {
      name: "Add someone by name, email or @handle",
    });
    fireEvent.change(search, { target: { value: "bia" } });
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.path === "/api/v1/people" && call.query.get("q") === "bia",
        ),
      ).toBe(true),
    );

    await act(async () => {
      page2Gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => expect(dialog).toHaveTextContent("Zeca"));
    expect(dialog).not.toHaveTextContent("Inactive user");
  });

  test("a failed directory load says so and offers a retry, instead of silently mislabeling every member", async () => {
    // NOTE: `load()` used to check only the project's own read; a failed `/people` call fell
    // through with the project loaded fine, so `failed` never flipped, and the member already on
    // "Pessoal" rendered as "Inactive user" with no error and no way to try again (round 6 review).
    server = [
      node("5", "Pessoal", null, { isPrivate: true, memberIds: ["7"] }),
    ];
    let failDirectory = true;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": (call: FakeCall) =>
        failDirectory
          ? reply(500, { error: "boom" })
          : {
              data: peopleMatching(call),
            },
    });
    renderTree();
    const trigger = await screen.findByRole("button", {
      name: "Actions for Pessoal",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Privacy and members" }),
      );
    });
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not load this project's members.",
    );
    expect(within(dialog).queryByText("Inactive user")).toBeNull();

    failDirectory = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Remove Lucas" })),
    );
  });

  test("a failed later directory page reports as an error, not as the directory being exhausted", async () => {
    // NOTE: a member outside the first page (round 6) is the same shape a genuinely FAILED later
    // page used to take: both broke the pagination loop with no error and no retry, leaving the
    // member mislabeled "Inactive user" as if the directory simply had nobody left to find
    // (round 7 review).
    const bigDirectory = Array.from({ length: 200 }, (_, i) => ({
      id: `d${i}`,
      handle: `pessoa${i}`,
      name: `Pessoa ${i}`,
      email: `p${i}@x`,
      kind: "HUMAN" as const,
    }));
    const zeca = {
      id: "99",
      handle: "zeca",
      name: "Zeca",
      email: "zeca@x",
      kind: "HUMAN" as const,
    };
    const gabriel = PEOPLE.find((p) => p.id === "1");
    if (!gabriel) throw new Error("PEOPLE fixture must include Gabriel");
    const allPeople = [gabriel, ...bigDirectory, zeca];
    server = [node("2", "fazer.ai", null, { memberIds: ["99"] })];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": (call: FakeCall) => {
        const offset = Number(call.query.get("offset") ?? "0");
        if (offset === 200) return reply(500, { error: "boom" });
        const limit = Number(call.query.get("limit") ?? "200");
        const matching = peopleMatching(call, allPeople);
        return {
          data: matching.slice(offset, offset + limit),
          total: matching.length,
          limit,
          offset,
        };
      },
    });

    renderTree();
    const trigger = await screen.findByRole("button", {
      name: "Actions for fazer.ai",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Privacy and members" }),
      );
    });
    const dialog = await screen.findByRole("dialog", {
      name: "Privacy and members",
    });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not load this project's members.",
    );
    expect(within(dialog).queryByText("Inactive user")).toBeNull();
    expect(within(dialog).queryByText("Zeca")).toBeNull();
  });

  test("retrying a failed later directory page preserves an edit made while it was in flight", async () => {
    // NOTE: round 25 review (r39 review-loop). The FIRST project+directory page resolving already
    // unlocks the form (`loading` flips false before the pagination loop below even starts), so a
    // reader can toggle Private while a LATER page (resolving Zeca, outside the first page) is
    // still in flight. If that later page then fails, `load()`'s own Retry used to re-fetch the
    // project fresh and unconditionally overwrite `isPrivate`/`memberIds` with the server's
    // original values, silently discarding the edit the reader made in that window.
    const bigDirectory = Array.from({ length: 200 }, (_, i) => ({
      id: `d${i}`,
      handle: `pessoa${i}`,
      name: `Pessoa ${i}`,
      email: `p${i}@x`,
      kind: "HUMAN" as const,
    }));
    const zeca = {
      id: "99",
      handle: "zeca",
      name: "Zeca",
      email: "zeca@x",
      kind: "HUMAN" as const,
    };
    const gabriel = PEOPLE.find((p) => p.id === "1");
    if (!gabriel) throw new Error("PEOPLE fixture must include Gabriel");
    const allPeople = [gabriel, ...bigDirectory, zeca];
    const page2Gate = deferred<void>();
    let failPage2 = true;
    server = [
      node("2", "fazer.ai", null, { isPrivate: false, memberIds: ["99"] }),
    ];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": async (call: FakeCall) => {
        const offset = Number(call.query.get("offset") ?? "0");
        if (offset === 200) {
          await page2Gate.promise;
          if (failPage2) return reply(500, { error: "boom" });
        }
        const limit = Number(call.query.get("limit") ?? "200");
        const matching = peopleMatching(call, allPeople);
        return {
          data: matching.slice(offset, offset + limit),
          total: matching.length,
          limit,
          offset,
        };
      },
    });

    const dialog = await openSharing("fazer.ai");
    // NOTE: the form is already interactive here -- the first page resolved and unlocked it -- even
    // though the background pagination for Zeca (page 2) is still gated.
    fireEvent.click(
      within(dialog).getByRole("switch", { name: "Private project" }),
    );
    expect(
      within(dialog).getByRole("switch", { name: "Private project" }),
    ).toBeChecked();

    await act(async () => {
      page2Gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Could not load this project's members.",
    );

    failPage2 = false;
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(dialog).toHaveTextContent("Zeca"));
    expect(
      within(dialog).getByRole("switch", { name: "Private project" }),
    ).toBeChecked();
  });

  test("the Cancel button closes the dialog without throwing", async () => {
    // NOTE: `onClick={requestClose}` (bare) hands the click's SyntheticEvent through as
    // `requestClose`'s `action` argument, which is truthy but not callable — `requestClose`
    // would try to call the event itself and throw. Fixed to `onClick={() => requestClose()}`
    // across all five modals that had it (round 12 review); this pins the one behind
    // `ProjectSharingModal`'s own Cancel button.
    const dialog = await openSharing("fazer.ai");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Privacy and members" }),
      ).toBeNull(),
    );
  });

  test("closing the dialog while a search is still debouncing cancels it, instead of firing after the modal is gone", async () => {
    // NOTE: closing used to bump only `sessionRef`, never clear the pending debounce timer or
    // bump `searchSessionRef` — a query typed just before closing still fired its network request
    // (wastefully, against a modal nobody can see) once the debounce elapsed. Reopening the SAME
    // project right after used to let that answer land mid-open too, since only `sessionRef`
    // reset on close, and `searchSessionRef` carried across (round 7 review).
    server = [node("2", "fazer.ai", null, { isPrivate: true })];
    api.restore();
    api = installFakeApi(routes());

    const first = await openSharing("fazer.ai");
    const search = within(first).getByRole("searchbox", {
      name: "Add someone by name, email or @handle",
    });
    fireEvent.change(search, { target: { value: "luc" } });

    fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Past the debounce window (250ms) with nobody having reopened: the "luc" request must never
    // have fired at all.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(
      api.calls.some(
        (call) =>
          call.path === "/api/v1/people" && call.query.get("q") === "luc",
      ),
    ).toBe(false);
  });

  test("membership buttons are disabled while a save is in flight, so an edit made then is not silently dropped", async () => {
    // NOTE: `handleSubmit` captures `memberIds` as it is the moment it runs; a remove or an add
    // clicked while that request is still pending only updates the on-screen list, and a
    // successful save then closes the modal, discarding that edit as if it had gone through
    // (round 9 review).
    const gate = deferred<void>();
    const peopleWithAna = [
      ...PEOPLE,
      {
        id: "9",
        handle: "ana",
        name: "Ana",
        email: "a@x",
        kind: "HUMAN" as const,
      },
    ];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/people": (call: FakeCall) => {
        return { data: peopleMatching(call, peopleWithAna) };
      },
      "PATCH /api/v1/projects/:id": async (call: FakeCall) => {
        await gate.promise;
        const found = server.find((p) => p.id === call.path.split("/")[4]);
        if (!found) return reply(404, { error: "Project not found" });
        const updated = { ...found, ...(call.body as Partial<ProjectNode>) };
        server = server.map((p) => (p.id === found.id ? updated : p));
        return detail(updated);
      },
    });
    const dialog = await openSharing("Pessoal");
    // NOTE: adding Ana first is what makes the form dirty here (toggling `isPrivate` off would
    // unmount the whole members section, since it only renders `isPrivate && (...)`) — the save
    // this test gates captures `memberIds: ["7", "9"]`, exactly the snapshot a removal or a
    // further addition clicked during the gate must not be able to change.
    const search = within(dialog).getByRole("searchbox", {
      name: "Add someone by name, email or @handle",
    });
    fireEvent.change(search, { target: { value: "ana" } });
    const people = within(dialog).getByRole("list", { name: "People to add" });
    fireEvent.click(
      await within(people).findByRole("button", { name: /^Add Ana/ }),
    );
    const remove = within(dialog).getByRole("button", { name: "Remove Lucas" });
    expect(remove).toBeEnabled();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    });
    await waitFor(() => expect(remove).toBeDisabled());
    fireEvent.click(remove);
    fireEvent.change(search, { target: { value: "bia" } });
    await waitFor(() =>
      expect(
        within(people).getByRole("button", { name: /^Add Bia/ }),
      ).toBeDisabled(),
    );
    fireEvent.click(within(people).getByRole("button", { name: /^Add Bia/ }));
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Privacy and members" }),
      ).toBeNull(),
    );
    // NOTE: the clicks on the (disabled) "Remove Lucas" and "Add Bia" buttons never registered,
    // so the save already in flight when they happened still carries exactly what it captured.
    expect(patches()).toHaveLength(1);
    expect(patches()[0]?.body).toEqual({
      isPrivate: true,
      memberIds: ["7", "9"],
    });
  });
});
