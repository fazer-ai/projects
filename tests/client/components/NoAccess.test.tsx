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
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "USER", email: "a@example.com" } }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { ProjectActionsProvider } = await import(
  "@/client/components/projects/ProjectActions"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { NoAccessNotice } = await import(
  "@/client/components/tasks/NoAccessNotice"
);
const { TaskComments } = await import("@/client/components/tasks/TaskComments");
const { MeContext } = await import("@/client/contexts/MeContext");
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { withoutAccessAt } = await import("@/client/lib/noAccess");
const { clearPostedComments } = await import("@/client/lib/postedComments");
const { createTask, editComment, patchTask } = await import(
  "@/client/lib/tasks"
);

// NOTE: fazer-ai/projects#1126. The person who assigns or mentions someone without access is told so
// where they wrote it, and the lists that offer people mark them.

const TZ = "America/Sao_Paulo";
const ANA = { id: "2", handle: "ana", name: "Ana Souza" };
const BRUNO = { id: "3", handle: "bruno", name: "Bruno Lima" };

const named = (person: typeof ANA, ...as: string[]) => ({
  ...person,
  kind: "HUMAN",
  as,
});

const node = (over: object = {}) => ({
  id: "10",
  parentId: null,
  title: "Financeiro",
  kind: "STANDARD",
  isPrivate: true,
  color: null,
  icon: null,
  sortOrder: 1,
  archivedAt: null,
  mergedIntoId: null,
  canManage: true,
  ...over,
});

const comment = (body: string, over: object = {}) => ({
  id: "77",
  entityType: "TASK",
  entityId: "1",
  authorId: "1",
  author: { id: "1", handle: "carla", name: "Carla", kind: "HUMAN" },
  body,
  mentionUserIds: [BRUNO.id],
  mentionedHandles: [BRUNO.handle],
  reactions: [],
  replies: [],
  repliesCount: 0,
  parentId: null,
  editedAt: null,
  editedBy: null,
  createdAt: "2026-10-10T12:00:00.000Z",
  updatedAt: "2026-10-10T12:00:00.000Z",
  ...over,
});

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  clearPostedComments();
  restore?.();
  restore = null;
});

function fake(
  routes: Parameters<typeof installFakeApi>[0] = {},
  tree: object[] = [node()],
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/projects/tree": () => ({ data: tree }),
    "GET /api/v1/projects": () => ({ data: tree }),
    ...routes,
  });
  restore = api.restore;
  return api;
}

function mount(children: ReactNode) {
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: "1", handle: "carla", timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <ProjectTreeProvider>
                <ProjectActionsProvider>{children}</ProjectActionsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

const assignees = (
  stillNamed: string[] = [ANA.id, BRUNO.id],
  projectId = "10",
) => (
  <NoAccessNotice
    spot="assignees:1"
    projectId={projectId}
    stillNamed={stillNamed}
  />
);

// NOTE: an assignment of these people, answered as people without access.
async function assign(...people: (typeof ANA)[]) {
  await act(async () => {
    await patchTask("1", { addAssigneeIds: people.map((p) => p.id) });
  });
}

const patchNames = (...people: ReturnType<typeof named>[]) => ({
  "PATCH /api/v1/tasks/:id": () => ({
    ...makeTask(),
    withoutAccess: people,
  }),
});

const manage = () =>
  screen.queryByRole("button", {
    name: /Privacy and members|Privacidade e membros/,
  });

describe("the notice of people without access", () => {
  test("a posted comment shows who it mentions without access, under it, until dismissed", async () => {
    let posted: object[] = [];
    fake({
      "GET /api/v1/tasks/:id/comments": () => ({
        data: posted,
        total: posted.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment((call.body as { body: string }).body);
        posted = [made];
        return reply(201, {
          ...made,
          withoutAccess: [named(BRUNO, "mentioned")],
        });
      },
    });
    mount(<TaskComments taskId="1" projectId="10" />);
    const editor = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(editor, { target: { value: "Veja, @bruno" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    const text = await screen.findByText(
      /^Bruno Lima (has no access to this task|não tem acesso a esta tarefa)/,
    );
    expect(text.closest("li")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Dismiss|Dispensar/ }));
    expect(screen.queryByText(/^Bruno Lima/)).toBeNull();
  });

  test("names everyone in one sentence, and drops who is no longer assigned", async () => {
    fake(patchNames(named(ANA, "assigned"), named(BRUNO, "assigned")));
    mount(assignees());
    await assign(ANA, BRUNO);
    expect(
      screen.getByText(
        /^Ana Souza (and|e) Bruno Lima (have no access|não têm acesso)/,
      ),
    ).toBeInTheDocument();
    cleanup();
    mount(assignees([ANA.id]));
    expect(screen.getByText(/^Ana Souza (has|não tem)/)).toBeInTheDocument();
    cleanup();
    mount(assignees([]));
    expect(screen.queryByText(/Ana Souza/)).toBeNull();
  });

  test("only who can change the members gets the way to them, never on a personal project", async () => {
    const routes = patchNames(named(BRUNO, "assigned"));
    fake(routes);
    mount(assignees());
    await assign(BRUNO);
    await waitFor(() => expect(manage()).toBeInTheDocument());
    for (const over of [{ canManage: false }, { kind: "PERSONAL" }]) {
      cleanup();
      restore?.();
      const api = fake(routes, [node(over)]);
      mount(assignees());
      await waitFor(() =>
        expect(api.calls.some((c) => c.path.includes("/projects"))).toBe(true),
      );
      await act(async () => {});
      expect(screen.getByText(/^Bruno Lima/)).toBeInTheDocument();
      expect(manage()).toBeNull();
    }
  });

  test("a task moved to a project they see takes them out of the notice", async () => {
    fake({
      ...patchNames(named(ANA, "assigned"), named(BRUNO, "assigned")),
      "GET /api/v1/projects/:id/people": (call) => ({
        data: [ANA, BRUNO]
          .filter((p) => p.handle === call.query.get("q"))
          .map((p) => ({ ...p, kind: "HUMAN", hasAccess: p === BRUNO })),
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    const shown = (projectId: string) => (
      <NoAccessNotice
        spot="assignees:1"
        projectId={projectId}
        stillNamed={[ANA.id, BRUNO.id]}
      />
    );
    const { rerender } = render(shown("10"));
    await assign(ANA, BRUNO);
    expect(screen.getByText(/Bruno Lima/)).toBeInTheDocument();
    rerender(shown("11"));
    await waitFor(() => expect(screen.queryByText(/Bruno Lima/)).toBeNull());
    expect(screen.getByText(/^Ana Souza/)).toBeInTheDocument();
  });

  test("access given while the notice was off screen takes them out once it is back", async () => {
    fake({
      ...patchNames(named(ANA, "assigned"), named(BRUNO, "assigned")),
      "GET /api/v1/projects/:id/people": (call) => ({
        data: [ANA, BRUNO]
          .filter((p) => p.handle === call.query.get("q"))
          .map((p) => ({ ...p, kind: "HUMAN", hasAccess: p === BRUNO })),
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    await assign(ANA, BRUNO);
    render(assignees());
    await waitFor(() => expect(screen.queryByText(/Bruno Lima/)).toBeNull());
    expect(screen.getByText(/^Ana Souza/)).toBeInTheDocument();
  });

  test("access someone else gives takes them out when the project tree is read again", async () => {
    let given = false;
    fake({
      ...patchNames(named(BRUNO, "assigned")),
      "GET /api/v1/projects/:id/people": () => ({
        data: [{ ...BRUNO, kind: "HUMAN", hasAccess: given }],
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    const { publishProjectAccess } = await import("@/client/lib/projectAccess");
    const read = () =>
      publishProjectAccess({ nodes: [node() as never], share: () => {} });
    read();
    render(assignees());
    await assign(BRUNO);
    act(() => void read());
    await act(async () => {});
    expect(screen.getByText(/^Bruno Lima/)).toBeInTheDocument();
    given = true;
    let withdraw = () => {};
    act(() => {
      withdraw = read();
    });
    await waitFor(() => expect(screen.queryByText(/Bruno Lima/)).toBeNull());
    act(() => withdraw());
  });

  test("each write is told in its own place, and nothing outlives the person signed in", async () => {
    fake({
      "POST /api/v1/tasks": () =>
        reply(201, {
          ...makeTask({ id: "20" }),
          withoutAccess: [
            named(ANA, "assigned"),
            named(BRUNO, "assigned", "mentioned"),
          ],
        }),
      "PATCH /api/v1/comments/:id": () => ({
        ...comment("@bruno"),
        withoutAccess: [named(BRUNO, "mentioned")],
      }),
    });
    await createTask({ title: "Nova" } as never);
    await editComment("77", "@bruno");
    const ids = (spot: Parameters<typeof withoutAccessAt>[0]) =>
      withoutAccessAt(spot).map((person) => person.id);
    expect(ids("assignees:20")).toEqual(["2", "3"]);
    expect(ids("description:20")).toEqual(["3"]);
    expect(ids("comment:77")).toEqual(["3"]);
    clearPostedComments();
    expect(ids("assignees:20")).toEqual([]);
    expect(ids("comment:77")).toEqual([]);
  });

  test("an answer that comes after another person signed in is told to nobody, and takes nothing of theirs", async () => {
    let answer: (value: object) => void = () => {};
    fake({
      "PATCH /api/v1/tasks/:id": () =>
        new Promise<object>((resolve) => {
          answer = resolve;
        }),
    });
    const sent = patchTask("1", { addAssigneeIds: ["3"] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const late = answer;
    clearPostedComments();
    const next = patchTask("1", { addAssigneeIds: ["2"] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer({ ...makeTask(), withoutAccess: [named(ANA, "assigned")] });
    await next;
    late({ ...makeTask(), withoutAccess: [named(BRUNO, "assigned")] });
    await sent;
    expect(withoutAccessAt("assignees:1").map((p) => p.id)).toEqual([ANA.id]);
  });
});

describe("the mark in the mention list", () => {
  const typeMention = async () => {
    const editor = (await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    })) as HTMLTextAreaElement;
    act(() => editor.focus());
    fireEvent.change(editor, { target: { value: "@" } });
    editor.setSelectionRange(1, 1);
    fireEvent.keyUp(editor, { key: "ArrowLeft" });
    return editor;
  };
  const people = (call: FakeCall, marked: boolean) => ({
    data:
      call.query.get("kind") === "AGENT"
        ? []
        : [
            { ...ANA, kind: "HUMAN", ...(marked && { hasAccess: true }) },
            { ...BRUNO, kind: "HUMAN", ...(marked && { hasAccess: false }) },
          ],
    total: 2,
    limit: 8,
    offset: 0,
  });
  const comments = {
    "GET /api/v1/tasks/:id/comments": () => ({
      data: [],
      total: 0,
      limit: 200,
      offset: 0,
    }),
  };

  test("whoever has no access is marked and can still be picked", async () => {
    fake({
      ...comments,
      "GET /api/v1/projects/:id/people": (call) => people(call, true),
    });
    mount(<TaskComments taskId="1" projectId="10" />);
    const editor = await typeMention();
    const bruno = await screen.findByRole("option", { name: /Bruno Lima/ });
    expect(within(bruno).getByText(/No access|Sem acesso/)).toBeInTheDocument();
    expect(
      within(screen.getByRole("option", { name: /Ana Souza/ })).queryByText(
        /No access|Sem acesso/,
      ),
    ).toBeNull();
    fireEvent.mouseDown(bruno);
    await waitFor(() => expect(editor.value).toContain("@bruno"));
  });

  test("opening the list in a project keeps the plain list too, for another project offline", async () => {
    const api = fake({
      ...comments,
      "GET /api/v1/projects/:id/people": (call) => people(call, true),
      "GET /api/v1/people": (call) => people(call, false),
    });
    mount(<TaskComments taskId="1" projectId="10" />);
    await typeMention();
    await screen.findByRole("option", { name: /Bruno Lima/ });
    await waitFor(() =>
      expect(
        api.calls
          .filter((call) => call.path === "/api/v1/people")
          .map((call) => call.query.get("kind"))
          .sort(),
      ).toEqual(["AGENT", "HUMAN"]),
    );
  });

  test("with no answer from the project, the plain list still offers people, unmarked", async () => {
    fake({
      ...comments,
      "GET /api/v1/projects/:id/people": () =>
        reply(503, { error: "unavailable" }),
      "GET /api/v1/people": (call) => people(call, false),
    });
    mount(<TaskComments taskId="1" projectId="10" />);
    await typeMention();
    await screen.findByRole("option", { name: /Bruno Lima/ });
    expect(screen.queryByText(/No access|Sem acesso/)).toBeNull();
  });
});
