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
import { MemoryRouter, Route, Routes } from "react-router";
import type { SavedView } from "@/client/lib/savedViews";
import type { Task } from "@/client/lib/tasks";
import type { FilterNode, SortSpec } from "@/shared/filter-dsl";
import { missingOperands } from "@/shared/saved-view-missing";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#582. A board in manual order sends `sortOrder` itself.
const MANUAL = [{ field: "sortOrder", dir: "asc" }];

await stubModule("react-i18next", reactI18nextMock());

const { SavedViewPage } = await import("@/client/pages/SavedViewPage");
const { SavedViewsNav } = await import(
  "@/client/components/board/SavedViewsNav"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { SavedViewsProvider } = await import(
  "@/client/contexts/SavedViewsContext"
);

const MINE_OPEN = {
  and: [
    { field: "project", op: "eq", value: "8" },
    { field: "done", op: "eq", value: false },
  ],
};

function view(extra: Partial<SavedView>): SavedView {
  return {
    id: "40",
    ownerId: "1",
    shared: false,
    name: "Minhas abertas",
    slug: "minhas-abertas",
    filter: MINE_OPEN,
    sort: null,
    groupBy: null,
    layout: "list",
    externalId: null,
    createdAt: "2026-09-23T12:00:00.000Z",
    updatedAt: "2026-09-23T12:00:00.000Z",
    ...extra,
  } as SavedView;
}

let views: SavedView[];
let tasks: Task[];
let api: ReturnType<typeof installFakeApi>;

function renderAt(path: string) {
  render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <SavedViewsProvider>
            <SavedViewsNav collapsed={false} />
            <Routes>
              <Route path="/views/:slug" element={<SavedViewPage />} />
            </Routes>
          </SavedViewsProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

beforeEach(() => {
  views = [
    view({ layout: "kanban", groupBy: "status" }),
    view({
      id: "41",
      ownerId: null,
      shared: true,
      name: "Da equipe",
      slug: "minhas-abertas",
      filter: { field: "project", op: "eq", value: "9" },
    }),
  ];
  tasks = [makeTask({ id: "1", title: "Kanban" })];
  api = installFakeApi({
    "GET /api/v1/saved-views": () => ({ data: views }),
    "GET /api/v1/statuses": () => ({
      data: [
        {
          id: "2",
          name: "A fazer",
          category: "TODO",
          color: null,
          sortOrder: 1024,
          isDefault: true,
          externalId: null,
        },
      ],
    }),
    "POST /api/v1/tasks/search": (_call: FakeCall) => ({
      data: tasks,
      total: tasks.length,
      limit: 200,
      offset: 0,
    }),
    "POST /api/v1/saved-views": (call: FakeCall) =>
      reply(201, {
        id: "42",
        ownerId: "1",
        shared: false,
        slug: "sem-restricao",
        groupBy: null,
        layout: "list",
        sort: null,
        externalId: null,
        ...(call.body as object),
      }),
  });
});

afterEach(() => {
  cleanup();
  api.restore();
});

// NOTE: #81 moved group, sort and show completed into the Display popover.
async function openDisplay(): Promise<HTMLElement> {
  if (!screen.queryByRole("dialog", { name: "Display" })) {
    fireEvent.click(await screen.findByRole("button", { name: /^Display/ }));
  }
  return screen.findByRole("dialog", { name: "Display" });
}

async function closeDisplay() {
  const panel = screen.queryByRole("dialog", { name: "Display" });
  if (!panel) return;
  fireEvent.keyDown(panel, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull(),
  );
}

async function showCompletedChecked(): Promise<string | null> {
  const panel = await openDisplay();
  const value = within(panel)
    .getByRole("switch", { name: "Show completed" })
    .getAttribute("aria-checked");
  await closeDisplay();
  return value;
}

async function displayChoice(group: string): Promise<string> {
  const panel = await openDisplay();
  const checked = within(within(panel).getByRole("radiogroup", { name: group }))
    .getAllByRole("radio")
    .find((radio) => (radio as HTMLInputElement).checked) as HTMLInputElement;
  await closeDisplay();
  return checked.value;
}

describe("SavedViewPage", () => {
  test("opens the view by its slug, in its layout, over exactly its filter", async () => {
    renderAt("/views/minhas-abertas");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Minhas abertas" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Kanban" })).toBeChecked();
    await waitFor(() =>
      expect(screen.getByRole("list", { name: "A fazer" })).toHaveTextContent(
        "Kanban",
      ),
    );
    const search = api.calls.find(
      (call) => call.path === "/api/v1/tasks/search",
    );
    // NOTE: `MINE_OPEN` here only bakes in "open" (`done eq false`), no "mine" fragment, so the
    // quick filters resolve to show=open/mine=false — `splitSavedFilter` reconstructs the exact
    // same effective filter from that split, round-tripping it rather than sending it unparsed.
    expect(search?.body).toEqual({
      filter: MINE_OPEN,
      sort: MANUAL,
      limit: 200,
      offset: 0,
    });
    expect(await showCompletedChecked()).toBe("false");
    expect(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  // NOTE: fazer-ai/projects#1057. With the toolbar's count gone, the tab carries the board's total.
  test("the tab says the view's name and the board's total, in the Gantt too", async () => {
    views = [view({ layout: "gantt" })];
    renderAt("/views/minhas-abertas");
    await screen.findByRole("heading", { level: 1, name: "Minhas abertas" });
    await waitFor(() =>
      expect(document.title).toMatch(
        /^Minhas abertas \(1\) · fazer\.ai projects$/,
      ),
    );
  });

  test("a view saved in the Gantt layout opens as a Gantt, full width, with the view's tasks (#89)", async () => {
    views = [view({ layout: "gantt" })];
    tasks = [
      makeTask({
        id: "1",
        title: "Com data",
        dueAt: "2026-10-05T12:00:00-03:00",
      }),
      makeTask({ id: "2", title: "Sem data" }),
    ];
    renderAt("/views/minhas-abertas");
    expect(
      await screen.findByRole("region", { name: "Gantt chart" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Gantt" })).toBeChecked();
    expect(
      screen.getByRole("button", { name: /^Com data, due / }),
    ).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "No date" })).toHaveTextContent(
      "Sem data",
    );
  });

  test("a view saved with both quick filters on opens with both pills pressed, and sends the same filter back", async () => {
    // NOTE: verifier round (r39 review-loop) — "Save as view" bakes the quick filters into the
    // stored filter itself (`boardFilter`), so a view saved as "open + mine" must reopen with
    // "Show completed" OFF and "Only mine" ON, not neutral: the pills have to say what the list is
    // already filtered to, not just filter correctly under the hood.
    const openAndMine: FilterNode = {
      and: [
        { field: "project", op: "eq", value: "8" },
        { field: "done", op: "eq", value: false },
        {
          or: [
            { field: "assignee", op: "eq", value: "me" },
            {
              and: [
                { field: "creator", op: "eq", value: "me" },
                { field: "assignee", op: "empty" },
              ],
            },
          ],
        },
      ],
    };
    views = [view({ filter: openAndMine })];
    renderAt("/views/minhas-abertas");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Minhas abertas" }),
    ).toBeInTheDocument();
    expect(await showCompletedChecked()).toBe("false");
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Mine and unassigned ones I created",
        }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
    await waitFor(() =>
      expect(
        api.calls.find((call) => call.path === "/api/v1/tasks/search")?.body,
      ).toEqual({ filter: openAndMine, sort: MANUAL, limit: 200, offset: 0 }),
    );
  });

  test("a view saved from My tasks opens with Only mine on, and turning it off lifts mine and keeps the archived-project rule", async () => {
    // NOTE: fazer-ai/projects#225, Codex r2 on #249. My tasks saves `{ and: [mine, active, open] }`,
    // flat, so mine is found at the top level: the pill says what the list is filtered to, and
    // toggling it off searches everyone's open tasks, still outside archived projects.
    const mine: FilterNode = {
      or: [
        { field: "assignee", op: "eq", value: "me" },
        {
          and: [
            { field: "creator", op: "eq", value: "me" },
            { field: "assignee", op: "empty" },
          ],
        },
      ],
    };
    const active: FilterNode = {
      field: "projectArchived",
      op: "eq",
      value: false,
    };
    const open: FilterNode = { field: "done", op: "eq", value: false };
    const savedFromMine: FilterNode = { and: [mine, active, open] };
    views = [view({ filter: savedFromMine })];
    renderAt("/views/minhas-abertas");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Minhas abertas" }),
    ).toBeInTheDocument();
    const searched = () =>
      (
        api.calls.filter((call) => call.path === "/api/v1/tasks/search").at(-1)
          ?.body as { filter?: FilterNode } | undefined
      )?.filter;
    await waitFor(() =>
      expect(
        screen.getByRole("button", {
          name: "Mine and unassigned ones I created",
        }),
      ).toHaveAttribute("aria-pressed", "true"),
    );
    await waitFor(() =>
      expect(searched()).toEqual({ and: [active, open, mine] }),
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    );
    await waitFor(() => expect(searched()).toEqual({ and: [active, open] }));
    expect(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    ).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    );
    await waitFor(() =>
      expect(searched()).toEqual({ and: [active, open, mine] }),
    );
  });

  test("a view saved as only open+mine (no project or other base) still lets the pills change what is searched", async () => {
    // NOTE: r29 review-loop — when the saved filter is nothing but the open/mine fragments,
    // `splitSavedFilter` returns a null base, and `SavedViewPage` used to fall back to the
    // original (full) filter whenever the base was null, silently reinstating the restriction
    // the pills claim to control. Toggling either pill must actually change the filter sent to
    // search, not just its own `aria-pressed` state.
    const mineOpenOnly: FilterNode = {
      and: [
        { field: "done", op: "eq", value: false },
        {
          or: [
            { field: "assignee", op: "eq", value: "me" },
            {
              and: [
                { field: "creator", op: "eq", value: "me" },
                { field: "assignee", op: "empty" },
              ],
            },
          ],
        },
      ],
    };
    views = [view({ filter: mineOpenOnly })];
    renderAt("/views/minhas-abertas");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Minhas abertas" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        api.calls.find((call) => call.path === "/api/v1/tasks/search")?.body,
      ).toEqual({ filter: mineOpenOnly, sort: MANUAL, limit: 200, offset: 0 }),
    );

    fireEvent.click(
      within(await openDisplay()).getByRole("switch", {
        name: "Show completed",
      }),
    );
    await closeDisplay();
    await waitFor(() =>
      expect(api.calls.at(-1)?.body).toEqual({
        filter: {
          or: [
            { field: "assignee", op: "eq", value: "me" },
            {
              and: [
                { field: "creator", op: "eq", value: "me" },
                { field: "assignee", op: "empty" },
              ],
            },
          ],
        },
        limit: 200,
        offset: 0,
        sort: MANUAL,
      }),
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    );
    await waitFor(() =>
      expect(api.calls.at(-1)?.body).toEqual({
        sort: MANUAL,
        limit: 200,
        offset: 0,
      }),
    );

    // NOTE: r30 review-loop — with both quick filters off and no other base, `boardFilter()`
    // returns `undefined`, and a bare `filter: undefined`/`null` fails the saved-views endpoint's
    // validator (`invalidNode`). "Save as view" must serialize the DSL's own valid
    // no-restriction node, `{ and: [] }`, instead.
    fireEvent.click(
      within(await openDisplay()).getByRole("button", { name: "Save as view" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Sem restrição" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    await waitFor(() => {
      const post = api.calls.find(
        (call) => call.path === "/api/v1/saved-views" && call.method === "POST",
      );
      expect(post?.body).toMatchObject({ filter: { and: [] } });
    });
  });

  test("of two views at one slug, the reader's own wins over the shared one", async () => {
    views = [...views].reverse();
    renderAt("/views/minhas-abertas");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Minhas abertas" }),
    ).toBeInTheDocument();
  });

  test("a view opens in the grouping it was saved with, and with a sort no preset matches as it was saved", async () => {
    const sort: SortSpec[] = [{ field: "title", dir: "desc" }];
    views = [view({ groupBy: "priority", sort })];
    tasks = [makeTask({ id: "1", title: "Kanban", priority: 3 })];
    renderAt("/views/minhas-abertas");
    await screen.findByRole("heading", { level: 1, name: "Minhas abertas" });
    // NOTE: the saved grouping and sort ARE this screen's defaults, so Display has no dot (#81).
    expect(
      await screen.findByRole("button", { name: "Display" }),
    ).not.toHaveAttribute("data-modified");
    expect(await displayChoice("Group by")).toBe("priority");
    expect(await displayChoice("Sort")).toBe("title");
    await waitFor(() =>
      expect(
        api.calls.find((call) => call.path === "/api/v1/tasks/search")?.body,
      ).toEqual({ filter: MINE_OPEN, sort, limit: 200, offset: 0 }),
    );
  });

  test("a view saved with a descending due date opens with that key and direction, sends it back, and shows no dot", async () => {
    const sort: SortSpec[] = [{ field: "dueAt", dir: "desc" }];
    views = [view({ sort })];
    renderAt("/views/minhas-abertas");
    await screen.findByRole("heading", { level: 1, name: "Minhas abertas" });
    await waitFor(() =>
      expect(
        api.calls.find((call) => call.path === "/api/v1/tasks/search")?.body,
      ).toEqual({ filter: MINE_OPEN, sort, limit: 200, offset: 0 }),
    );
    expect(screen.getByRole("button", { name: "Display" })).not.toHaveAttribute(
      "data-modified",
    );
    expect(await displayChoice("Sort")).toBe("due");
    expect(await displayChoice("Direction")).toBe("desc");
  });

  test("a slug nobody saved is not found", async () => {
    renderAt("/views/nada");
    expect(await screen.findByText("View not found")).toBeInTheDocument();
    expect(api.calls.some((call) => call.path === "/api/v1/tasks/search")).toBe(
      false,
    );
  });

  test("a failed load of the sidebar's own views says so and offers a retry, instead of reading as having none", async () => {
    api.restore();
    let fail = true;
    api = installFakeApi({
      "GET /api/v1/saved-views": () =>
        fail ? reply(500, { error: "boom" }) : { data: views },
      "GET /api/v1/statuses": () => ({ data: [] }),
      "POST /api/v1/tasks/search": () => ({
        data: tasks,
        total: tasks.length,
        limit: 200,
        offset: 0,
        sort: MANUAL,
      }),
    });
    renderAt("/views/minhas-abertas");
    const notice = await screen.findByText("Could not load your views.");
    expect(screen.queryByRole("navigation", { name: "Views" })).toBeNull();
    const nav = notice.closest("div") as HTMLElement;
    fail = false;
    fireEvent.click(within(nav).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(
        screen.getByRole("navigation", { name: "Views" }),
      ).toBeInTheDocument(),
    );
  });

  test("the sidebar lists the views, the shared ones marked", async () => {
    renderAt("/views/minhas-abertas");
    const nav = await screen.findByRole("navigation", { name: "Views" });
    await waitFor(() => expect(nav.querySelectorAll("a")).toHaveLength(2));
    // NOTE: both entries share the slug "minhas-abertas" (a personal view and an unrelated shared
    // one can, since slugs are unique per owner and shared views are their own namespace) — the
    // `?id=` disambiguates which one each link actually opens (round 9 review).
    expect(
      screen.getByRole("link", { name: "Minhas abertas" }),
    ).toHaveAttribute("href", "/views/minhas-abertas?id=40");
    expect(
      screen.getByRole("link", { name: "Da equipe Shared" }),
    ).toHaveAttribute("href", "/views/minhas-abertas?id=41");
  });

  test("the shared entry with a colliding slug opens the shared view, not the personal one", async () => {
    renderAt("/views/minhas-abertas");
    const nav = await screen.findByRole("navigation", { name: "Views" });
    await waitFor(() => expect(nav.querySelectorAll("a")).toHaveLength(2));
    await act(async () => {
      fireEvent.click(screen.getByRole("link", { name: "Da equipe Shared" }));
    });
    await waitFor(() =>
      expect(
        api.calls.filter((call) => call.path === "/api/v1/tasks/search").at(-1)
          ?.body,
      ).toEqual({
        filter: { field: "project", op: "eq", value: "9" },
        limit: 200,
        offset: 0,
        sort: MANUAL,
      }),
    );
  });

  // NOTE: fazer-ai/projects#1049.
  const INCOMPLETE = {
    and: [
      {
        not: {
          field: "label",
          op: "eq",
          value: { missing: 1, name: "Urgente", workflow: null },
        },
      },
      {
        field: "status",
        op: "in",
        value: [{ missing: 2, name: "Em prova", workflow: "Time" }],
      },
    ],
  } as unknown as FilterNode;

  test("an incomplete view says which conditions have no match, reads no tasks, and shows them once each has a choice of here", async () => {
    views = [
      view({
        name: "Importada",
        slug: "importada",
        filter: INCOMPLETE,
        missing: missingOperands(INCOMPLETE),
      }),
    ];
    api.restore();
    api = installFakeApi({
      "GET /api/v1/saved-views": () => ({ data: views }),
      "GET /api/v1/labels": () => ({
        data: [{ id: "7", title: "Prioritária", color: "#ff0000" }],
      }),
      "GET /api/v1/workflows": () => ({
        data: [{ id: "1", name: "Padrão", isDefault: true, statuses: [] }],
      }),
      "GET /api/v1/statuses": () => ({
        data: [
          {
            id: "2",
            workflowId: "1",
            name: "A fazer",
            category: "TODO",
            color: null,
            sortOrder: 1024,
            isDefault: true,
            externalId: null,
          },
        ],
      }),
      "POST /api/v1/tasks/search": () => ({
        data: tasks,
        total: tasks.length,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/saved-views/:id": (call: FakeCall) => ({
        ...views[0],
        ...(call.body as object),
        missing: [],
      }),
    });
    const searches = () =>
      api.calls.filter((call) => call.path === "/api/v1/tasks/search");
    const patches = () => api.calls.filter((call) => call.method === "PATCH");
    renderAt("/views/importada");
    const label = await screen.findByRole("combobox", {
      name: /^Without the label “Urgente”/,
    });
    const status = screen.getByRole("combobox", {
      name: /^In the status “Em prova” of the workflow “Time”/,
    });
    expect(
      screen.getByRole("link", { name: "Importada Incomplete" }),
    ).toBeInTheDocument();
    fireEvent.change(label, { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete view" }));
    expect(await screen.findByText("Choose a status.")).toBeInTheDocument();
    expect(patches()).toHaveLength(0);
    expect(searches()).toHaveLength(0);

    fireEvent.change(status, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Complete view" }));
    expect(await screen.findByText("Kanban")).toBeInTheDocument();
    expect(patches().map((call) => call.body)).toEqual([
      {
        filter: {
          and: [
            { not: { field: "label", op: "eq", value: "7" } },
            { field: "status", op: "in", value: ["2"] },
          ],
        },
      },
    ]);
    expect(screen.getByRole("link", { name: "Importada" })).toBeInTheDocument();
  });

  test("a shared incomplete view tells who is not an admin what is missing, with nothing to choose", async () => {
    views = [
      view({
        ownerId: null,
        shared: true,
        name: "Do time",
        slug: "do-time",
        filter: INCOMPLETE,
        missing: missingOperands(INCOMPLETE),
      }),
    ];
    renderAt("/views/do-time");
    expect(
      await screen.findByText("Without the label “Urgente”"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Complete view" })).toBeNull();
  });

  test("an explicit id that matches no view is not found, instead of falling back to whichever view sits at that slug", async () => {
    // NOTE: a bookmarked link to the shared "Da equipe" (id 41) whose view was since deleted or
    // renamed away from this slug — the id no longer resolves, and the fallback must not silently
    // reopen "Minhas abertas" (id 40) just because it still sits at this slug (round 10 review).
    renderAt("/views/minhas-abertas?id=99");
    expect(await screen.findByText("View not found")).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 1, name: "Minhas abertas" }),
    ).toBeNull();
  });
});
