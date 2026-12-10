import { afterEach, describe, expect, test } from "bun:test";
import {
  inProgressStatusId,
  MY_TASKS_BOARD_DEFAULTS,
  MY_TASKS_GROUP_BYS,
  myTaskFields,
  searchMineTasks,
  searchTodayTasks,
  searchUpcomingTasks,
  TODAY_BOARD_DEFAULTS,
  TODAY_GROUP_BYS,
  UPCOMING_BOARD_DEFAULTS,
  UPCOMING_GROUP_BYS,
} from "@/client/lib/myTasks";
import {
  applyDropToTask,
  applyReorder,
  BOARD_GROUP_BYS,
  createFields,
  displayDiffers,
  groupTasks,
  impliedGroups,
  overdueOf,
  PROJECT_BOARD_DEFAULTS,
  parseBoardQuery,
  planDrop,
  SAVED_GROUP_BYS,
  writeBoardQuery,
} from "@/client/lib/taskBoard";
import { addDays, taskDate, zonedIso } from "@/client/lib/taskDates";
import type { Task } from "@/client/lib/tasks";
import { installFakeApi } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

const CONTEXT = { statuses: [], labels: [], people: [] };

type Due = "today" | "next7" | "later" | "noDate";
const mine = (
  id: string,
  due: Due,
  project: Task["project"] = { id: "8", title: "Operação", kind: "STANDARD" },
  overdue = false,
) =>
  ({
    ...makeTask({ id, title: `t${id}`, projectId: project.id, project }),
    due,
    overdue,
  }) as Task;
const late = (id: string) => mine(id, "today", undefined, true);

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe("the due and project groupings of My tasks", () => {
  // NOTE: fazer-ai/projects#220. There is no Overdue group: the overdue tasks are in Today, ahead of
  // the rest whatever the sort put first, each part in the list's order.
  test("due lists every group in the view's order, each task where the API put it, keeping the list's order within one, the overdue tasks first in Today", () => {
    const tasks = [
      mine("1", "noDate"),
      mine("5", "today"),
      late("2"),
      mine("3", "next7"),
      mine("6", "today"),
      late("4"),
    ];
    const groups = groupTasks(tasks, "due", CONTEXT);
    expect(groups.map((g) => [g.value, g.taskIds])).toEqual([
      ["today", ["2", "4", "5", "6"]],
      ["next7", ["3"]],
      ["later", []],
      ["noDate", ["1"]],
    ]);
    // NOTE: a task from a plain search carries no due group and reads as undated.
    const plain = makeTask({ id: "9", title: "sem grupo" });
    expect(groupTasks([plain], "due", CONTEXT).at(-1)?.taskIds).toEqual(["9"]);
  });

  test("project puts the personal project first and the rest by the title the reader sees", () => {
    const personal = {
      id: "1",
      title: "Pessoal",
      kind: "PERSONAL" as const,
    };
    const site = { id: "5", title: "Site", kind: "STANDARD" as const };
    const ops = { id: "3", title: "Operação", kind: "STANDARD" as const };
    const tasks = [
      mine("10", "today", site),
      mine("11", "today", personal),
      mine("12", "later", ops),
      mine("13", "noDate", site),
    ];
    const groups = groupTasks(tasks, "project", {
      ...CONTEXT,
      personalProjectId: "1",
      projectTitle: (p) => (p.id === "1" ? "Personal" : p.title),
    });
    expect(groups.map((g) => [g.project?.title, g.taskIds])).toEqual([
      ["Pessoal", ["11"]],
      ["Operação", ["12"]],
      ["Site", ["10", "13"]],
    ]);
  });

  test("a drop onto another due or project group writes nothing, and a new task there starts plain", () => {
    const task = mine("1", "today");
    const groups = groupTasks([task, mine("2", "later")], "due", CONTEXT);
    const later = groups.find((g) => g.value === "later");
    const today = groups.find((g) => g.value === "today");
    if (!later || !today) throw new Error("groups missing");
    expect(
      planDrop({
        task,
        from: today,
        to: later,
        targetOrder: ["2", "1"],
        order: ["1", "2"],
        manual: true,
        projectOf: () => "8",
      }),
    ).toBeNull();
    expect(applyDropToTask(task, later, today)).toBe(task);
    expect(createFields(later)).toEqual({});
  });

  // NOTE: Codex r1 on #235. Today shows its overdue tasks first whatever the manual order, so a
  // drop inside either part is planned against what is shown, and saves what is shown.
  describe("a manual drop in Today, whose overdue tasks are pinned first", () => {
    // NOTE: A, B, C, D in one project and in that manual order; B and D are overdue.
    const tasks = [
      mine("1", "today"),
      late("2"),
      mine("3", "today"),
      late("4"),
    ];
    const raw = tasks.map((task) => task.id);
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const isOverdue = (id: string) => overdueOf(byId.get(id) as Task);
    const today = groupTasks(tasks, "due", CONTEXT).find(
      (group) => group.value === "today",
    ) as NonNullable<ReturnType<typeof groupTasks>[number]>;
    const drop = (taskId: string, targetOrder: string[]) =>
      planDrop({
        task: byId.get(taskId) as Task,
        from: today,
        to: today,
        targetOrder,
        order: raw,
        manual: true,
        projectOf: () => "8",
        isOverdue,
      });
    // NOTE: the order the list holds after the reorder, grouped again as the board does.
    const shownAfter = (ids: string[]) =>
      groupTasks(
        applyReorder(raw, ids).map((id) => byId.get(id) as Task),
        "due",
        CONTEXT,
      ).find((group) => group.value === "today")?.taskIds;

    test("shown as B, D, A, C, dragging C before A saves C before A", () => {
      expect(today.taskIds).toEqual(["2", "4", "1", "3"]);
      const plan = drop("3", ["2", "4", "3", "1"]);
      expect(plan).toEqual({ reorder: { ids: ["3", "1"] } });
      expect(shownAfter(plan?.reorder?.ids ?? [])).toEqual([
        "2",
        "4",
        "3",
        "1",
      ]);
    });

    test("dragging D before B, inside the overdue part, saves D before B", () => {
      const plan = drop("4", ["4", "2", "1", "3"]);
      expect(plan).toEqual({ reorder: { ids: ["4", "2"] } });
      expect(shownAfter(plan?.reorder?.ids ?? [])).toEqual([
        "4",
        "2",
        "1",
        "3",
      ]);
    });

    test("a drop across the line lands at the edge of its own part", () => {
      // NOTE: A above B: A is already first among the tasks not overdue, so nothing moves.
      expect(drop("1", ["1", "2", "4", "3"])).toBeNull();
      // NOTE: C above B: C becomes first among the tasks not overdue, before A.
      const plan = drop("3", ["3", "2", "4", "1"]);
      expect(shownAfter(plan?.reorder?.ids ?? [])).toEqual([
        "2",
        "4",
        "3",
        "1",
      ]);
      // NOTE: B below C: B becomes last among the overdue tasks, after D.
      const after = drop("2", ["4", "1", "3", "2"]);
      expect(shownAfter(after?.reorder?.ids ?? [])).toEqual([
        "4",
        "2",
        "1",
        "3",
      ]);
    });

    test("the Today page's section pins the same way, and other groupings plan on the list's order", () => {
      const bucketed = tasks.map(
        (task) => ({ ...task, bucket: "today" }) as Task,
      );
      const section = groupTasks(bucketed, "bucket", CONTEXT)[0];
      if (!section) throw new Error("no Today section");
      expect(
        planDrop({
          task: bucketed[2] as Task,
          from: section,
          to: section,
          targetOrder: ["2", "4", "3", "1"],
          order: raw,
          manual: true,
          projectOf: () => "8",
          isOverdue,
        }),
      ).toEqual({ reorder: { ids: ["3", "1"] } });
      const [project] = groupTasks(tasks, "project", CONTEXT);
      if (!project) throw new Error("no project group");
      expect(project.taskIds).toEqual(raw);
      expect(
        planDrop({
          task: byId.get("3") as Task,
          from: project,
          to: project,
          targetOrder: ["3", "1", "2", "4"],
          order: raw,
          manual: true,
          projectOf: () => "8",
          isOverdue,
        }),
      ).toEqual({ reorder: { ids: ["3", "1", "2"] } });
    });
  });

  test("a page offers only its own groupings: due and project open as the default elsewhere", () => {
    const params = new URLSearchParams("group=due");
    expect(parseBoardQuery(params, PROJECT_BOARD_DEFAULTS).group).toBeNull();
    expect(
      parseBoardQuery(params, MY_TASKS_BOARD_DEFAULTS, MY_TASKS_GROUP_BYS)
        .group,
    ).toBe("due");
    expect(
      parseBoardQuery(
        new URLSearchParams("group=label"),
        MY_TASKS_BOARD_DEFAULTS,
        MY_TASKS_GROUP_BYS,
      ).group,
    ).toBe("due");
    // NOTE: a saved view grouped by due (it cannot be saved so, but a URL can say it) opens flat.
    expect(
      parseBoardQuery(new URLSearchParams(), {
        ...PROJECT_BOARD_DEFAULTS,
        group: "due",
      }).group,
    ).toBeNull();
    expect(BOARD_GROUP_BYS).not.toContain("due");
    expect(SAVED_GROUP_BYS).not.toContain("project");
    expect(MY_TASKS_GROUP_BYS).toEqual([
      "due",
      "project",
      "priority",
      "status",
    ]);
  });

  test("the Display dot compares with My tasks' own defaults: by due, sorted by due", () => {
    const query = (params: string) =>
      parseBoardQuery(
        new URLSearchParams(params),
        MY_TASKS_BOARD_DEFAULTS,
        MY_TASKS_GROUP_BYS,
      );
    expect(displayDiffers(query(""), MY_TASKS_BOARD_DEFAULTS)).toBe(false);
    expect(
      displayDiffers(query("group=project"), MY_TASKS_BOARD_DEFAULTS),
    ).toBe(true);
    expect(displayDiffers(query("sort=title"), MY_TASKS_BOARD_DEFAULTS)).toBe(
      true,
    );
    expect(displayDiffers(query("group=none"), MY_TASKS_BOARD_DEFAULTS)).toBe(
      true,
    );
  });

  test("searchMineTasks pages GET /views/mine with the board's filter and sort, up to the total", async () => {
    const all = Array.from({ length: 250 }, (_, i) =>
      mine(String(i + 1), "noDate"),
    );
    const api = installFakeApi({
      "GET /api/v1/views/mine": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        return {
          data: all.slice(offset, offset + limit),
          total: all.length,
          limit,
          offset,
          groups: { overdue: 0, today: 0, next7: 0, later: 0, noDate: 250 },
          meta: { resolved: {}, tz: "UTC" },
        };
      },
    });
    restore = api.restore;
    const filter = { field: "text", op: "contains", value: "x" } as const;
    const page = await searchMineTasks(filter, [
      { field: "dueAt", dir: "asc" },
      { field: "priority", dir: "desc" },
    ]);
    expect(page.total).toBe(250);
    expect(page.tasks).toHaveLength(250);
    const calls = api.calls.filter((c) => c.path === "/api/v1/views/mine");
    expect(calls.map((c) => c.query.get("offset"))).toEqual(["0", "200"]);
    expect(calls[0]?.query.get("sort")).toBe("dueAt,-priority");
    expect(JSON.parse(calls[0]?.query.get("filter") ?? "null")).toEqual(filter);
  });

  test("searchMineTasks reads every page, however many: 1001 tasks are 1001, not 1000", async () => {
    // NOTE: fazer-ai/projects#106. The board stopped at 1000 while My tasks' counter said 1001.
    for (const size of [1001, 2401]) {
      const all = Array.from({ length: size }, (_, i) =>
        mine(String(i + 1), "noDate"),
      );
      const api = installFakeApi({
        "GET /api/v1/views/mine": (call) => {
          const offset = Number(call.query.get("offset"));
          const limit = Number(call.query.get("limit"));
          return {
            data: all.slice(offset, offset + limit),
            total: all.length,
            limit,
            offset,
            groups: { overdue: 0, today: 0, next7: 0, later: 0, noDate: size },
            meta: { resolved: {}, tz: "UTC" },
          };
        },
      });
      try {
        const page = await searchMineTasks(undefined, undefined);
        expect(page.total).toBe(size);
        expect(page.tasks.map((task) => task.id)).toEqual(
          all.map((task) => task.id),
        );
        const offsets = api.calls.map((c) => Number(c.query.get("offset")));
        expect(offsets.sort((a, b) => a - b)).toEqual(
          Array.from({ length: Math.ceil(size / 200) }, (_, i) => i * 200),
        );
      } finally {
        api.restore();
      }
    }
  });

  test("searchMineTasks asks for the manual order by name, since /views/mine sorts by due date when none is given", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/mine": () => ({
        data: [mine("1", "noDate")],
        total: 1,
        limit: 200,
        offset: 0,
        groups: { overdue: 0, today: 0, next7: 0, later: 0, noDate: 1 },
        meta: { resolved: {}, tz: "UTC" },
      }),
    });
    restore = api.restore;
    await searchMineTasks(undefined, undefined);
    const call = api.calls.find((c) => c.path === "/api/v1/views/mine");
    expect(call?.query.get("sort")).toBe("sortOrder");
  });

  test("searchMineTasks keeps the API's size of each due group, and stops at a page that comes back empty", async () => {
    const all = Array.from({ length: 250 }, (_, i) =>
      mine(String(i + 1), "today"),
    );
    const groups = {
      overdue: 3,
      today: 1200,
      next7: 40,
      later: 0,
      noDate: 900,
    };
    const api = installFakeApi({
      "GET /api/v1/views/mine": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        return {
          data: all.slice(offset, offset + limit),
          total: 2143,
          limit,
          offset,
          groups,
          meta: { resolved: {}, tz: "UTC" },
        };
      },
    });
    restore = api.restore;
    const page = await searchMineTasks(undefined, undefined);
    expect(page.tasks).toHaveLength(250);
    expect(page.groupTotals).toEqual({ groupBy: "due", counts: groups });
  });

  test("searchMineTasks shows the groups of the answer that came last, the empty page that ended the read included", async () => {
    // NOTE: Codex r3 on #107. 400 when the first page is read, 200 by the next, empty, page: the
    // groups and the total are the empty page's, not the first's.
    const all = Array.from({ length: 200 }, (_, i) =>
      mine(String(i + 1), "today"),
    );
    const before = { overdue: 0, today: 400, next7: 0, later: 0, noDate: 0 };
    const after = { overdue: 0, today: 200, next7: 0, later: 0, noDate: 0 };
    const api = installFakeApi({
      "GET /api/v1/views/mine": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        return {
          data: all.slice(offset, offset + limit),
          total: offset === 0 ? 400 : 200,
          limit,
          offset,
          groups: offset === 0 ? before : after,
          meta: { resolved: {}, tz: "UTC" },
        };
      },
    });
    restore = api.restore;
    const page = await searchMineTasks(undefined, undefined);
    expect(page.tasks).toHaveLength(200);
    expect(page.total).toBe(200);
    expect(page.groupTotals).toEqual({ groupBy: "due", counts: after });
  });

  test("a ghost row of My tasks creates assigned to me, in the personal project unless the row is a project's, with what its group implies", () => {
    const task = mine("1", "today");
    const by = (groupBy: Parameters<typeof groupTasks>[1], value: unknown) => {
      const found = groupTasks([task], groupBy, {
        ...CONTEXT,
        statuses: [
          {
            id: "4",
            workflowId: "1",
            name: "Em progresso",
            category: "IN_PROGRESS",
            color: null,
            sortOrder: 1024,
            isDefault: false,
            externalId: null,
          },
        ],
      }).find((g) => g.value === value);
      if (!found) throw new Error(`no ${groupBy} group ${String(value)}`);
      return found;
    };
    const me = { assigneeIds: ["1"] };
    expect(myTaskFields(by("due", "today"), "1")).toEqual({
      ...me,
      dueAt: "today",
    });
    expect(myTaskFields(by("due", "next7"), "1")).toEqual({
      ...me,
      dueAt: "tomorrow",
    });
    expect(myTaskFields(by("due", "noDate"), "1")).toEqual(me);
    expect(myTaskFields(by("due", "later"), "1")).toBeNull();
    expect(myTaskFields(by("project", "8"), "1")).toEqual({
      ...me,
      projectId: "8",
    });
    expect(myTaskFields(by("priority", 4), "1")).toEqual({
      ...me,
      priority: 4,
    });
    expect(myTaskFields(by("status", "4"), "1")).toEqual({
      ...me,
      statusId: "4",
    });
    // NOTE: the flat list (no grouping) creates a plain task of mine in the personal project.
    expect(myTaskFields(null, "1")).toEqual(me);
    // NOTE: before `/me` answers, the task is still mine: created by me with nobody assigned.
    expect(myTaskFields(by("due", "today"), undefined)).toEqual({
      dueAt: "today",
    });
  });

  test("Today's first section and All's first group have one name, in every language, and Overdue is neither", async () => {
    for (const locale of ["en", "pt-BR"]) {
      const catalog = await Bun.file(
        `src/client/locales/${locale}.json`,
      ).json();
      expect(`${locale}: ${catalog.views.today.today}`).toBe(
        `${locale}: ${catalog.board.group.dueToday}`,
      );
      expect(catalog.views.today.overdue).toBeUndefined();
      expect(catalog.board.group.dueOverdue).toBeUndefined();
    }
  });
});

describe("the Today and Next 7 days scopes of My tasks", () => {
  const withBucket = (id: string, bucket: string, overdue = false) =>
    ({ ...makeTask({ id, title: `t${id}` }), bucket, overdue }) as Task;
  const withDay = (id: string, day: string) =>
    ({ ...makeTask({ id, title: `t${id}` }), day }) as Task;
  const DAYS = ["2026-09-27", "2026-09-28", "2026-09-29"];

  test("bucket lists Today (the overdue tasks first) and In progress in that order and day lists every day of the window, empty ones too", () => {
    const buckets = groupTasks(
      [
        withBucket("1", "inProgress"),
        withBucket("4", "today"),
        withBucket("2", "today", true),
        withBucket("3", "today", true),
      ],
      "bucket",
      CONTEXT,
    );
    expect(buckets.map((g) => [g.value, g.taskIds])).toEqual([
      ["today", ["2", "3", "4"]],
      ["inProgress", ["1"]],
    ]);
    expect(groupTasks([], "bucket", CONTEXT).map((g) => g.value)).toEqual([
      "today",
      "inProgress",
    ]);
    const days = groupTasks(
      [withDay("4", "2026-09-29"), withDay("5", "2026-09-27")],
      "day",
      { ...CONTEXT, days: DAYS },
    );
    expect(days.map((g) => [g.value, g.taskIds])).toEqual([
      ["2026-09-27", ["5"]],
      ["2026-09-28", []],
      ["2026-09-29", ["4"]],
    ]);
  });

  test("a drop onto another bucket or day writes nothing", () => {
    const task = withBucket("1", "today");
    const [today, inProgress] = groupTasks([task], "bucket", CONTEXT);
    expect(
      planDrop({
        task,
        from: today ?? null,
        to: inProgress as NonNullable<typeof inProgress>,
        targetOrder: ["1"],
        order: ["1"],
        manual: false,
        projectOf: () => "8",
      }),
    ).toBeNull();
    const [first] = groupTasks([withDay("2", DAYS[1] as string)], "day", {
      ...CONTEXT,
      days: DAYS,
    });
    expect(
      applyDropToTask(task, first as NonNullable<typeof first>, null),
    ).toBe(task);
    expect(createFields(first as NonNullable<typeof first>)).toEqual({});
  });

  test("a ghost row: the Today section is due today, In progress takes the in-progress status with no date, a day is due that day", () => {
    const [today, inProgress] = groupTasks([], "bucket", CONTEXT);
    const [day] = groupTasks([], "day", { ...CONTEXT, days: DAYS });
    const fields = (group: typeof today, inProgressId?: string) =>
      myTaskFields(group ?? null, "1", inProgressId);
    expect(fields(today, "4")).toEqual({ assigneeIds: ["1"], dueAt: "today" });
    expect(fields(inProgress, "4")).toEqual({
      assigneeIds: ["1"],
      statusId: "4",
    });
    // NOTE: with no in-progress status there is nothing to create one with.
    expect(fields(inProgress)).toBeNull();
    expect(fields(day)).toEqual({ assigneeIds: ["1"], dueAt: "2026-09-27" });
    expect(
      inProgressStatusId([
        { id: "9", category: "IN_PROGRESS", sortOrder: 2048 },
        { id: "2", category: "TODO", sortOrder: 0 },
        { id: "4", category: "IN_PROGRESS", sortOrder: 1024 },
      ] as never),
    ).toBe("4");
  });

  test("each scope opens as its view and offers its own grouping with All's others", () => {
    expect(TODAY_BOARD_DEFAULTS).toEqual({
      ...MY_TASKS_BOARD_DEFAULTS,
      group: "bucket",
    });
    expect(UPCOMING_BOARD_DEFAULTS).toEqual({
      ...MY_TASKS_BOARD_DEFAULTS,
      group: "day",
    });
    expect(TODAY_GROUP_BYS).toEqual([
      "bucket",
      "project",
      "priority",
      "status",
    ]);
    expect(UPCOMING_GROUP_BYS).toEqual([
      "day",
      "project",
      "priority",
      "status",
    ]);
    // NOTE: grouped by day on Today, a URL opens in the buckets instead.
    const query = parseBoardQuery(
      new URLSearchParams("group=day"),
      TODAY_BOARD_DEFAULTS,
      TODAY_GROUP_BYS,
    );
    expect(query.group).toBe("bucket");
    expect(
      displayDiffers(
        parseBoardQuery(
          new URLSearchParams("group=none"),
          TODAY_BOARD_DEFAULTS,
          TODAY_GROUP_BYS,
        ),
        TODAY_BOARD_DEFAULTS,
      ),
    ).toBe(true);
  });

  test("the loaders read the scope's view with the board's filter, the view's own order for the default sort, and the manual order by name", async () => {
    const task = makeTask({ id: "1", title: "t1" });
    const api = installFakeApi({
      "GET /api/v1/views/mine/today": () => ({
        overdue: [{ ...task, reason: "due" }],
        today: [],
        inProgress: [],
        counts: { overdue: 3, today: 0, todayTotal: 3, inProgress: 0 },
        order: ["1"],
        total: 1,
      }),
      "GET /api/v1/views/mine/upcoming": () => ({
        days: DAYS.map((date, i) => ({
          date,
          tasks: i === 1 ? [{ ...task, reason: "start" }] : [],
        })),
        total: 1,
      }),
    });
    restore = api.restore;
    const filter = { field: "text", op: "contains", value: "x" } as const;
    const today = await searchTodayTasks(filter, [
      { field: "dueAt", dir: "asc" },
    ]);
    expect(today.tasks as unknown[]).toEqual([
      { ...task, reason: "due", bucket: "today", overdue: true },
    ]);
    // NOTE: the board's total is the API's `total`, what the read lists; the section's size is
    // `todayTotal`, as the API counted it.
    expect(today.total).toBe(1);
    expect(today.groupTotals).toEqual({
      groupBy: "bucket",
      counts: { today: 3, inProgress: 0 },
    });
    expect(today.flatOrder).toEqual(["1"]);
    await searchTodayTasks(undefined, undefined);
    await searchTodayTasks(undefined, [{ field: "priority", dir: "desc" }]);
    const upcoming = await searchUpcomingTasks(undefined, undefined);
    expect(upcoming.tasks as unknown[]).toEqual([
      { ...task, reason: "start", day: "2026-09-28" },
    ]);
    expect(upcoming.groupTotals).toEqual({
      groupBy: "day",
      counts: { "2026-09-27": 0, "2026-09-28": 1, "2026-09-29": 0 },
    });
    expect(
      api.calls.map((c) => [
        c.path,
        c.query.get("sort"),
        c.query.get("filter"),
        c.query.get("flat"),
      ]),
    ).toEqual([
      ["/api/v1/views/mine/today", null, JSON.stringify(filter), "true"],
      ["/api/v1/views/mine/today", "sortOrder", null, "true"],
      ["/api/v1/views/mine/today", "-priority", null, "true"],
      ["/api/v1/views/mine/upcoming", "sortOrder", null, "true"],
    ]);
  });
});

describe("Today and Next 7 days read their whole view (fazer-ai/projects#106)", () => {
  // NOTE: the view paged as the API pages it: one list across the buckets (or days) in order, each
  // page's tasks under their own bucket (or day).
  const BUCKETS = ["overdue", "today", "inProgress"] as const;
  const DAYS = Array.from({ length: 7 }, (_, i) =>
    addDays("2026-09-28", i + 1),
  );
  test("Today reads page after page past 200 a bucket, and puts the buckets back together", async () => {
    const sizes = { overdue: 339, today: 286, inProgress: 445 };
    const all = BUCKETS.flatMap((bucket) =>
      Array.from({ length: sizes[bucket] }, (_, i) => ({
        ...makeTask({ id: `${bucket}-${i}`, title: `${bucket} ${i}` }),
        bucket,
      })),
    );
    // NOTE: the view's order interleaves the buckets, as a sort does.
    const ordered = [...all].sort(
      (a, b) =>
        a.title.split(" ")[1]?.localeCompare(b.title.split(" ")[1] ?? "") ||
        a.id.localeCompare(b.id),
    );
    const api = installFakeApi({
      "GET /api/v1/views/mine/today": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        const page = ordered.slice(offset, offset + limit);
        const of = (bucket: string) =>
          page
            .filter((task) => task.bucket === bucket)
            .map(({ bucket: _, ...task }) => ({ ...task, reason: "due" }));
        return {
          overdue: of("overdue"),
          today: of("today"),
          inProgress: of("inProgress"),
          counts: { ...sizes, todayTotal: sizes.overdue + sizes.today },
          order: page.map((task) => task.id),
          total: all.length,
          limit,
          offset,
        };
      },
    });
    restore = api.restore;
    const today = await searchTodayTasks(undefined, undefined);
    expect(today.total).toBe(1070);
    expect(today.tasks).toHaveLength(1070);
    // NOTE: the overdue and today buckets are one Today section, the overdue tasks first
    // (fazer-ai/projects#220), each part in the view's order.
    const section = (bucket: string) =>
      today.tasks
        .filter((task) => (task as { bucket?: string }).bucket === bucket)
        .map((task) => task.id);
    const inView = (bucket: string) =>
      ordered.filter((task) => task.bucket === bucket).map((t) => t.id);
    expect(section("today")).toEqual([
      ...inView("overdue"),
      ...inView("today"),
    ]);
    expect(section("inProgress")).toEqual(inView("inProgress"));
    expect(today.groupTotals?.counts).toEqual({ today: 625, inProgress: 445 });
    expect(today.flatOrder).toEqual(ordered.map((task) => task.id));
    expect(api.calls.every((call) => call.query.get("limit") === "200")).toBe(
      true,
    );
  });

  test("Today shows the counts of the answer that came last, the empty page that ended the read included", async () => {
    // NOTE: Codex r3 on #107, for the buckets' counts.
    const page = Array.from({ length: 200 }, (_, i) => ({
      ...makeTask({ id: String(i + 1), title: `t${i}` }),
      reason: "due" as const,
    }));
    const api = installFakeApi({
      "GET /api/v1/views/mine/today": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        const data = offset === 0 ? page : [];
        return {
          overdue: [],
          today: data,
          inProgress: [],
          counts:
            offset === 0
              ? { overdue: 0, today: 400, todayTotal: 400, inProgress: 0 }
              : { overdue: 0, today: 200, todayTotal: 200, inProgress: 0 },
          order: data.map((task) => task.id),
          total: offset === 0 ? 400 : 200,
          limit,
          offset,
        };
      },
    });
    restore = api.restore;
    const today = await searchTodayTasks(undefined, undefined);
    expect(today.tasks).toHaveLength(200);
    expect(today.total).toBe(200);
    expect(today.groupTotals?.counts).toEqual({ today: 200, inProgress: 0 });
  });

  test("Next 7 days shows the total of the answer that came last, the empty page that ended the read included", async () => {
    // NOTE: Codex r3 on #107.
    const page = Array.from({ length: 200 }, (_, i) => ({
      ...makeTask({ id: String(i + 1), title: `t${i}` }),
      reason: "due" as const,
    }));
    const api = installFakeApi({
      "GET /api/v1/views/mine/upcoming": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        const data = offset === 0 ? page : [];
        return {
          days: DAYS.map((date, index) => ({
            date,
            tasks: index === 0 ? data : [],
          })),
          total: offset === 0 ? 400 : 200,
          order: data.map((task) => task.id),
          limit,
          offset,
        };
      },
    });
    restore = api.restore;
    const upcoming = await searchUpcomingTasks(undefined, undefined);
    expect(upcoming.tasks).toHaveLength(200);
    expect(upcoming.total).toBe(200);
  });

  test("Next 7 days reads page after page past 500, and puts the days back together", async () => {
    const all = Array.from({ length: 640 }, (_, i) => ({
      ...makeTask({ id: String(i + 1), title: `t${i + 1}` }),
      reason: "due" as const,
      date: DAYS[i % DAYS.length] as string,
    }));
    const api = installFakeApi({
      "GET /api/v1/views/mine/upcoming": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        const page = all.slice(offset, offset + limit);
        return {
          days: DAYS.map((date) => ({
            date,
            tasks: page
              .filter((task) => task.date === date)
              .map(({ date: _, ...task }) => task),
          })),
          total: all.length,
          order: page.map((task) => task.id),
          limit,
          offset,
        };
      },
    });
    restore = api.restore;
    const upcoming = await searchUpcomingTasks(undefined, undefined);
    expect(upcoming.total).toBe(640);
    expect(upcoming.tasks).toHaveLength(640);
    expect(upcoming.groupTotals?.counts).toEqual(
      Object.fromEntries(
        DAYS.map((date) => [
          date,
          all.filter((task) => task.date === date).length,
        ]),
      ),
    );
    expect(upcoming.flatOrder).toEqual(all.map((task) => task.id));
  });

  test("Next 7 days keeps each day in its own order across pages, not in the order the pages came", async () => {
    // NOTE: Codex r1 on #107. The view pages by due date, but orders a day by the date that put a
    // task there: one that starts at 08:00 and is due later comes on the second page, after 200 due
    // at 15:00, and still goes first in its day. With a sort, the pages' order is the day's.
    const day = DAYS[0] as string;
    const due15 = Array.from({ length: 200 }, (_, i) => ({
      ...makeTask({
        id: String(i + 10),
        title: `d${i}`,
        dueAt: `${day}T18:00:00.000Z`,
      }),
      reason: "due" as const,
    }));
    const starts08 = {
      ...makeTask({
        id: "5000",
        title: "early",
        startAt: `${day}T11:00:00.000Z`,
        dueAt: `${DAYS[3]}T18:00:00.000Z`,
      }),
      reason: "start" as const,
    };
    const all = [...due15, starts08];
    const api = installFakeApi({
      "GET /api/v1/views/mine/upcoming": (call) => {
        const offset = Number(call.query.get("offset"));
        const limit = Number(call.query.get("limit"));
        const page = all.slice(offset, offset + limit);
        return {
          days: DAYS.map((date) => ({
            date,
            tasks: date === day ? page : [],
          })),
          total: all.length,
          order: page.map((task) => task.id),
          limit,
          offset,
        };
      },
    });
    restore = api.restore;
    const byView = await searchUpcomingTasks(undefined, [
      { field: "dueAt", dir: "asc" },
    ]);
    expect(byView.tasks.map((task) => task.id)).toEqual([
      "5000",
      ...due15.map((task) => task.id),
    ]);
    expect(byView.flatOrder).toEqual(all.map((task) => task.id));

    const byTitle = await searchUpcomingTasks(undefined, [
      { field: "title", dir: "asc" },
    ]);
    expect(byTitle.tasks.map((task) => task.id)).toEqual(
      all.map((task) => task.id),
    );
  });
});

describe("the groups a task's own dates imply", () => {
  const TZ = "America/Sao_Paulo";
  const TODAY = "2026-09-27";
  const DAYS = Array.from({ length: 7 }, (_, i) => addDays(TODAY, i + 1));
  const at = (date: string, time = "12:00") => zonedIso(date, time, TZ);
  const implied = (overrides: Partial<Task>) =>
    impliedGroups(makeTask(overrides), TODAY, TZ, DAYS);

  // NOTE: fazer-ai/projects#209, #220. The due group's Today is the Today section's, overdue
  // included and marked: a task started by today is in both, whatever its due date.
  test("due and bucket share one today, the rest of due goes by the due date, day by the earliest date in the window", () => {
    expect(implied({ dueAt: at("2026-09-26") })).toEqual({
      due: "today",
      overdue: true,
      bucket: "today",
      day: undefined,
    });
    expect(implied({ dueAt: at(TODAY) })).toEqual({
      due: "today",
      overdue: false,
      bucket: "today",
      day: undefined,
    });
    expect(
      implied({ dueAt: at("2026-10-01"), startAt: at("2026-09-29") }),
    ).toEqual({
      due: "next7",
      overdue: false,
      bucket: undefined,
      day: "2026-09-29",
    });
    expect(implied({ dueAt: at("2026-10-05") })).toEqual({
      due: "later",
      overdue: false,
      bucket: undefined,
      day: undefined,
    });
    expect(implied({ startAt: at(TODAY) })).toEqual({
      due: "today",
      overdue: false,
      bucket: "today",
      day: undefined,
    });
    // NOTE: in Today, so not on a day of Next 7 days too (fazer-ai/projects#216).
    expect(
      implied({ dueAt: at("2026-10-01"), startAt: at("2026-09-27") }),
    ).toEqual({
      due: "today",
      overdue: false,
      bucket: "today",
      day: undefined,
    });
    // NOTE: starts in the window and is due after it: Next 7 days, on its start day.
    expect(
      implied({ dueAt: at("2026-10-20"), startAt: at("2026-09-30") }),
    ).toEqual({
      due: "next7",
      overdue: false,
      bucket: undefined,
      day: "2026-09-30",
    });
    expect(
      implied({ dueAt: at("2026-09-26"), startAt: at("2026-09-20") }),
    ).toEqual({ due: "today", overdue: true, bucket: "today", day: undefined });
    expect(
      implied({
        status: {
          id: "4",
          workflowId: "1",
          name: "Em progresso",
          category: "IN_PROGRESS",
          color: null,
        },
      }),
    ).toEqual({
      due: "noDate",
      overdue: false,
      bucket: "inProgress",
      day: undefined,
    });
  });

  // NOTE: fazer-ai/projects#231. A whole day is the day its author picked, read in the task's own
  // zone, as the chip reads it: São Paulo's noon of the 27th is already the 28th in Tokyo, and
  // the 26th's noon is the 27th there.
  test("a whole day of another zone is grouped on the day its chip shows", () => {
    const tokyo = "Asia/Tokyo";
    const tokyoToday = "2026-09-28";
    const tokyoDays = Array.from({ length: 7 }, (_, i) =>
      addDays(tokyoToday, i + 1),
    );
    const read = (overrides: Partial<Task>) => {
      const task = makeTask(overrides);
      return {
        groups: impliedGroups(task, tokyoToday, tokyo, tokyoDays),
        chip: taskDate(task.dueAt ?? task.startAt ?? "", task, tokyo),
      };
    };
    expect(read({ dueAt: at("2026-09-27") })).toEqual({
      groups: { due: "today", overdue: true, bucket: "today", day: undefined },
      chip: "2026-09-27",
    });
    expect(read({ dueAt: at("2026-09-28") })).toEqual({
      groups: { due: "today", overdue: false, bucket: "today", day: undefined },
      chip: "2026-09-28",
    });
    expect(read({ dueAt: null, startAt: at("2026-09-28") }).groups).toEqual({
      due: "today",
      overdue: false,
      bucket: "today",
      day: undefined,
    });
    expect(read({ dueAt: at("2026-10-05") })).toEqual({
      groups: {
        due: "next7",
        overdue: false,
        bucket: undefined,
        day: "2026-10-05",
      },
      chip: "2026-10-05",
    });
    // NOTE: an exact time is an instant, read in the viewer's zone: 13:00 of the 28th in São
    // Paulo is 01:00 of the 29th in Tokyo.
    expect(read({ allDay: false, dueAt: at("2026-09-28", "13:00") })).toEqual({
      groups: {
        due: "next7",
        overdue: false,
        bucket: undefined,
        day: "2026-09-29",
      },
      chip: "2026-09-29",
    });
  });
});

// NOTE: fazer-ai/projects#737. My tasks lists by date and opens its Kanban by status; a grouping the
// reader picks has to survive both the URL's "only what differs" rule and a switch of layout.
describe("My tasks' Kanban opens by status", () => {
  const read = (search: string) =>
    parseBoardQuery(
      new URLSearchParams(search),
      MY_TASKS_BOARD_DEFAULTS,
      MY_TASKS_GROUP_BYS,
    );
  const write = (search: string, patch: Partial<ReturnType<typeof read>>) =>
    writeBoardQuery(
      new URLSearchParams(search),
      { ...read(search), ...patch },
      MY_TASKS_BOARD_DEFAULTS,
    ).toString();

  // NOTE: what the board's layout switch does: the URL with the new layout, read back, then written.
  const switchTo = (search: string, layout: "list" | "kanban") => {
    const next = new URLSearchParams(search);
    next.set("layout", layout);
    return write(search, { layout, group: read(next.toString()).group });
  };

  test("the list opens by date and the Kanban by status, with nothing in the URL", () => {
    expect(read("").group).toBe("due");
    expect(read("layout=kanban").group).toBe("status");
    expect(read("layout=kanban&group=due").group).toBe("due");
  });

  test("the date grouping picked on the Kanban stays in the URL, though it is the list's default", () => {
    const next = write("layout=kanban", { group: "due" });
    expect(read(next)).toMatchObject({ layout: "kanban", group: "due" });
  });

  test("switching layouts with no grouping picked leaves each layout on its own default", () => {
    const kanban = switchTo("", "kanban");
    expect(new URLSearchParams(kanban).has("group")).toBe(false);
    expect(read(kanban).group).toBe("status");
    expect(read(switchTo(kanban, "list")).group).toBe("due");
  });

  test("a grouping picked in the list goes along to the Kanban and back", () => {
    const list = write("", { group: "project" });
    const kanban = switchTo(list, "kanban");
    expect(read(kanban).group).toBe("project");
    expect(read(switchTo(kanban, "list")).group).toBe("project");
  });

  test("status picked in the list survives the Kanban, whose own default it is, and comes back", () => {
    const list = write("", { group: "status" });
    const kanban = switchTo(list, "kanban");
    expect(read(kanban).group).toBe("status");
    expect(read(switchTo(kanban, "list")).group).toBe("status");
  });

  test("the Display reads each layout against its own default grouping", () => {
    expect(displayDiffers(read("layout=kanban"), MY_TASKS_BOARD_DEFAULTS)).toBe(
      false,
    );
    expect(
      displayDiffers(read("layout=kanban&group=due"), MY_TASKS_BOARD_DEFAULTS),
    ).toBe(true);
    expect(displayDiffers(read(""), MY_TASKS_BOARD_DEFAULTS)).toBe(false);
    expect(displayDiffers(read("group=status"), MY_TASKS_BOARD_DEFAULTS)).toBe(
      true,
    );
  });

  test("a page without a Kanban default keeps its old rule: the default grouping is left out", () => {
    const next = writeBoardQuery(
      new URLSearchParams("group=status"),
      {
        ...parseBoardQuery(new URLSearchParams(""), PROJECT_BOARD_DEFAULTS),
        group: null,
      },
      PROJECT_BOARD_DEFAULTS,
    );
    expect(next.has("group")).toBe(false);
  });
});
