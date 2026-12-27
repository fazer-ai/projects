import { describe, expect, test } from "bun:test";
import { planReorder } from "@/api/features/tasks/tasks/tasks.rules";
import {
  applyDropToTask,
  applyReorder,
  type BoardGroup,
  boardFilter,
  boardSort,
  createFields,
  fillsPage,
  groupKey,
  groupTasks,
  PROJECT_BOARD_DEFAULTS,
  parseBoardQuery,
  planDrop,
  reorderBlock,
  savedLayout,
  searchBoardTasks,
  sortOfSpec,
  splitSavedFilter,
  stoppedByUnsaved,
  taskInGroup,
  writeBoardQuery,
} from "@/client/lib/taskBoard";
import type { Status, Task } from "@/client/lib/tasks";
import { FILTER_TEXT_MAX_LENGTH, type FilterNode } from "@/shared/filter-dsl";
import { mineFilter, openFilter } from "@/shared/view-filters";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";

const STATUSES: Status[] = [
  {
    id: "1",
    workflowId: "1",
    name: "Backlog",
    category: "BACKLOG",
    color: null,
    sortOrder: 1024,
    isDefault: false,
    externalId: null,
  },
  {
    id: "2",
    workflowId: "1",
    name: "A fazer",
    category: "TODO",
    color: "#3b82f6",
    sortOrder: 2048,
    isDefault: true,
    externalId: null,
  },
  {
    id: "4",
    workflowId: "1",
    name: "Em progresso",
    category: "IN_PROGRESS",
    color: null,
    sortOrder: 4096,
    isDefault: false,
    externalId: null,
  },
];

const LUCAS = {
  id: "7",
  handle: "lucas",
  name: "Lucas",
  kind: "HUMAN" as const,
  avatarUrl: null,
};
const BIA = {
  id: "8",
  handle: "bia",
  name: null,
  kind: "HUMAN" as const,
  avatarUrl: null,
};
const BUG = { id: "30", title: "bug", color: "#ef4444" };
const UX = { id: "31", title: "ux", color: null };

function task(id: string, extra: Partial<Task> = {}): Task {
  const status = STATUSES[1] as Status;
  return {
    id,
    projectId: "8",
    project: { id: "8", title: "Projetos", kind: "STANDARD" },
    statusId: status.id,
    status: {
      id: status.id,
      workflowId: status.workflowId,
      name: status.name,
      category: status.category,
      color: status.color,
    },
    title: `T${id}`,
    priority: 0,
    assignees: [],
    labels: [],
    sortOrder: Number(id) * 1024,
    ...extra,
  } as Task;
}

describe("the URL", () => {
  test("reads what it says and falls back to the defaults for what it does not", () => {
    const query = parseBoardQuery(
      new URLSearchParams("layout=kanban&show=all&mine=1&q=%20ata%20&sort=due"),
      PROJECT_BOARD_DEFAULTS,
    );
    // NOTE: `group` is the reader's raw choice (or the page's default), never adjusted for
    // `layout` here — a kanban board with no explicit `group` reads `null`, same as a list would;
    // it is `TaskBoard.tsx`'s own `effectiveGroup` that folds kanban's "always has columns"
    // fallback in at render time (round 12 review).
    expect(query).toEqual({
      layout: "kanban",
      show: "all",
      mine: true,
      text: "ata",
      sort: "due",
      dir: "asc",
      group: null,
      scale: "day",
    });
    expect(
      parseBoardQuery(
        new URLSearchParams(
          "layout=timeline&show=x&sort=nope&group=weird&scale=year",
        ),
        PROJECT_BOARD_DEFAULTS,
      ),
    ).toEqual({
      layout: "list",
      show: "open",
      mine: false,
      text: "",
      sort: "manual",
      dir: "asc",
      group: null,
      scale: "day",
    });
  });

  test("a saved view opens in the layout it was saved with, an unknown one as the list; the Kanban and the Gantt fill the page", () => {
    expect(savedLayout("gantt")).toBe("gantt");
    expect(savedLayout("kanban")).toBe("kanban");
    expect(savedLayout("timeline")).toBe("list");
    expect(savedLayout(null)).toBe("list");
    expect(fillsPage("gantt")).toBe(true);
    expect(fillsPage("kanban")).toBe(true);
    expect(fillsPage("list")).toBe(false);
  });

  test("the Gantt is a layout of its own, and its scale lives in the URL away from the day", () => {
    const query = parseBoardQuery(
      new URLSearchParams("layout=gantt&scale=week"),
      PROJECT_BOARD_DEFAULTS,
    );
    expect(query).toMatchObject({ layout: "gantt", scale: "week" });
    expect(
      writeBoardQuery(
        new URLSearchParams(),
        query,
        PROJECT_BOARD_DEFAULTS,
      ).toString(),
    ).toBe("layout=gantt&scale=week");
    expect(
      writeBoardQuery(
        new URLSearchParams("scale=month"),
        { ...query, scale: "day" },
        PROJECT_BOARD_DEFAULTS,
      ).toString(),
    ).toBe("layout=gantt");
  });

  test("`q` is clamped to the filter DSL's own text limit, right at it and past it", () => {
    // NOTE: round 26 review (r39 review-loop) — `boardFilter` sends `text` straight as the DSL's
    // `text` op, which refuses anything past `FILTER_TEXT_MAX_LENGTH` (a task title itself allows
    // up to 500 characters, well past it); a `?q=` this long, typed once and bookmarked or shared
    // before this clamp existed, must still open the page instead of turning the board into a
    // load-error screen.
    const atLimit = "a".repeat(FILTER_TEXT_MAX_LENGTH);
    const pastLimit = "a".repeat(FILTER_TEXT_MAX_LENGTH + 50);
    expect(
      parseBoardQuery(
        new URLSearchParams({ q: atLimit }),
        PROJECT_BOARD_DEFAULTS,
      ).text,
    ).toBe(atLimit);
    expect(
      parseBoardQuery(
        new URLSearchParams({ q: pastLimit }),
        PROJECT_BOARD_DEFAULTS,
      ).text,
    ).toBe(atLimit);
  });

  test("`group` reads the reader's raw choice, unadjusted by layout; folding kanban's own fallback in is the renderer's job", () => {
    // NOTE: an explicit `group=none` always means "no grouping", in kanban same as in list —
    // rendering a board's own "always has columns" fallback happens in `TaskBoard.tsx`'s
    // `effectiveGroup`, not here, or it becomes indistinguishable from an explicit choice (round
    // 12 review).
    expect(
      parseBoardQuery(
        new URLSearchParams("layout=kanban&group=none"),
        PROJECT_BOARD_DEFAULTS,
      ).group,
    ).toBeNull();
    expect(
      parseBoardQuery(
        new URLSearchParams("layout=list&group=assignee"),
        PROJECT_BOARD_DEFAULTS,
      ).group,
    ).toBe("assignee");
    // NOTE: `none` is how a URL undoes the grouping a page opens with (a saved view's own).
    expect(
      parseBoardQuery(new URLSearchParams("group=none"), {
        ...PROJECT_BOARD_DEFAULTS,
        group: "priority",
      }).group,
    ).toBeNull();
  });

  test("`mine` falls back to the page's own default, like show/sort/group, and an explicit `mine=0` still overrides a true default", () => {
    // NOTE: verifier round (r39 review-loop) — a saved view whose stored filter already implies
    // "mine" (`splitSavedFilter`) needs the "Só as minhas" pill to open pressed, which means an
    // absent `?mine=` reading the PAGE's default instead of always `false`.
    const mineDefault = { ...PROJECT_BOARD_DEFAULTS, mine: true };
    expect(parseBoardQuery(new URLSearchParams(), mineDefault).mine).toBe(true);
    expect(
      parseBoardQuery(new URLSearchParams("mine=0"), mineDefault).mine,
    ).toBe(false);
    expect(
      parseBoardQuery(new URLSearchParams("mine=1"), PROJECT_BOARD_DEFAULTS)
        .mine,
    ).toBe(true);
  });

  test("an explicit grouping chosen in list survives a round trip through kanban and back", () => {
    // NOTE: `writeBoardQuery` used to compare against a layout-adjusted default (kanban's own
    // implicit "status"), so an explicit `group=status` picked in list matched kanban's fallback
    // and was silently dropped from the URL switching there; switching back to list then read as
    // ungrouped, since nothing on the URL said otherwise (round 12 review).
    const mergeQuery = (
      params: URLSearchParams,
      patch: Partial<Parameters<typeof writeBoardQuery>[1]>,
    ) =>
      writeBoardQuery(
        params,
        { ...parseBoardQuery(params, PROJECT_BOARD_DEFAULTS), ...patch },
        PROJECT_BOARD_DEFAULTS,
      );
    // Mirrors the layout `<Tabs>`'s own `onChange` in `TaskBoard.tsx`: it re-parses the URL with
    // the NEW layout already set (not the old one, as `mergeQuery` above would), which is exactly
    // what let kanban's own fold paper over the loss while still in kanban — only surfacing once
    // the reader switched back to list.
    const switchLayout = (
      params: URLSearchParams,
      layout: "list" | "kanban",
    ) => {
      const next = new URLSearchParams(params);
      next.set("layout", layout);
      const parsed = parseBoardQuery(next, PROJECT_BOARD_DEFAULTS);
      return mergeQuery(params, { layout: parsed.layout, group: parsed.group });
    };

    let params = mergeQuery(new URLSearchParams(), { group: "status" });
    expect(params.get("group")).toBe("status");

    params = switchLayout(params, "kanban");
    params = switchLayout(params, "list");
    expect(parseBoardQuery(params, PROJECT_BOARD_DEFAULTS).group).toBe(
      "status",
    );
  });

  test("writes only what differs from the defaults, keeps the layout and anything else in the URL", () => {
    const written = writeBoardQuery(
      new URLSearchParams("other=1&show=all"),
      {
        layout: "kanban",
        show: "open",
        mine: false,
        text: "",
        sort: "manual",
        dir: "asc",
        group: "status",
        scale: "day",
      },
      PROJECT_BOARD_DEFAULTS,
    );
    // NOTE: `group` is written here even though it matches kanban's own implicit fallback: the
    // comparison is against the page's plain default (`null`), not a layout-adjusted one, or this
    // explicit choice would be indistinguishable from having never been made (round 12 review).
    expect(written.toString()).toBe("other=1&layout=kanban&group=status");
    const listed = writeBoardQuery(
      new URLSearchParams(),
      {
        layout: "list",
        show: "all",
        mine: true,
        text: "ata",
        sort: "priority",
        dir: "desc",
        group: "label",
        scale: "day",
      },
      PROJECT_BOARD_DEFAULTS,
    );
    expect(Object.fromEntries(listed)).toEqual({
      layout: "list",
      show: "all",
      mine: "1",
      q: "ata",
      sort: "priority",
      group: "label",
    });
    const flat = writeBoardQuery(
      new URLSearchParams(),
      { ...parseBoardQuery(new URLSearchParams(), PROJECT_BOARD_DEFAULTS) },
      { ...PROJECT_BOARD_DEFAULTS, group: "status" },
    );
    expect(flat.get("group")).toBe("none");
  });
});

describe("the search", () => {
  const project = { field: "project" as const, op: "eq" as const, value: "8" };

  test("narrows the page's filter with the views' own open and mine", () => {
    expect(
      boardFilter(project, { show: "open", mine: true, text: "ata" }),
    ).toEqual({
      and: [
        project,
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
        { field: "text", op: "contains", value: "ata" },
      ],
    });
    expect(boardFilter(project, { show: "all", mine: false, text: "" })).toBe(
      project,
    );
  });

  test("splitSavedFilter is boardFilter's own inverse: peels open/mine back off, leaves the rest as base", () => {
    // NOTE: verifier round (r39 review-loop) — "Save as view" stores the board's FULL effective
    // filter (`boardFilter(base, query)`), quick filters baked right in. Reopening the view has to
    // read those same quick filters back off it, or the pills open unpressed while the list is
    // still filtered exactly as saved.
    expect(
      splitSavedFilter(
        boardFilter(project, { show: "open", mine: true, text: "" }) ?? null,
      ),
    ).toEqual({ base: project, show: "open", mine: true });
    expect(
      splitSavedFilter(
        boardFilter(project, { show: "all", mine: false, text: "" }) ?? null,
      ),
    ).toEqual({ base: project, show: "all", mine: false });
    expect(
      splitSavedFilter(
        boardFilter(project, { show: "open", mine: false, text: "" }) ?? null,
      ),
    ).toEqual({ base: project, show: "open", mine: false });
    // NOTE: no custom filter left over (the saved view was ONLY the quick filters) still splits
    // cleanly, with `base: null` rather than an empty `{ and: [] }`.
    expect(
      splitSavedFilter(
        boardFilter(null, { show: "open", mine: true, text: "" }) ?? null,
      ),
    ).toEqual({ base: null, show: "open", mine: true });
    expect(splitSavedFilter(null)).toEqual({
      base: null,
      show: "all",
      mine: false,
    });
  });

  // NOTE: fazer-ai/projects#225, Codex r2 on #249. My tasks' base is a conjunction (mine and outside
  // archived projects). Nested under the quick filters, mine was out of `splitSavedFilter`'s reach.
  test("a base that is a conjunction gives its conjuncts, so My tasks saves flat and splits back with mine on and the archive rule as the base", () => {
    const active: FilterNode = {
      field: "projectArchived",
      op: "eq",
      value: false,
    };
    const saved = boardFilter(
      { and: [mineFilter(), active] },
      { show: "open", mine: false, text: "" },
    );
    expect(saved).toEqual({ and: [mineFilter(), active, openFilter()] });
    const split = splitSavedFilter(saved ?? null);
    expect(split).toEqual({ base: active, show: "open", mine: true });
    // NOTE: the pill off: mine is gone, the archive rule stays.
    expect(
      boardFilter(split.base, { show: "open", mine: false, text: "" }),
    ).toEqual({ and: [active, openFilter()] });
    // NOTE: a conjunct the base already has is not sent twice (Today's base is open already).
    expect(
      boardFilter(
        { and: [openFilter(), mineFilter(), active] },
        { show: "open", mine: true, text: "" },
      ),
    ).toEqual({ and: [openFilter(), mineFilter(), active] });
  });

  test("splitSavedFilter recognizes open/mine regardless of object key order, the way it comes back from JSONB", () => {
    // NOTE: r28 review-loop — a saved filter round-trips through PostgreSQL JSONB, which does not
    // preserve object key insertion order (`saved-views.service.ts` returns it unchanged), so a
    // plain `JSON.stringify` comparison against a freshly built `openFilter()`/`mineFilter()`
    // literal can miss a semantically identical fragment whose keys just happen to have come back
    // in a different order. `reorderKeys` below rebuilds every object with its keys reversed,
    // recursively, standing in for whatever order Postgres actually hands back.
    function reorderKeys(value: unknown): unknown {
      if (Array.isArray(value)) return value.map(reorderKeys);
      if (value !== null && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
          .reverse()
          .map(([k, v]) => [k, reorderKeys(v)] as const);
        return Object.fromEntries(entries);
      }
      return value;
    }
    const saved = boardFilter(project, {
      show: "open",
      mine: true,
      text: "",
    }) as FilterNode;
    const reordered = reorderKeys(saved) as FilterNode;
    // NOTE: genuinely reordered, not accidentally identical (a no-op reversal would prove nothing).
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(saved));
    expect(splitSavedFilter(reordered)).toEqual({
      base: project,
      show: "open",
      mine: true,
    });
  });

  test("a preset sort is sent as it is, manual is the API's default, and a saved sort maps back", () => {
    expect(boardSort({ sort: "manual", dir: "asc" })).toBeUndefined();
    expect(boardSort({ sort: "due", dir: "asc" })).toEqual([
      { field: "dueAt", dir: "asc" },
    ]);
    const custom = [
      { field: "startAt" as const, dir: "desc" as const },
      { field: "title" as const, dir: "asc" as const },
    ];
    expect(boardSort({ sort: "manual", dir: "asc" }, custom)).toBe(custom);
    expect(sortOfSpec([{ field: "priority", dir: "desc" }])).toEqual({
      sort: "priority",
      dir: "desc",
    });
    expect(sortOfSpec(custom).sort).toBe("manual");
    expect(sortOfSpec(null).sort).toBe("manual");
  });

  test("a saved view with no sort round-trips as an empty array, and still reads as manual", () => {
    // NOTE: the API's own default for a view saved without a sort is `sort: []`, never `null`
    // (saved-views.service.ts), so this is the fallback TaskBoard actually receives, not a
    // hypothetical. An empty array is not nullish, so a bare `?? fallback` would return it as a
    // real sort and TaskBoard's `sort === undefined` manual check would then treat a manually
    // ordered view as sorted, dropping drag handles and reorder-on-drop.
    expect(boardSort({ sort: "manual", dir: "asc" }, [])).toBeUndefined();
  });

  test("reads every page up to the total, however many: past 1000, and past 2400", async () => {
    // NOTE: fazer-ai/projects#106. The board stopped at 1000 tasks (a fixed ceiling) while the list's
    // counter said more. One request per page, each page once, and the tasks in the list's order.
    for (const size of [450, 1001, 2401]) {
      const all = Array.from({ length: size }, (_, index) =>
        task(String(index + 1)),
      );
      const api = installFakeApi({
        "POST /api/v1/tasks/search": (call: FakeCall) => {
          const { limit, offset } = call.body as {
            limit: number;
            offset: number;
          };
          return {
            data: all.slice(offset, offset + limit),
            total: all.length,
            limit,
            offset,
          };
        },
      });
      try {
        const whole = await searchBoardTasks(project, undefined);
        expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
        expect(whole.total).toBe(size);
        const offsets = api.calls.map(
          (call) => (call.body as { offset: number }).offset,
        );
        expect(offsets.sort((a, b) => a - b)).toEqual(
          Array.from({ length: Math.ceil(size / 200) }, (_, i) => i * 200),
        );
      } finally {
        api.restore();
      }
    }
  });

  test("a list that shrank while it was read ends at its first empty page and asks for none past it", async () => {
    // NOTE: the first page said 2000, the list is 250 by the time the rest are read.
    const all = Array.from({ length: 250 }, (_, index) =>
      task(String(index + 1)),
    );
    const api = installFakeApi({
      "POST /api/v1/tasks/search": (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        return {
          data: all.slice(offset, offset + limit),
          total: offset === 0 ? 2000 : all.length,
          limit,
          offset,
        };
      },
    });
    try {
      const whole = await searchBoardTasks(project, undefined);
      expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
      const offsets = api.calls.map(
        (call) => (call.body as { offset: number }).offset,
      );
      expect(Math.max(...offsets)).toBeLessThan(1200);
    } finally {
      api.restore();
    }
  });

  test("tasks added while the list is read push its end further: the pages past the first answer's total are read too", async () => {
    // NOTE: Codex r2 on #107. 400 tasks when the first page is read, 401 by the next: the last task
    // moves to offset 400, which the first total alone never asks for.
    const all = Array.from({ length: 400 }, (_, index) =>
      task(String(index + 1)),
    );
    const moved = [task("new"), ...all];
    const api = installFakeApi({
      "POST /api/v1/tasks/search": (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        const list = offset === 0 ? all : moved;
        return {
          data: list.slice(offset, offset + limit),
          total: list.length,
          limit,
          offset,
        };
      },
    });
    try {
      const whole = await searchBoardTasks(project, undefined);
      expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
      expect(whole.total).toBe(401);
      expect(
        api.calls.map((call) => (call.body as { offset: number }).offset),
      ).toEqual([0, 200, 400]);
    } finally {
      api.restore();
    }
  });

  test("a list that shrank shows the total of the answer that came last, the empty page that ended the read included", async () => {
    // NOTE: Codex r3 on #107. 400 when the first page is read, 200 by the next, which comes back
    // empty: the board holds the 200 it read and says 200, with no truncation to report.
    const all = Array.from({ length: 200 }, (_, index) =>
      task(String(index + 1)),
    );
    const api = installFakeApi({
      "POST /api/v1/tasks/search": (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        return {
          data: all.slice(offset, offset + limit),
          total: offset === 0 ? 400 : all.length,
          limit,
          offset,
        };
      },
    });
    try {
      const whole = await searchBoardTasks(project, undefined);
      expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
      expect(whole.total).toBe(200);
    } finally {
      api.restore();
    }
  });

  test("a list that grew shows the total of the answer that came last, not of the last page in order", async () => {
    // NOTE: the inverse of the case above. 950 when the first page is read; the page at 800 answers
    // with 950 first, and the one at 200 answers last, with 960: the list's total is 960.
    const all = Array.from({ length: 950 }, (_, index) =>
      task(String(index + 1)),
    );
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = installFakeApi({
      "POST /api/v1/tasks/search": async (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        if (offset === 200) {
          await gate;
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (offset === 800) release();
        return {
          data: all.slice(offset, offset + limit),
          total: offset === 200 ? 960 : all.length,
          limit,
          offset,
        };
      },
    });
    try {
      const whole = await searchBoardTasks(project, undefined);
      expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
      expect(whole.total).toBe(960);
    } finally {
      api.restore();
    }
  });

  test("what is asked for follows the largest total seen, even when smaller ones arrive after it", async () => {
    // NOTE: the first page says 1000, the page at 800 answers first and says 1400, and every other
    // answer says 900. Pages past 1000 are asked for by the 1400 alone, and a later, smaller answer
    // does not take them back: the read still asks for 1200.
    const all = Array.from({ length: 1400 }, (_, index) =>
      task(String(index + 1)),
    );
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = installFakeApi({
      "POST /api/v1/tasks/search": async (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        if (offset > 0 && offset < 800) {
          await gate;
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (offset === 800) release();
        return {
          data: all.slice(offset, offset + limit),
          total: offset === 0 ? 1000 : offset === 800 ? 1400 : 900,
          limit,
          offset,
        };
      },
    });
    try {
      const whole = await searchBoardTasks(project, undefined);
      expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
      expect(
        api.calls
          .map((call) => (call.body as { offset: number }).offset)
          .sort((a, b) => a - b),
      ).toEqual([0, 200, 400, 600, 800, 1000, 1200]);
    } finally {
      api.restore();
    }
  });

  test("once a page fails no further page is asked for, and the read rejects", async () => {
    // NOTE: Codex r2 on #107. The first four later pages go out together; the one at 200 fails, and
    // the ones in flight end without asking for the rest of 2400.
    const all = Array.from({ length: 2400 }, (_, index) =>
      task(String(index + 1)),
    );
    const api = installFakeApi({
      "POST /api/v1/tasks/search": (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        if (offset === 200) return reply(500, { error: "boom" });
        return {
          data: all.slice(offset, offset + limit),
          total: all.length,
          limit,
          offset,
        };
      },
    });
    try {
      await expect(searchBoardTasks(project, undefined)).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        api.calls.map((call) => (call.body as { offset: number }).offset),
      ).toEqual([0, 200, 400, 600, 800]);
    } finally {
      api.restore();
    }
  });

  test("pages that overlap because the list moved between them keep each task once", async () => {
    // NOTE: a task added at the top after the first page pushes the rest down by one, so the second
    // page starts with the first page's last task.
    const all = Array.from({ length: 300 }, (_, index) =>
      task(String(index + 1)),
    );
    const moved = [task("new"), ...all];
    const api = installFakeApi({
      "POST /api/v1/tasks/search": (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        const list = offset === 0 ? all : moved;
        return {
          data: list.slice(offset, offset + limit),
          total: list.length,
          limit,
          offset,
        };
      },
    });
    try {
      const whole = await searchBoardTasks(project, undefined);
      expect(whole.tasks.map((t) => t.id)).toEqual(all.map((t) => t.id));
    } finally {
      api.restore();
    }
  });
});

test("an aborted read asks for no further page, and the request in flight gets the signal", async () => {
  // NOTE: #102. The verifier switched projects while the first one was still paging, and its next
  // page went out 40 to 55 ms after the click.
  const controller = new AbortController();
  const signals: Array<AbortSignal | null | undefined> = [];
  const original = globalThis.fetch;
  const api = installFakeApi({
    "POST /api/v1/tasks/search": (call: FakeCall) => {
      const { offset } = call.body as { offset: number };
      controller.abort();
      return {
        data: Array.from({ length: 200 }, (_, index) =>
          task(String(offset + index + 1)),
        ),
        total: 450,
        limit: 200,
        offset,
      };
    },
  });
  const faked = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    signals.push(init?.signal);
    return faked(input, init);
  }) as typeof fetch;
  try {
    await expect(
      searchBoardTasks(undefined, undefined, controller.signal),
    ).rejects.toThrow();
    expect(api.calls).toHaveLength(1);
    expect(signals[0]).toBe(controller.signal);
  } finally {
    globalThis.fetch = original;
  }
});

describe("groupTasks", () => {
  const context = { statuses: STATUSES };

  test("by status: every status in order, empty ones too, tasks in the search's order", () => {
    const groups = groupTasks(
      [
        task("3", { statusId: "4", status: { ...task("3").status, id: "4" } }),
        task("1"),
        task("2"),
      ],
      "status",
      context,
    );
    expect(groups.map((group) => [group.key, group.taskIds])).toEqual([
      ["status:1", []],
      ["status:2", ["1", "2"]],
      ["status:4", ["3"]],
    ]);
  });

  test("by assignee: nobody first, one per person, and a task with two people in both", () => {
    const groups = groupTasks(
      [task("1", { assignees: [LUCAS, BIA] }), task("2")],
      "assignee",
      context,
    );
    expect(groups.map((group) => [group.value, group.taskIds])).toEqual([
      [null, ["2"]],
      ["8", ["1"]],
      ["7", ["1"]],
    ]);
  });

  // NOTE: fazer-ai/projects#211. People's columns come first and the agents' after them, even when
  // an agent's handle sorts before every person's.
  test("by assignee: agents after the people, whatever their handle", () => {
    const BOT = {
      id: "9",
      handle: "aa-bot",
      name: null,
      kind: "AGENT" as const,
      avatarUrl: null,
    };
    const groups = groupTasks(
      [task("1", { assignees: [BOT, LUCAS] }), task("2", { assignees: [BIA] })],
      "assignee",
      context,
    );
    expect(groups.map((group) => group.value)).toEqual([null, "8", "7", "9"]);
  });

  // NOTE: #57. The columns of a label or assignee grouping are the ones the result's tasks carry,
  // never the workspace's whole directory: a project with two labels is not a wall of empty columns.
  test("by label: only the labels on the tasks, by title, with the unlabeled first", () => {
    const API = { id: "32", title: "Api", color: null };
    const ZETA = { id: "33", title: "Zeta", color: null };
    const groups = groupTasks(
      [
        task("1", { labels: [ZETA, UX] }),
        task("2"),
        task("3", { labels: [UX, API] }),
      ],
      "label",
      context,
    );
    expect(groups.map((group) => [group.value, group.taskIds])).toEqual([
      [null, ["2"]],
      ["32", ["3"]],
      ["31", ["1", "3"]],
      ["33", ["1"]],
    ]);
    // NOTE: the labels API's order, case-insensitive: "ux" before "Zeta".
    expect(groups.map((group) => group.label?.title ?? null)).toEqual([
      null,
      "Api",
      "ux",
      "Zeta",
    ]);
  });

  test("by assignee: only the people on the tasks, by handle, with nobody first", () => {
    const groups = groupTasks(
      [task("1", { assignees: [LUCAS] }), task("2", { assignees: [BIA] })],
      "assignee",
      context,
    );
    expect(groups.map((group) => [group.value, group.taskIds])).toEqual([
      [null, []],
      ["8", ["2"]],
      ["7", ["1"]],
    ]);
    expect(groups[1]?.person).toEqual(BIA);
  });

  test("the none group stays as a place to drop a task even when every task has a label or a person", () => {
    expect(
      groupTasks([task("1", { labels: [BUG] })], "label", context).map(
        (group) => [group.value, group.taskIds],
      ),
    ).toEqual([
      [null, []],
      ["30", ["1"]],
    ]);
    expect(groupTasks([], "assignee", context).map((g) => g.value)).toEqual([
      null,
    ]);
  });

  test("by priority from the most urgent down to none; by label with the unlabeled first", () => {
    expect(
      groupTasks([task("1", { priority: 3 })], "priority", context).map(
        (group) => [group.value, group.taskIds.length],
      ),
    ).toEqual([
      [5, 0],
      [4, 0],
      [3, 1],
      [2, 0],
      [1, 0],
      [0, 0],
    ]);
    expect(
      groupTasks(
        [task("1", { labels: [UX] }), task("2")],
        "label",
        context,
      ).map((group) => [group.value, group.taskIds]),
    ).toEqual([
      [null, ["2"]],
      ["31", ["1"]],
    ]);
  });
});

describe("reorderBlock", () => {
  // NOTE: the server's own plan (tasks.rules.ts) decides the order; the block is right when the
  // plan puts every task of the group where the drop put it, whatever sits between them.
  function serverOrder(order: string[], ids: string[]) {
    const tasks = order.map((id, index) => ({
      id: BigInt(id),
      sortOrder: (index + 1) * 1024,
    }));
    return planReorder(tasks, ids.map(BigInt)).order.map(String);
  }

  const cases: Array<[string, string[], string[], string, string[]]> = [
    [
      "down, within the group",
      ["1", "2", "3", "4"],
      ["2", "3", "1", "4"],
      "1",
      ["2", "3", "1"],
    ],
    [
      "up, within the group",
      ["1", "2", "3", "4"],
      ["4", "1", "2", "3"],
      "4",
      ["4", "1", "2", "3"],
    ],
    ["one step", ["1", "2", "3", "4"], ["1", "3", "2", "4"], "2", ["3", "2"]],
    // NOTE: 5 and 6 are hidden (done, filtered out) between the group's tasks.
    [
      "with hidden tasks in between",
      ["1", "5", "2", "6", "3"],
      ["2", "3", "1"],
      "1",
      ["2", "3", "1"],
    ],
    // NOTE: 9 comes from another group, and sits later than the ones it lands among.
    [
      "into a group, from later",
      ["1", "2", "3", "9"],
      ["1", "9", "2", "3"],
      "9",
      ["9", "2", "3"],
    ],
    [
      "into a group, from earlier",
      ["9", "1", "2", "3"],
      ["1", "2", "9", "3"],
      "9",
      ["1", "2", "9"],
    ],
  ];

  for (const [name, order, target, moved, block] of cases) {
    test(name, () => {
      expect(reorderBlock(order, target, moved)).toEqual(block);
      const after = serverOrder(order, reorderBlock(order, target, moved));
      const members = new Set(target);
      expect(after.filter((id) => members.has(id))).toEqual(target);
      expect(applyReorder(order, block)).toEqual(after);
    });
  }

  test("two ids are not enough when the task sits earlier than its new neighbour", () => {
    const order = ["1", "2", "3", "4"];
    const target = ["2", "3", "1", "4"];
    const after = serverOrder(order, ["3", "1"]);
    expect(after.filter((id) => target.includes(id))).not.toEqual(target);
  });
});

describe("planDrop", () => {
  const order = ["1", "2", "3"];
  const projectOf = (id: string) => (id === "3" ? "99" : "8");
  const status = (id: string): BoardGroup => ({
    key: groupKey("status", id),
    groupBy: "status",
    value: id,
    status: STATUSES.find((s) => s.id === id),
    taskIds: [],
  });
  const person = (value: string | null): BoardGroup => ({
    key: groupKey("assignee", value),
    groupBy: "assignee",
    value,
    person: value === "7" ? LUCAS : undefined,
    taskIds: [],
  });
  const label = (value: string | null): BoardGroup => ({
    key: groupKey("label", value),
    groupBy: "label",
    value,
    label: value === "30" ? BUG : undefined,
    taskIds: [],
  });

  test("a status column is a single-task patch, plus a position-only reorder for where it landed", () => {
    // NOTE: round 39 review, "adapt the board to taskMutations": the status branch used to fold
    // the status change and the reposition into ONE `/reorder` call carrying `statusId`, which
    // moves EVERY listed id to that status -- completing or reopening each one like a PATCH would.
    // A task swept into the block only because it sits between "1"'s old and new position in
    // `order` (here, "2") must never have its real status forced along for the ride; splitting the
    // status change into its own single-task `patch` and keeping `reorder` position-only removes
    // that risk structurally, with no `isLocked` filter needed on any branch.
    expect(
      planDrop({
        task: task("1"),
        from: status("2"),
        to: status("4"),
        targetOrder: ["2", "1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { statusId: "4" }, reorder: { ids: ["2", "1"] } });
  });

  // NOTE: fazer-ai/projects#1488. A refused create stays in the list, and the server has no such id.
  test("a task the server does not have is left out of the order saved, and has none of its own", () => {
    const local = "offline-k1";
    const drop = (id: string, targetOrder: string[]) =>
      planDrop({
        task: { ...task("1"), id },
        from: status("2"),
        to: status("2"),
        targetOrder,
        order: [local, "1", "2"],
        manual: true,
        projectOf: () => "8",
      });
    expect(drop("2", ["2", local, "1"])).toEqual({
      reorder: { ids: ["2", "1"] },
    });
    expect(drop(local, ["1", "2", local])).toBeNull();
  });

  test("a move the group shows as none is not one stopped by a task not saved yet", () => {
    const local = "offline-k1";
    // NOTE: Today lists its overdue tasks first: "2" is over the unsaved one on screen, not in the list.
    const stopped = (id: string, targetOrder: string[]) =>
      stoppedByUnsaved({
        task: { ...task("1"), id },
        from: { ...status("2"), groupBy: "bucket" },
        to: { ...status("2"), groupBy: "bucket" },
        targetOrder,
        order: [local, "1", "2"],
        manual: true,
        projectOf: () => "8",
        isOverdue: (listed) => listed === "2",
      });
    expect(stopped("2", ["2", local, "1"])).toBe(false);
    expect(stopped(local, ["2", local, "1"])).toBe(false);
    expect(stopped("1", ["2", "1", local])).toBe(true);
    expect(stopped(local, ["2", "1", local])).toBe(true);
  });

  test("a move with nothing to save and no unsaved task in it is not one stopped by it", () => {
    const stopped = (over: Partial<Parameters<typeof stoppedByUnsaved>[0]>) =>
      stoppedByUnsaved({
        task: task("1"),
        from: status("2"),
        to: status("2"),
        targetOrder: ["2", "1"],
        order: ["1", "2"],
        manual: true,
        projectOf: (id) => (id === "1" ? "8" : "9"),
        ...over,
      });
    // NOTE: dragged past a task of another project only.
    expect(stopped({})).toBe(false);
    const local = "offline-k1";
    const past = { targetOrder: [local, "1"], order: ["1", local] };
    expect(stopped(past)).toBe(true);
    // NOTE: to another group, which is not a reorder.
    expect(stopped({ ...past, from: status("4") })).toBe(false);
  });

  test("a drop from a group that is gone into the task's own status asks nothing", () => {
    expect(
      planDrop({
        task: task("1"),
        from: null,
        to: status("2"),
        targetOrder: ["1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toBeNull();
  });

  test("off the manual order a status drop only changes the status", () => {
    expect(
      planDrop({
        task: task("1"),
        from: status("2"),
        to: status("4"),
        targetOrder: ["2", "1"],
        order,
        manual: false,
        projectOf,
      }),
    ).toEqual({ patch: { statusId: "4" } });
  });

  test("within a column it reorders, and a drop in place asks nothing", () => {
    expect(
      planDrop({
        task: task("1"),
        from: status("2"),
        to: status("2"),
        targetOrder: ["2", "1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ reorder: { ids: ["2", "1"] } });
    expect(
      planDrop({
        task: task("1"),
        from: status("2"),
        to: status("2"),
        targetOrder: ["1", "2"],
        order,
        manual: true,
        projectOf,
      }),
    ).toBeNull();
  });

  test("the reorder never mixes projects: another project's task is left out of the block", () => {
    expect(
      planDrop({
        task: task("1"),
        from: status("2"),
        to: status("2"),
        targetOrder: ["2", "3", "1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ reorder: { ids: ["2", "1"] } });
  });

  test("a person's column makes them the only assignee; nobody's clears them", () => {
    expect(
      planDrop({
        task: task("1", { assignees: [BIA] }),
        from: person("8"),
        to: person("7"),
        targetOrder: ["1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { assigneeIds: ["7"] } });
    expect(
      planDrop({
        task: task("1", { assignees: [BIA] }),
        from: person("8"),
        to: person(null),
        targetOrder: ["1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { assigneeIds: [] } });
  });

  test("a priority column sets the priority, and a new place adds a reorder", () => {
    expect(
      planDrop({
        task: task("1"),
        from: {
          key: "priority:0",
          groupBy: "priority",
          value: 0,
          taskIds: [],
        },
        to: { key: "priority:4", groupBy: "priority", value: 4, taskIds: [] },
        targetOrder: ["2", "1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { priority: 4 }, reorder: { ids: ["2", "1"] } });
  });

  test("a label column swaps the label it came from for its own; no label clears them all", () => {
    expect(
      planDrop({
        task: task("1", { labels: [UX] }),
        from: label("31"),
        to: label("30"),
        targetOrder: ["1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { addLabelIds: ["30"], removeLabelIds: ["31"] } });
    expect(
      planDrop({
        task: task("1"),
        from: label(null),
        to: label("30"),
        targetOrder: ["1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { addLabelIds: ["30"] } });
    expect(
      planDrop({
        task: task("1", { labels: [UX, BUG] }),
        from: label("31"),
        to: label(null),
        targetOrder: ["1"],
        order,
        manual: true,
        projectOf,
      }),
    ).toEqual({ patch: { labelIds: [] } });
  });
});

describe("what a task becomes and starts with", () => {
  test("the optimistic task carries the column's value", () => {
    const moved = applyDropToTask(
      task("1"),
      {
        key: "status:4",
        groupBy: "status",
        value: "4",
        status: STATUSES[2],
        taskIds: [],
      },
      null,
    );
    expect(moved.statusId).toBe("4");
    expect(moved.status.name).toBe("Em progresso");
    expect(
      applyDropToTask(
        task("1", { labels: [UX, BUG] }),
        {
          key: "label:30",
          groupBy: "label",
          value: "30",
          label: BUG,
          taskIds: [],
        },
        {
          key: "label:31",
          groupBy: "label",
          value: "31",
          label: UX,
          taskIds: [],
        },
      ).labels,
    ).toEqual([BUG]);
  });

  // NOTE: #61, Codex r2. Where the server's answer puts a dropped task, which is what the drop's
  // announcement names: a recurring task dropped in DONE comes back in its own status.
  test.each<
    [string, Partial<Task>, Omit<BoardGroup, "key" | "taskIds">, boolean]
  >([
    ["its status", { statusId: "4" }, { groupBy: "status", value: "4" }, true],
    [
      "another status",
      { statusId: "2" },
      { groupBy: "status", value: "4" },
      false,
    ],
    ["its priority", { priority: 3 }, { groupBy: "priority", value: 3 }, true],
    [
      "another priority",
      { priority: 1 },
      { groupBy: "priority", value: 3 },
      false,
    ],
    [
      "nobody's, with no one",
      { assignees: [] },
      { groupBy: "assignee", value: null },
      true,
    ],
    [
      "nobody's, with someone",
      {
        assignees: [
          {
            id: "7",
            handle: "lucas",
            name: "Lucas",
            kind: "HUMAN",
            avatarUrl: null,
          },
        ],
      },
      { groupBy: "assignee", value: null },
      false,
    ],
    [
      "a person's, holding it",
      {
        assignees: [
          {
            id: "7",
            handle: "lucas",
            name: "Lucas",
            kind: "HUMAN",
            avatarUrl: null,
          },
        ],
      },
      { groupBy: "assignee", value: "7" },
      true,
    ],
    [
      "a person's, not holding it",
      { assignees: [] },
      { groupBy: "assignee", value: "7" },
      false,
    ],
    [
      "no label, with none",
      { labels: [] },
      { groupBy: "label", value: null },
      true,
    ],
    [
      "no label, with one",
      { labels: [BUG] },
      { groupBy: "label", value: null },
      false,
    ],
    [
      "a label it carries",
      { labels: [UX, BUG] },
      { groupBy: "label", value: BUG.id },
      true,
    ],
    [
      "a label it lacks",
      { labels: [UX] },
      { groupBy: "label", value: BUG.id },
      false,
    ],
  ])("a task is in a group by %s: %p", (_label, fields, group, expected) => {
    expect(
      taskInGroup(task("1", fields), {
        ...group,
        key: `${group.groupBy}:${group.value}`,
        taskIds: [],
      } as BoardGroup),
    ).toBe(expected);
  });

  test("a task created in a column starts with its value", () => {
    expect(
      createFields({
        key: "status:4",
        groupBy: "status",
        value: "4",
        taskIds: [],
      }),
    ).toEqual({ statusId: "4" });
    expect(
      createFields({
        key: "assignee:7",
        groupBy: "assignee",
        value: "7",
        taskIds: [],
      }),
    ).toEqual({ assigneeIds: ["7"] });
    expect(
      createFields({
        key: "priority:0",
        groupBy: "priority",
        value: 0,
        taskIds: [],
      }),
    ).toEqual({ priority: 0 });
    expect(
      createFields({
        key: "label:none",
        groupBy: "label",
        value: null,
        taskIds: [],
      }),
    ).toEqual({});
  });
});
