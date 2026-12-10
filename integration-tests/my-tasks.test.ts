import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import type { FilterNode } from "@/shared/filter-dsl";
import { openFilter, todayFilter, upcomingFilter } from "@/shared/view-filters";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool, toolData } from "./helpers/mcp";
import {
  api,
  createAgentFor,
  createHuman,
  createKeyByCookie,
  defaultAgentOf,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  type Counts,
  MINE,
  OPEN,
  pinClock,
  releaseClock,
  searchOk,
  type TodayView,
  titles,
  UNDATED_FILTER,
  type UpcomingView,
  view,
  viewOk,
} from "./helpers/search";
import {
  completeTask,
  createProject,
  createTask,
  inboxOf,
  listProjectTasks,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
  type Task,
} from "./helpers/tasks";

// NOTE: My tasks (fazer-ai/projects#84). Every test runs at 22:00 of Wednesday 2026-09-23 in São
// Paulo, already 01:00 of Thursday in UTC, the hour where a group read on the wrong calendar lands
// a task in the wrong day. Next 7 days is [Thursday 24, Thursday 1 Oct).
const NOW = "2026-09-23T22:00:00-03:00";

type DueGroup = "today" | "next7" | "later" | "noDate";
type MineTask = Task & {
  due: DueGroup;
  overdue: boolean;
  reason: "due" | "start" | null;
};
interface MineView {
  data: MineTask[];
  total: number;
  limit: number;
  offset: number;
  groups: Record<DueGroup, number>;
  meta: { resolved: Record<string, string>; tz: string };
}

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
    name: "Lucas",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  return {
    gabriel,
    lucas,
    me: gabriel.id.toString(),
    gabrielCookie,
    asGabriel: withCookie(gabrielCookie),
    asLucas: withCookie(await sessionCookieFor(lucas)),
  };
}

const byTitle = (data: MineTask[]) =>
  Object.fromEntries(data.map((task) => [task.title, task.due]));
const overdueTitles = (data: MineTask[]) =>
  data.filter((task) => task.overdue).map((task) => task.title);

// NOTE: One of every kind of task the view has to tell apart: each due group and its edges, a task
// with only a start date, one an agent of mine created, and the ones that are not mine or not open.
async function fixture() {
  const ctx = await people();
  const { me, lucas, asGabriel, asLucas, gabriel } = ctx;
  const inProgress = await statusNamed(asGabriel, "Em progresso");
  const canceled = await statusNamed(asGabriel, "Cancelado");
  const ops = await createProject(asGabriel, { title: "Operação" });
  const site = await createProject(asGabriel, { title: "Site" });
  const mine = { assigneeIds: [me] };
  const inOps = { projectId: ops.id, ...mine };
  await createTask(asGabriel, {
    ...inOps,
    title: "atrasada",
    dueAt: "2026-09-22",
  });
  // NOTE: the two edges, exactly at the instants the groups start: the first millisecond of today
  // is today's, and the first of tomorrow + 7 days is later's.
  await createTask(asGabriel, {
    ...inOps,
    title: "vence 00:00 de hoje",
    dueAt: "2026-09-23T00:00:00-03:00",
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "vence 00:00 do dia 1",
    dueAt: "2026-10-01T00:00:00-03:00",
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "vence 20:00",
    dueAt: "2026-09-23T20:00:00-03:00",
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "vence 23:30",
    dueAt: "2026-09-23T23:30:00-03:00",
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "só com início hoje",
    startAt: "2026-09-23",
  });
  await createTask(asGabriel, {
    projectId: site.id,
    ...mine,
    title: "vence amanhã, em andamento",
    dueAt: "2026-09-24",
    statusId: inProgress.id,
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "vence dia 30",
    dueAt: "2026-09-30T23:59:00-03:00",
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "vence dia 1",
    dueAt: "2026-10-01",
  });
  await createTask(asGabriel, { ...inOps, title: "sem data" });
  await createTask(asGabriel, {
    projectId: site.id,
    title: "criada por mim sem responsável",
  });
  const agent = await defaultAgentOf(gabriel.id);
  const agentKey = await createKeyByCookie(
    ctx.gabrielCookie,
    { name: "claude", scopes: ["read", "write"] },
    agent.id,
  );
  await createTask(withBearer(agentKey.token), {
    projectId: site.id,
    title: "criada pelo meu agente",
    dueAt: "2026-09-25",
  });
  await createTask(asGabriel, {
    ...inOps,
    title: "atribuída ao lucas",
    assigneeIds: [lucas.id.toString()],
    dueAt: "2026-09-24",
  });
  const done = await createTask(asGabriel, {
    ...inOps,
    title: "concluída",
    dueAt: "2026-09-22",
  });
  await okJson(await completeTask(asGabriel, done.id));
  await createTask(asGabriel, {
    ...inOps,
    title: "cancelada",
    statusId: canceled.id,
  });
  const shared = await createProject(asLucas, { title: "Do Lucas" });
  await createTask(asLucas, {
    projectId: shared.id,
    title: "do lucas para mim",
    assigneeIds: [me],
  });
  const secret = await createProject(asLucas, {
    title: "Privado do Lucas",
    isPrivate: true,
  });
  await createTask(asLucas, {
    projectId: secret.id,
    title: "invisível para mim",
    assigneeIds: [me],
    dueAt: "2026-09-22",
  });
  return { ...ctx, ops, site, agentToken: agentKey.token };
}

// NOTE: fazer-ai/projects#220. The overdue task is in Today, marked `overdue`.
const EXPECTED_GROUPS: Record<string, DueGroup> = {
  atrasada: "today",
  "vence 00:00 de hoje": "today",
  "vence 00:00 do dia 1": "later",
  "vence 20:00": "today",
  "vence 23:30": "today",
  // NOTE: fazer-ai/projects#209. Started today with no due date: Today, the Today view's rule.
  "só com início hoje": "today",
  "vence amanhã, em andamento": "next7",
  "vence dia 30": "next7",
  "vence dia 1": "later",
  "sem data": "noDate",
  "criada por mim sem responsável": "noDate",
  "criada pelo meu agente": "next7",
  "do lucas para mim": "noDate",
};

describeIntegration("My tasks", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  test("lists exactly my open tasks in any project I see, my agents' included, each in its due group in my time zone", async () => {
    const { asGabriel } = await fixture();

    const mine = await viewOk<MineView>(asGabriel, "mine");
    expect(byTitle(mine.data)).toEqual(EXPECTED_GROUPS);
    expect(mine.total).toBe(Object.keys(EXPECTED_GROUPS).length);
    expect(mine.groups).toEqual({
      today: 5,
      next7: 3,
      later: 2,
      noDate: 3,
    });
    expect(overdueTitles(mine.data)).toEqual(["atrasada"]);
    expect(mine.meta.tz).toBe("America/Sao_Paulo");
    expect(mine.meta.resolved.today).toBe("2026-09-23T00:00:00-03:00");
    expect(mine.meta.resolved.tomorrow).toBe("2026-09-24T00:00:00-03:00");
    expect(mine.meta.resolved["tomorrow+7d"]).toBe("2026-10-01T00:00:00-03:00");

    // NOTE: The default order is by due date (dateless last), so the groups read top to bottom,
    // except a task that is Today because it started (fazer-ai/projects#209): it keeps its due
    // date's place in the order. `due` is what says its group.
    const order: DueGroup[] = ["today", "next7", "later", "noDate"];
    const tomorrow = Date.parse(mine.meta.resolved.tomorrow as string);
    const byStart = (task: MineView["data"][number]) =>
      task.due === "today" &&
      (task.dueAt === null || Date.parse(task.dueAt) >= tomorrow);
    const ranks = mine.data
      .filter((task) => !byStart(task))
      .map((task) => order.indexOf(task.due));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(mine.data.filter(byStart).map((task) => task.title)).toEqual([
      "só com início hoje",
    ]);

    // NOTE: The list is the DSL filter of My tasks, so a search with it is the same set.
    const searched = await searchOk(asGabriel, {
      filter: { and: [OPEN, MINE] },
      limit: 200,
    });
    expect(titles(searched.data)).toEqual(titles(mine.data));
  });

  test("in UTC the same instant is another day: 20:00 in São Paulo is overdue there, 23:30 is still today, both in Today", async () => {
    const { asGabriel } = await fixture();
    const utc = await viewOk<MineView>(asGabriel, "mine", "?tz=UTC");
    expect(utc.meta.tz).toBe("UTC");
    expect(utc.meta.resolved.today).toBe("2026-09-24T00:00:00+00:00");
    const groups = byTitle(utc.data);
    expect(groups["vence 20:00"]).toBe("today");
    expect(groups["vence 23:30"]).toBe("today");
    expect(groups["vence amanhã, em andamento"]).toBe("today");
    expect(groups["vence 00:00 de hoje"]).toBe("today");
    expect(overdueTitles(utc.data).sort()).toEqual([
      "atrasada",
      "vence 00:00 de hoje",
      "vence 20:00",
    ]);
    expect(utc.groups.today).toBe(6);
    const counts = await viewOk<Counts>(asGabriel, "counts", "?tz=UTC");
    expect(counts).toMatchObject({ overdue: 3, today: 3, todayTotal: 6 });
  });

  test("the mine and noDate counters are the list's total and its noDate group, and every group's count is its tasks", async () => {
    const { asGabriel } = await fixture();
    const counts = await viewOk<Counts & { mine: number; noDate: number }>(
      asGabriel,
      "counts",
    );
    const mine = await viewOk<MineView>(asGabriel, "mine");
    expect(counts.mine).toBe(mine.total);
    expect(counts.noDate).toBe(mine.groups.noDate);
    for (const group of Object.keys(mine.groups) as DueGroup[]) {
      expect(mine.data.filter((task) => task.due === group)).toHaveLength(
        mine.groups[group],
      );
    }
    const utcCounts = await viewOk<Counts & { mine: number; noDate: number }>(
      asGabriel,
      "counts",
      "?tz=UTC",
    );
    expect(utcCounts.mine).toBe(mine.total);
    expect(byTitle(mine.data)["só com início hoje"]).toBe("today");
  });

  // NOTE: fazer-ai/projects#255. My tasks' tab title reads its number with the board's search, so
  // the counters take the same `filter` and answer the narrowed lists' sizes.
  test("filter narrows every counter as it narrows the lists, and a search that finds nothing counts 0", async () => {
    const { asGabriel } = await fixture();
    const search = (value: string) =>
      encodeURIComponent(
        JSON.stringify({ field: "text", op: "contains", value }),
      );
    const narrowed = await viewOk<
      Counts & { mine: number; upcoming: number; noDate: number }
    >(asGabriel, "counts", `?filter=${search("vence")}`);
    const mine = await viewOk<MineView>(
      asGabriel,
      "mine",
      `?filter=${search("vence")}`,
    );
    const today = await viewOk<{ counts: { todayTotal: number } }>(
      asGabriel,
      "mine/today",
      `?filter=${search("vence")}`,
    );
    const upcoming = await viewOk<{ total: number }>(
      asGabriel,
      "mine/upcoming",
      `?filter=${search("vence")}&limit=200`,
    );
    expect(narrowed.mine).toBe(mine.total);
    expect(narrowed.noDate).toBe(mine.groups.noDate);
    expect(narrowed.todayTotal).toBe(today.counts.todayTotal);
    expect(narrowed.upcoming).toBe(upcoming.total);
    // NOTE: narrowed, not the totals.
    const whole = await viewOk<Counts & { mine: number }>(asGabriel, "counts");
    expect(narrowed.mine).toBeLessThan(whole.mine);
    expect(narrowed.mine).toBeGreaterThan(0);

    const nothing = await viewOk<Record<string, number>>(
      asGabriel,
      "counts",
      `?filter=${search("nada disso existe")}`,
    );
    expect(Object.values(nothing).every((n) => n === 0)).toBe(true);

    const bad = await view(
      asGabriel,
      "counts",
      `?filter=${encodeURIComponent('{"field":"nope"}')}`,
    );
    expect(bad.status).toBe(422);
  });

  test("filter narrows the list and its groups, sort orders it, and a filter that cannot be read is a 422 at /filter", async () => {
    const { asGabriel, site } = await fixture();
    const filter = encodeURIComponent(
      JSON.stringify({ field: "project", op: "eq", value: site.id }),
    );
    const narrowed = await viewOk<MineView>(
      asGabriel,
      "mine",
      `?filter=${filter}&sort=title`,
    );
    expect(narrowed.data.map((task) => task.title)).toEqual([
      "criada pelo meu agente",
      "criada por mim sem responsável",
      "vence amanhã, em andamento",
    ]);
    expect(narrowed.groups).toEqual({
      today: 0,
      next7: 2,
      later: 0,
      noDate: 1,
    });
    const paged = await viewOk<MineView>(
      asGabriel,
      "mine",
      "?limit=2&offset=1",
    );
    expect(paged.data).toHaveLength(2);
    expect(paged.total).toBe(Object.keys(EXPECTED_GROUPS).length);

    const bad = await view(
      asGabriel,
      "mine",
      `?filter=${encodeURIComponent('{"field":"nope"}')}`,
    );
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { path: string }).path).toStartWith(
      "/filter",
    );
  });

  test("the Today and Next 7 days scopes, with no filter and no sort, answer exactly GET /views/today and GET /views/upcoming", async () => {
    const { asGabriel } = await fixture();
    for (const query of ["", "?tz=UTC"]) {
      expect(await viewOk(asGabriel, "mine/today", query)).toEqual(
        await viewOk(asGabriel, "today", query),
      );
      expect(await viewOk(asGabriel, "mine/upcoming", query)).toEqual(
        await viewOk(asGabriel, "upcoming", query),
      );
    }
    // NOTE: what the web sends opened as it opens: the scope's own rule and "open" as the filter
    // (what "Save as view" keeps), and no sort. The same tasks, buckets, days and order.
    // `flat=true` adds only `order`, the ids in the view's order across its buckets or days.
    const asTheWebSends = (view: FilterNode) =>
      `?filter=${encodeURIComponent(JSON.stringify({ and: [view, openFilter()] }))}&flat=true`;
    const { order: todayOrder, ...today } = await viewOk<{ order: string[] }>(
      asGabriel,
      "mine/today",
      asTheWebSends(todayFilter()),
    );
    expect(today).toEqual(await viewOk(asGabriel, "today"));
    expect(todayOrder).toHaveLength(6);
    const { order: upcomingOrder, ...upcoming } = await viewOk<{
      order: string[];
    }>(asGabriel, "mine/upcoming", asTheWebSends(upcomingFilter()));
    expect(upcoming).toEqual(await viewOk(asGabriel, "upcoming"));
    expect(upcomingOrder).toHaveLength(3);
  });

  test("flat=true orders every listed task across Today's buckets and the days of Next 7 days by the sort, or the view's order, as the database compares them", async () => {
    const { asGabriel, ops, me } = await fixture();
    const inOps = { projectId: ops.id, assigneeIds: [me] };
    // NOTE: the review's example: an overdue "Zulu" and a today "Alpha" in the same project.
    await createTask(asGabriel, {
      ...inOps,
      title: "Zulu",
      dueAt: "2026-09-20",
    });
    await createTask(asGabriel, {
      ...inOps,
      title: "Alpha",
      dueAt: "2026-09-23",
    });
    await createTask(asGabriel, {
      ...inOps,
      title: "zeta",
      dueAt: "2026-09-26",
    });
    await createTask(asGabriel, {
      ...inOps,
      title: "alfa",
      dueAt: "2026-09-28",
    });
    interface Flat {
      order: string[];
      overdue?: Task[];
      today?: Task[];
      inProgress?: Task[];
      days?: Array<{ tasks: Task[] }>;
    }
    const titleOf = (view: Flat) => {
      const tasks = [
        ...(view.overdue ?? []),
        ...(view.today ?? []),
        ...(view.inProgress ?? []),
        ...(view.days ?? []).flatMap((day) => day.tasks),
      ];
      const byId = new Map(tasks.map((task) => [task.id, task.title]));
      return view.order.map((id) => byId.get(id));
    };
    const filter = encodeURIComponent(
      JSON.stringify({ field: "project", op: "eq", value: ops.id }),
    );
    const today = await viewOk<Flat>(
      asGabriel,
      "mine/today",
      `?filter=${filter}&sort=title&flat=true`,
    );
    const titles = titleOf(today);
    expect(titles.indexOf("Alpha")).toBeLessThan(titles.indexOf("Zulu"));
    // NOTE: the buckets themselves keep their own order, the flat order is beside them.
    expect(today.overdue?.map((task) => task.title)).toContain("Zulu");
    const searched = await searchOk(asGabriel, {
      filter: {
        and: [todayFilter(), { field: "project", op: "eq", value: ops.id }],
      },
      sort: [{ field: "title", dir: "asc" }],
      limit: 200,
    });
    expect(titles).toEqual(searched.data.map((task) => task.title));

    const upcoming = await viewOk<Flat>(
      asGabriel,
      "mine/upcoming",
      `?filter=${filter}&sort=title&flat=true`,
    );
    const upcomingTitles = titleOf(upcoming);
    expect(upcomingTitles.indexOf("alfa")).toBeLessThan(
      upcomingTitles.indexOf("zeta"),
    );
    // NOTE: with no sort, the view's order: due date first.
    const byDue = titleOf(
      await viewOk<Flat>(
        asGabriel,
        "mine/upcoming",
        `?filter=${filter}&flat=true`,
      ),
    );
    expect(byDue.indexOf("zeta")).toBeLessThan(byDue.indexOf("alfa"));
  });

  test("a page of the Today and Next 7 days scopes: page after page gives the whole view, in order, each task under its bucket or day", async () => {
    // NOTE: fazer-ai/projects#106. Without a page a bucket stops at 200 and the days at 500; with
    // one, a client reads up to `total`. Pages of 2 here, over the fixture's tasks.
    const { asGabriel, ops } = await fixture();
    interface Paged {
      order: string[];
      total?: number;
      limit?: number;
      offset?: number;
      counts?: Record<string, number>;
      overdue?: Task[];
      today?: Task[];
      inProgress?: Task[];
      days?: Array<{ date: string; tasks: Task[] }>;
    }
    const membership = (view: Paged) =>
      [
        ...(["overdue", "today", "inProgress"] as const).flatMap((bucket) =>
          (view[bucket] ?? []).map((task) => `${bucket}:${task.id}`),
        ),
        ...(view.days ?? []).flatMap((day) =>
          day.tasks.map((task) => `${day.date}:${task.id}`),
        ),
      ].sort();
    // NOTE: and narrowed, which the page must narrow too: the ops project's tasks, by title.
    const narrowed = `&filter=${encodeURIComponent(
      JSON.stringify({ field: "project", op: "eq", value: ops.id }),
    )}&sort=-title`;
    for (const [scope, query] of [
      ["mine/today", ""],
      ["mine/upcoming", ""],
      ["mine/today", narrowed],
    ] as const) {
      const whole = await viewOk<Paged>(asGabriel, scope, `?flat=true${query}`);
      // NOTE: Today's page holds Today (`todayTotal`) and In progress.
      const total =
        whole.total ??
        (whole.counts?.todayTotal ?? 0) + (whole.counts?.inProgress ?? 0);
      expect(total).toBeGreaterThan(2);
      const pages: Paged[] = [];
      for (let offset = 0; offset < total; offset += 2)
        pages.push(
          await viewOk<Paged>(
            asGabriel,
            scope,
            `?flat=true&limit=2&offset=${offset}${query}`,
          ),
        );
      expect(pages.map((page) => [page.limit, page.offset])).toEqual(
        pages.map((_, index) => [2, index * 2]),
      );
      expect(pages.every((page) => page.total === total)).toBe(true);
      expect(pages.flatMap((page) => page.order)).toEqual(whole.order);
      expect(pages.flatMap(membership).sort()).toEqual(membership(whole));
    }
    // NOTE: the page size is the API's: up to 200.
    expect((await view(asGabriel, "mine/today", "?limit=201")).status).toBe(
      422,
    );
  });

  test("the Today scope narrows its three buckets and their counts by the filter and orders inside them by the sort", async () => {
    const { asGabriel, ops, site } = await fixture();
    type Bucketed = Task & { reason: "due" | "start" | "status" };
    interface Today {
      overdue: Bucketed[];
      today: Bucketed[];
      inProgress: Bucketed[];
      counts: {
        overdue: number;
        today: number;
        todayTotal: number;
        inProgress: number;
        awaitingReview: number;
        waiting: number;
      };
    }
    const inProject = (id: string) =>
      encodeURIComponent(
        JSON.stringify({ field: "project", op: "eq", value: id }),
      );
    const inOps = await viewOk<Today>(
      asGabriel,
      "mine/today",
      `?filter=${inProject(ops.id)}&sort=-title`,
    );
    expect(inOps.overdue.map((task) => task.title)).toEqual(["atrasada"]);
    expect(inOps.today.map((task) => [task.title, task.reason])).toEqual([
      ["vence 23:30", "due"],
      ["vence 20:00", "due"],
      ["vence 00:00 de hoje", "due"],
      ["só com início hoje", "start"],
    ]);
    expect(inOps.inProgress).toEqual([]);
    expect(inOps.counts).toEqual({
      overdue: 1,
      today: 4,
      todayTotal: 5,
      inProgress: 0,
      awaitingReview: 0,
      waiting: 0,
    });

    const inSite = await viewOk<Today>(
      asGabriel,
      "mine/today",
      `?filter=${inProject(site.id)}`,
    );
    expect(inSite.counts).toEqual({
      overdue: 0,
      today: 0,
      todayTotal: 0,
      inProgress: 1,
      awaitingReview: 0,
      waiting: 0,
    });
    expect(inSite.inProgress.map((task) => task.reason)).toEqual(["status"]);

    const bad = await view(
      asGabriel,
      "mine/today",
      `?filter=${encodeURIComponent('{"field":"nope"}')}`,
    );
    expect(bad.status).toBe(422);
  });

  test("the Next 7 days scope keeps its seven days and narrows what is under them by the filter", async () => {
    const { asGabriel, site, me } = await fixture();
    interface Upcoming {
      days: Array<{ date: string; tasks: Array<Task & { reason: string }> }>;
      total: number;
    }
    const filter = encodeURIComponent(
      JSON.stringify({ field: "project", op: "eq", value: site.id }),
    );
    const narrowed = await viewOk<Upcoming>(
      asGabriel,
      "mine/upcoming",
      `?filter=${filter}&sort=title`,
    );
    expect(narrowed.days.map((day) => day.date)).toEqual([
      "2026-09-24",
      "2026-09-25",
      "2026-09-26",
      "2026-09-27",
      "2026-09-28",
      "2026-09-29",
      "2026-09-30",
    ]);
    expect(
      narrowed.days.flatMap((day) =>
        day.tasks.map((task) => [day.date, task.title, task.reason]),
      ),
    ).toEqual([
      ["2026-09-24", "vence amanhã, em andamento", "due"],
      ["2026-09-25", "criada pelo meu agente", "due"],
    ]);
    expect(narrowed.total).toBe(2);

    // NOTE: inside a day the tasks go by their date, or by the sort when there is one.
    const mine = { projectId: site.id, assigneeIds: [me] };
    await createTask(asGabriel, {
      ...mine,
      title: "b de manhã",
      dueAt: "2026-09-27T09:00:00-03:00",
    });
    await createTask(asGabriel, {
      ...mine,
      title: "a de tarde",
      dueAt: "2026-09-27T18:00:00-03:00",
    });
    // NOTE: under Sunday by its start, which is earlier than both, though it is due after them: the
    // day's order is not the due date's (Codex r1 on #107).
    await createTask(asGabriel, {
      ...mine,
      title: "c começa cedo",
      startAt: "2026-09-27T07:00:00-03:00",
      dueAt: "2026-09-29T12:00:00-03:00",
    });
    const sunday = async (query: string) =>
      (await viewOk<Upcoming>(asGabriel, "mine/upcoming", query)).days
        .find((day) => day.date === "2026-09-27")
        ?.tasks.map((task) => task.title);
    expect(await sunday(`?filter=${filter}`)).toEqual([
      "c começa cedo",
      "b de manhã",
      "a de tarde",
    ]);
    expect(await sunday(`?filter=${filter}&sort=title`)).toEqual([
      "a de tarde",
      "b de manhã",
      "c começa cedo",
    ]);
  });

  // NOTE: fazer-ai/projects#229. "Inbox" names the notifications only: the undated view that
  // My tasks replaced is gone, its route, its tool and its counter, and the same tasks are still
  // one search away (the undated filter in docs/api.md).
  test("the undated view is gone: no route, no tool, no counter, and the search still finds its tasks", async () => {
    const { asGabriel, agentToken } = await fixture();
    const res = await api("/api/v1/views/inbox", { headers: asGabriel });
    expect(res.status).toBe(404);
    const tool = await callTool(agentToken, "views_inbox", {});
    expect(tool.isError).toBe(true);
    const counts = await viewOk<Record<string, number>>(asGabriel, "counts");
    expect(Object.keys(counts)).not.toContain("inbox");
    const mcpCounts = await toolData<Record<string, number>>(
      agentToken,
      "views_counts",
      {},
    );
    expect(Object.keys(mcpCounts)).not.toContain("inbox");
    const searched = await searchOk(asGabriel, { filter: UNDATED_FILTER });
    expect(titles(searched.data)).toEqual([
      "criada por mim sem responsável",
      "do lucas para mim",
      "sem data",
    ]);
  });

  test("views_mine answers what GET /views/mine answers, and views_counts carries mine and noDate", async () => {
    const { asGabriel, agentToken } = await fixture();
    const rest = await viewOk<MineView>(asGabriel, "mine");
    const tool = await toolData<MineView>(agentToken, "views_mine", {});
    expect(tool).toEqual(compactTasksIn(rest));
    const counts = await toolData<Counts & { mine: number; noDate: number }>(
      agentToken,
      "views_counts",
      {},
    );
    expect(counts.mine).toBe(rest.total);
    expect(counts.noDate).toBe(rest.groups.noDate);
    const byText = { field: "text", op: "contains", value: "agente" };
    const narrowedRest = await viewOk<MineView>(
      asGabriel,
      "mine",
      `?filter=${encodeURIComponent(JSON.stringify(byText))}`,
    );
    const narrowedTool = await toolData<MineView>(agentToken, "views_mine", {
      filter: byText,
    });
    expect(narrowedTool).toEqual(compactTasksIn(narrowedRest));
    expect(narrowedTool.data.map((task) => task.title)).toEqual([
      "criada pelo meu agente",
    ]);
  });

  // NOTE: fazer-ai/projects#230. views_upcoming takes days up to 60; the counter takes the same days,
  // so it is the size of the list asked with them, and nothing else moves with it.
  test("the upcoming counter takes days as views_upcoming does, through REST and MCP, and changes nothing else", async () => {
    const { asGabriel, agentToken } = await fixture();
    type All = Counts & { upcoming: number; mine: number; noDate: number };
    const week = await viewOk<All>(asGabriel, "counts");
    const weekList = await viewOk<{ total: number }>(asGabriel, "upcoming");
    expect(week.upcoming).toBe(weekList.total);
    expect(await viewOk<All>(asGabriel, "counts", "?days=7")).toEqual(week);

    const fortnight = await viewOk<All>(asGabriel, "counts", "?days=14");
    const fortnightList = await viewOk<{ total: number }>(
      asGabriel,
      "upcoming",
      "?days=14",
    );
    expect(fortnight.upcoming).toBe(fortnightList.total);
    // NOTE: the fixture has tasks past the first week, so the windows differ.
    expect(fortnight.upcoming).toBeGreaterThan(week.upcoming);
    expect({ ...fortnight, upcoming: week.upcoming }).toEqual(week);

    const tool = await toolData<All>(agentToken, "views_counts", { days: 14 });
    expect(tool.upcoming).toBe(fortnight.upcoming);
    const toolList = await toolData<{ total: number }>(
      agentToken,
      "views_upcoming",
      { days: 14 },
    );
    expect(tool.upcoming).toBe(toolList.total);
    expect((await toolData<All>(agentToken, "views_counts", {})).upcoming).toBe(
      week.upcoming,
    );

    // NOTE: refused out of range exactly where views_upcoming refuses.
    for (const days of ["0", "61", "1.5"]) {
      expect((await view(asGabriel, "counts", `?days=${days}`)).status).toBe(
        (await view(asGabriel, "upcoming", `?days=${days}`)).status,
      );
      expect((await view(asGabriel, "counts", `?days=${days}`)).status).toBe(
        422,
      );
    }
    expect((await viewOk<All>(asGabriel, "counts", "?days=60")).upcoming).toBe(
      (await viewOk<{ total: number }>(asGabriel, "upcoming", "?days=60"))
        .total,
    );
    for (const days of [0, 61]) {
      const refused = await callTool(agentToken, "views_counts", { days });
      const listRefused = await callTool(agentToken, "views_upcoming", {
        days,
      });
      expect(refused.isError).toBe(true);
      expect(listRefused.isError).toBe(true);
    }
  });

  test("the personal project is called Pessoal, and a task with no project lands there from the web, REST, MCP and an agent", async () => {
    const { gabriel, gabrielCookie, asGabriel } = await people();
    const personal = await inboxOf(asGabriel);
    const row = await prisma.project.findUniqueOrThrow({
      where: { id: BigInt(personal) },
    });
    expect(row.title).toBe("Pessoal");
    expect(row.kind).toBe("PERSONAL");
    expect(row.isPrivate).toBe(true);

    const web = await createTask(asGabriel, { title: "da captura" });
    expect(web.project).toEqual({
      id: personal,
      title: "Pessoal",
      kind: "PERSONAL",
    });

    const extra = await createAgentFor(gabriel.id, { handle: "ops-bot" });
    const key = await createKeyByCookie(
      gabrielCookie,
      { name: "bot", scopes: ["read", "write"] },
      extra.id,
    );
    const viaAgent = await createTask(withBearer(key.token), {
      title: "do agente",
    });
    expect(viaAgent.project).toEqual({
      id: personal,
      title: "Pessoal",
      kind: "PERSONAL",
    });

    const viaMcp = await toolData<{ created: Task }>(key.token, "task_create", {
      title: "pelo mcp",
      idempotencyKey: "k-84",
    });
    expect(viaMcp.created.project).toEqual({
      id: personal,
      title: "Pessoal",
      kind: "PERSONAL",
    });
  });

  // NOTE: fazer-ai/projects#209. One "today" for My tasks, the Today view and the counters: a task
  // started yesterday and due in three days is today in all of them, one due today too, and one
  // starting tomorrow in none.
  test("started yesterday and due in three days is Today in My tasks and in the Today view, and starting tomorrow is not", async () => {
    const { me, asGabriel } = await people();
    const ops = await createProject(asGabriel, { title: "Operação" });
    const base = { projectId: ops.id, assigneeIds: [me] };
    await createTask(asGabriel, {
      ...base,
      title: "começou ontem, vence em três dias",
      startAt: "2026-09-22",
      dueAt: "2026-09-26",
    });
    await createTask(asGabriel, {
      ...base,
      title: "vence hoje",
      dueAt: "2026-09-23",
    });
    await createTask(asGabriel, {
      ...base,
      title: "começa amanhã, vence em três dias",
      startAt: "2026-09-24",
      dueAt: "2026-09-26",
    });

    const mine = await viewOk<MineView>(asGabriel, "mine");
    expect(byTitle(mine.data)).toEqual({
      "começou ontem, vence em três dias": "today",
      "vence hoje": "today",
      "começa amanhã, vence em três dias": "next7",
    });
    const today = await viewOk<TodayView>(asGabriel, "today");
    expect(titles(today.today)).toEqual([
      "começou ontem, vence em três dias",
      "vence hoje",
    ]);
    expect(mine.groups.today).toBe(today.counts.todayTotal);
    const counts = await viewOk<Counts>(asGabriel, "counts");
    expect(counts.todayTotal).toBe(mine.groups.today);
    // NOTE: the scope My tasks opens on Today answers the same tasks.
    const scoped = await viewOk<TodayView>(asGabriel, "mine/today");
    expect(titles(scoped.today)).toEqual(titles(today.today));
  });

  // NOTE: fazer-ai/projects#220. One number for Today, everywhere: 2 overdue, 2 due today and 1
  // started earlier and due later are 5 in `todayTotal` (REST and MCP), My tasks' today group, the
  // Today view; the 3 in progress with no date are their own 3 and never in it. A
  // done task and someone else's never count, and the day's edges are the caller's zone's.
  test("Today is one number: overdue + today, the same 5 in the counters, My tasks, the Today view and MCP, with In progress apart", async () => {
    const { me, gabriel, lucas, asGabriel, gabrielCookie } = await people();
    const inProgress = await statusNamed(asGabriel, "Em progresso");
    const ops = await createProject(asGabriel, { title: "Operação" });
    const base = { projectId: ops.id, assigneeIds: [me] };
    for (const task of [
      { title: "atrasada há dias", dueAt: "2026-09-20" },
      // NOTE: the last minute of yesterday in São Paulo: overdue.
      { title: "venceu ontem 23:59", dueAt: "2026-09-22T23:59:00-03:00" },
      { title: "vence hoje", dueAt: "2026-09-23" },
      // NOTE: the last minute of today in São Paulo: today.
      { title: "vence hoje 23:59", dueAt: "2026-09-23T23:59:00-03:00" },
      {
        title: "começou ontem, vence semana que vem",
        startAt: "2026-09-22",
        dueAt: "2026-09-29",
      },
      // NOTE: the first minute of tomorrow in São Paulo: not today.
      { title: "vence amanhã 00:00", dueAt: "2026-09-24T00:00:00-03:00" },
      ...["um", "dois", "três"].map((n) => ({
        title: `em andamento ${n}`,
        statusId: inProgress.id,
      })),
    ]) {
      await createTask(asGabriel, { ...base, ...task });
    }
    const done = await createTask(asGabriel, {
      ...base,
      title: "concluída atrasada",
      dueAt: "2026-09-21",
    });
    await okJson(await completeTask(asGabriel, done.id));
    await createTask(asGabriel, {
      projectId: ops.id,
      title: "do lucas, hoje",
      assigneeIds: [lucas.id.toString()],
      dueAt: "2026-09-23",
    });
    const TODAY = [
      "atrasada há dias",
      "venceu ontem 23:59",
      "vence hoje",
      "vence hoje 23:59",
      "começou ontem, vence semana que vem",
    ];

    const counts = await viewOk<Counts>(asGabriel, "counts");
    expect(counts).toMatchObject({
      overdue: 2,
      today: 3,
      todayTotal: 5,
      inProgress: 3,
    });
    const mine = await viewOk<MineView>(asGabriel, "mine");
    expect(mine.groups.today).toBe(5);
    expect(
      titles(mine.data.filter((task) => task.due === "today")).sort(),
    ).toEqual([...TODAY].sort());
    expect(overdueTitles(mine.data).sort()).toEqual([
      "atrasada há dias",
      "venceu ontem 23:59",
    ]);
    // NOTE: in progress by the status alone, with no date: My tasks' noDate, never Today.
    expect(mine.groups.noDate).toBe(3);
    const today = await viewOk<TodayView>(asGabriel, "today");
    expect(today.counts).toEqual({
      overdue: 2,
      today: 3,
      todayTotal: 5,
      inProgress: 3,
      awaitingReview: 0,
      waiting: 0,
    });
    expect([...titles(today.overdue), ...titles(today.today)].sort()).toEqual(
      [...TODAY].sort(),
    );
    expect(titles(today.inProgress)).toHaveLength(3);

    const agent = await defaultAgentOf(gabriel.id);
    const key = await createKeyByCookie(
      gabrielCookie,
      { name: "claude", scopes: ["read"] },
      agent.id,
    );
    const toolCounts = await toolData<Counts>(key.token, "views_counts", {});
    expect(toolCounts.todayTotal).toBe(5);
    expect(toolCounts.inProgress).toBe(3);
    const toolToday = await toolData<TodayView>(key.token, "views_today", {});
    expect(toolToday.counts.todayTotal).toBe(5);

    // NOTE: in UTC it is already the 24th: "vence amanhã 00:00" (03:00 UTC) is today there too.
    const utc = await viewOk<Counts>(asGabriel, "counts", "?tz=UTC");
    expect(utc.todayTotal).toBe(6);
    expect(utc.overdue + utc.today).toBe(utc.todayTotal);
    const utcMine = await viewOk<MineView>(asGabriel, "mine", "?tz=UTC");
    expect(utcMine.groups.today).toBe(utc.todayTotal);
  });

  // NOTE: fazer-ai/projects#216. A task is in one of Overdue, Today and Next 7 days only: the 7-day
  // view, its counter and My tasks' next7 group are the same set.
  test("Next 7 days is the same set in the view, its counter and My tasks, and leaves out what is overdue or Today", async () => {
    const { me, asGabriel } = await people();
    const ops = await createProject(asGabriel, { title: "Operação" });
    const base = { projectId: ops.id, assigneeIds: [me] };
    for (const task of [
      {
        title: "começou ontem, vence domingo",
        startAt: "2026-09-22",
        dueAt: "2026-09-27",
      },
      {
        title: "começa amanhã, vence domingo",
        startAt: "2026-09-24",
        dueAt: "2026-09-27",
      },
      {
        title: "começa sexta, vence mês que vem",
        startAt: "2026-09-25",
        dueAt: "2026-10-20",
      },
      { title: "começa sexta, sem prazo", startAt: "2026-09-25" },
      {
        title: "venceu ontem, começa sexta",
        startAt: "2026-09-25",
        dueAt: "2026-09-22",
      },
      { title: "vence mês que vem", dueAt: "2026-10-20" },
    ]) {
      await createTask(asGabriel, { ...base, ...task });
    }

    const mine = await viewOk<MineView>(asGabriel, "mine");
    expect(byTitle(mine.data)).toEqual({
      "começou ontem, vence domingo": "today",
      "começa amanhã, vence domingo": "next7",
      "começa sexta, vence mês que vem": "next7",
      "começa sexta, sem prazo": "next7",
      "venceu ontem, começa sexta": "today",
      "vence mês que vem": "later",
    });
    const upcoming = await viewOk<UpcomingView>(asGabriel, "upcoming");
    const inWeek = upcoming.days.flatMap((day) => day.tasks);
    expect(titles(inWeek)).toEqual(
      titles(mine.data.filter((task) => task.due === "next7")),
    );
    const counts = await viewOk<Counts>(asGabriel, "counts");
    expect(counts.upcoming).toBe(mine.groups.next7);
    expect(upcoming.total).toBe(mine.groups.next7);
    const scoped = await viewOk<UpcomingView>(asGabriel, "mine/upcoming");
    expect(titles(scoped.days.flatMap((day) => day.tasks))).toEqual(
      titles(inWeek),
    );
  });

  // NOTE: fazer-ai/projects#222. Each task of My tasks says which of its dates put it in its group,
  // the one Today and Next 7 days give it, so the "All" tab shows that date and "Postpone" moves it.
  test("each task carries the reason for its group, the same in REST, MCP, the Today view and Next 7 days", async () => {
    const { me, gabrielCookie, gabriel, asGabriel } = await people();
    const ops = await createProject(asGabriel, { title: "Operação" });
    const base = { projectId: ops.id, assigneeIds: [me] };
    for (const task of [
      {
        title: "começou ontem, vence em três semanas",
        startAt: "2026-09-22",
        dueAt: "2026-10-14",
      },
      {
        title: "começa em três dias, vence em três semanas",
        startAt: "2026-09-26",
        dueAt: "2026-10-14",
      },
      { title: "vence hoje", dueAt: "2026-09-23" },
      { title: "atrasada", dueAt: "2026-09-21" },
      {
        title: "começou antes, atrasada",
        startAt: "2026-09-10",
        dueAt: "2026-09-21",
      },
      {
        title: "vence sexta, começa domingo",
        startAt: "2026-09-27",
        dueAt: "2026-09-25",
      },
      { title: "vence mês que vem", dueAt: "2026-10-20" },
      { title: "sem data" },
    ]) {
      await createTask(asGabriel, { ...base, ...task });
    }

    const mine = await viewOk<MineView>(asGabriel, "mine");
    const reasons = Object.fromEntries(
      mine.data.map((task) => [task.title, [task.due, task.reason]]),
    );
    expect(reasons).toEqual({
      "começou ontem, vence em três semanas": ["today", "start"],
      "começa em três dias, vence em três semanas": ["next7", "start"],
      "vence hoje": ["today", "due"],
      atrasada: ["today", "due"],
      "começou antes, atrasada": ["today", "due"],
      "vence sexta, começa domingo": ["next7", "due"],
      "vence mês que vem": ["later", "due"],
      "sem data": ["noDate", null],
    });
    expect(overdueTitles(mine.data).sort()).toEqual([
      "atrasada",
      "começou antes, atrasada",
    ]);

    const today = await viewOk<TodayView>(asGabriel, "today");
    const upcoming = await viewOk<UpcomingView>(asGabriel, "upcoming");
    const viewReasons = Object.fromEntries(
      [
        ...today.overdue,
        ...today.today,
        ...upcoming.days.flatMap((day) => day.tasks),
      ].map((task) => [task.title, task.reason]),
    );
    expect(
      Object.fromEntries(
        mine.data
          .filter((task) => task.due === "today" || task.due === "next7")
          .map((task): [string, string | null] => [task.title, task.reason]),
      ),
    ).toEqual(viewReasons);

    const agent = await defaultAgentOf(gabriel.id);
    const key = await createKeyByCookie(
      gabrielCookie,
      { name: "claude", scopes: ["read"] },
      agent.id,
    );
    const tool = await toolData<MineView>(key.token, "views_mine", {});
    expect(tool).toEqual(compactTasksIn(mine));
  });

  // NOTE: fazer-ai/projects#225. Archiving a project takes its tasks out of every personal view, their
  // counters (REST and MCP); they stay in the project's own list and its search, and
  // unarchiving puts them back. The rule reads the task's own project: an active subproject of the
  // archived one keeps its tasks in the views.
  test("archiving a project takes its tasks out of My tasks, Today, Next 7 days and the counters, and unarchiving puts them back", async () => {
    const { me, gabriel, asGabriel, gabrielCookie } = await people();
    const inProgress = await statusNamed(asGabriel, "Em progresso");
    const ops = await createProject(asGabriel, { title: "Operação" });
    const client = await createProject(asGabriel, { title: "Cliente X" });
    const phase = await createProject(asGabriel, {
      title: "Fase 2",
      parentId: client.id,
    });
    const archivedTasks = [
      { title: "x atrasada", dueAt: "2026-09-20" },
      { title: "x hoje", dueAt: "2026-09-23" },
      { title: "x em andamento", statusId: inProgress.id },
      { title: "x sexta", dueAt: "2026-09-25" },
      { title: "x mês que vem", dueAt: "2026-10-20" },
      { title: "x sem data" },
    ];
    for (const task of archivedTasks) {
      await createTask(asGabriel, {
        projectId: client.id,
        assigneeIds: [me],
        ...task,
      });
    }
    await createTask(asGabriel, {
      projectId: ops.id,
      assigneeIds: [me],
      title: "op hoje",
      dueAt: "2026-09-23",
    });
    await createTask(asGabriel, {
      projectId: phase.id,
      assigneeIds: [me],
      title: "fase 2 hoje",
      dueAt: "2026-09-23",
    });
    const agent = await defaultAgentOf(gabriel.id);
    const key = await createKeyByCookie(
      gabrielCookie,
      { name: "claude", scopes: ["read"] },
      agent.id,
    );

    const read = async () => {
      const today = await viewOk<TodayView>(asGabriel, "today");
      const upcoming = await viewOk<UpcomingView>(asGabriel, "upcoming");
      return {
        counts: await viewOk<Counts>(asGabriel, "counts"),
        toolCounts: await toolData<Counts>(key.token, "views_counts", {}),
        mine: await viewOk<MineView>(asGabriel, "mine"),
        toolMine: await toolData<MineView>(key.token, "views_mine", {}),
        today,
        toolToday: await toolData<TodayView>(key.token, "views_today", {}),
        mineToday: await viewOk<TodayView>(asGabriel, "mine/today"),
        upcoming,
        toolUpcoming: await toolData<UpcomingView>(
          key.token,
          "views_upcoming",
          {},
        ),
        mineUpcoming: await viewOk<UpcomingView>(asGabriel, "mine/upcoming"),
      };
    };
    const listed = (views: Awaited<ReturnType<typeof read>>) => ({
      mine: titles(views.mine.data),
      toolMine: titles(views.toolMine.data),
      today: titles([
        ...views.today.overdue,
        ...views.today.today,
        ...views.today.inProgress,
      ]),
      toolToday: titles([
        ...views.toolToday.overdue,
        ...views.toolToday.today,
        ...views.toolToday.inProgress,
      ]),
      mineToday: titles([
        ...views.mineToday.overdue,
        ...views.mineToday.today,
        ...views.mineToday.inProgress,
      ]),
      upcoming: titles(views.upcoming.days.flatMap((day) => day.tasks)),
      toolUpcoming: titles(views.toolUpcoming.days.flatMap((day) => day.tasks)),
      mineUpcoming: titles(views.mineUpcoming.days.flatMap((day) => day.tasks)),
    });
    const projectTasks = async () =>
      titles(
        (
          await okJson<{ data: Task[] }>(
            await listProjectTasks(asGabriel, client.id),
          )
        ).data,
      );
    const projectSearch = async () =>
      titles(
        (
          await searchOk(asGabriel, {
            filter: {
              and: [OPEN, { field: "project", op: "eq", value: client.id }],
            },
          })
        ).data,
      );
    const ALL_X = titles(archivedTasks);

    const before = await read();
    expect(before.counts).toEqual({
      overdue: 1,
      today: 3,
      todayTotal: 4,
      inProgress: 1,
      upcoming: 1,
      mine: 8,
      noDate: 2,
      awaitingReview: 0,
      waitingOnOthers: 0,
    });
    expect(listed(before).today).toEqual(
      titles([
        { title: "x atrasada" },
        { title: "x hoje" },
        { title: "x em andamento" },
        { title: "op hoje" },
        { title: "fase 2 hoje" },
      ]),
    );

    await okJson(
      await api(`/api/v1/projects/${client.id}/archive`, {
        method: "POST",
        headers: asGabriel,
      }),
    );

    const archived = await read();
    const kept = ["fase 2 hoje", "op hoje"];
    const zeroOutside = {
      overdue: 0,
      today: 2,
      todayTotal: 2,
      inProgress: 0,
      upcoming: 0,
      mine: 2,
      noDate: 0,
      awaitingReview: 0,
      waitingOnOthers: 0,
    };
    expect(archived.counts).toEqual(zeroOutside);
    expect(archived.toolCounts).toEqual(zeroOutside);
    expect(archived.mine.total).toBe(2);
    expect(archived.mine.groups).toEqual({
      today: 2,
      next7: 0,
      later: 0,
      noDate: 0,
    });
    expect(archived.today.counts).toEqual({
      overdue: 0,
      today: 2,
      todayTotal: 2,
      inProgress: 0,
      awaitingReview: 0,
      waiting: 0,
    });
    expect(archived.mineToday.counts).toEqual(archived.today.counts);
    expect(archived.upcoming.total).toBe(0);
    expect(archived.mineUpcoming.total).toBe(0);
    expect(listed(archived)).toEqual({
      mine: kept,
      toolMine: kept,
      today: kept,
      toolToday: kept,
      mineToday: kept,
      upcoming: [],
      toolUpcoming: [],
      mineUpcoming: [],
    });
    // NOTE: the archived project itself still lists them, and a search inside it still finds them.
    expect(await projectTasks()).toEqual(ALL_X);
    expect(await projectSearch()).toEqual(ALL_X);
    // NOTE: the DSL field the views use, read on its own.
    const inArchived = await searchOk(asGabriel, {
      filter: { field: "projectArchived", op: "eq", value: true },
    });
    expect(titles(inArchived.data)).toEqual(ALL_X);

    await okJson(
      await api(`/api/v1/projects/${client.id}/unarchive`, {
        method: "POST",
        headers: asGabriel,
      }),
    );
    const restored = await read();
    expect(restored.counts).toEqual(before.counts);
    expect(restored.toolCounts).toEqual(before.counts);
    expect(listed(restored)).toEqual(listed(before));
    expect(listed(restored).mine).toEqual(
      titles([...archivedTasks, ...kept.map((title) => ({ title }))]),
    );
    expect(await projectTasks()).toEqual(ALL_X);
  });
});
