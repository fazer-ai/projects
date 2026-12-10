import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  type Counts,
  pinClock,
  releaseClock,
  search,
  searchOk,
  type TodayView,
  titles,
  type UpcomingView,
  viewOk,
} from "./helpers/search";
import {
  createProject,
  createTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#231. A whole-day date is the day its author picked, in the task's own
// zone, for every reader: the chip has always read it that way, and the groups, the filters and the
// counters read it that way too. At 13:00 of Monday 12 October in São Paulo it is already 01:00 of
// Tuesday 13 in Tokyo, and a whole day of São Paulo (noon there, 15:00 UTC) is midnight of the next
// day in Tokyo: read as an instant in Tokyo's zone, every one of them lands a day late.
const NOW = "2026-10-12T13:00:00-03:00";
const TOKYO = "?tz=Asia/Tokyo";

type DueGroup = "today" | "next7" | "later" | "noDate";
type MineTask = Task & {
  due: DueGroup;
  overdue: boolean;
  reason: "due" | "start" | null;
};
interface MineView {
  data: MineTask[];
  groups: Record<DueGroup, number>;
}

const groupsOf = (data: MineTask[]) =>
  Object.fromEntries(data.map((task) => [task.title, task.due]));
const overdueOf = (data: MineTask[]) =>
  data
    .filter((task) => task.overdue)
    .map((task) => task.title)
    .sort();

async function fixture() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
    timezone: "America/Sao_Paulo",
  });
  const asGabriel = withCookie(await sessionCookieFor(gabriel));
  const me = { assigneeIds: [gabriel.id.toString()] };
  const sp = { ...me, timezone: "America/Sao_Paulo" };
  await createTask(asGabriel, { ...sp, title: "dia 12", dueAt: "2026-10-12" });
  await createTask(asGabriel, { ...sp, title: "dia 13", dueAt: "2026-10-13" });
  await createTask(asGabriel, {
    ...sp,
    title: "começa dia 13",
    startAt: "2026-10-13",
  });
  await createTask(asGabriel, { ...sp, title: "dia 20", dueAt: "2026-10-20" });
  await createTask(asGabriel, { ...sp, title: "dia 21", dueAt: "2026-10-21" });
  // NOTE: Auckland is 16 hours ahead of São Paulo in October: its noon of the 13th is still the
  // 12th in São Paulo, so the same mistake runs the other way, a day early.
  await createTask(asGabriel, {
    ...me,
    timezone: "Pacific/Auckland",
    title: "dia 13 em Auckland",
    dueAt: "2026-10-13",
  });
  // NOTE: An exact time is an instant, read in the viewer's zone as before.
  await createTask(asGabriel, {
    ...sp,
    title: "13 às 10h em Tóquio",
    dueAt: "2026-10-13T10:00:00+09:00",
  });
  await createTask(asGabriel, { ...sp, title: "sem data" });
  return { asGabriel, me };
}

describeIntegration("A whole day is read in the task's zone", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    pinClock(NOW);
  });
  afterEach(releaseClock);
  afterAll(resetTaskFixtures);

  test("seen from Tokyo, My tasks groups each whole day on the day it was picked, and its groups count the same", async () => {
    const { asGabriel } = await fixture();
    const mine = await viewOk<MineView>(asGabriel, "mine", TOKYO);
    expect(groupsOf(mine.data)).toEqual({
      "dia 12": "today",
      "dia 13": "today",
      "começa dia 13": "today",
      "dia 13 em Auckland": "today",
      "13 às 10h em Tóquio": "today",
      "dia 20": "next7",
      "dia 21": "later",
      "sem data": "noDate",
    });
    expect(overdueOf(mine.data)).toEqual(["dia 12"]);
    expect(mine.groups).toEqual({ today: 5, next7: 1, later: 1, noDate: 1 });
    const reasons = Object.fromEntries(
      mine.data.map((task) => [task.title, task.reason]),
    );
    expect(reasons["começa dia 13"]).toBe("start");
    expect(reasons["dia 13"]).toBe("due");
  });

  test("seen from Tokyo, a whole day due tomorrow and started today is in Today by its start", async () => {
    const { asGabriel, me } = await fixture();
    await createTask(asGabriel, {
      ...me,
      timezone: "America/Sao_Paulo",
      title: "começa 13, vence 14",
      startAt: "2026-10-13",
      dueAt: "2026-10-14",
    });
    const mine = await viewOk<MineView>(asGabriel, "mine", TOKYO);
    const task = mine.data.find((row) => row.title === "começa 13, vence 14");
    expect(task).toMatchObject({ due: "today", reason: "start" });
    const today = await viewOk<TodayView>(asGabriel, "today", TOKYO);
    expect(
      today.today.find((row) => row.title === "começa 13, vence 14")?.reason,
    ).toBe("start");
  });

  test("seen from Tokyo, Today and the counters agree with My tasks", async () => {
    const { asGabriel } = await fixture();
    const today = await viewOk<TodayView>(asGabriel, "today", TOKYO);
    expect(titles(today.overdue)).toEqual(["dia 12"]);
    expect(titles(today.today)).toEqual([
      "13 às 10h em Tóquio",
      "começa dia 13",
      "dia 13",
      "dia 13 em Auckland",
    ]);
    const counts = await viewOk<Counts>(asGabriel, "counts", TOKYO);
    expect(counts).toMatchObject({
      overdue: 1,
      today: 4,
      todayTotal: 5,
      upcoming: 1,
      noDate: 1,
    });
  });

  test("seen from Tokyo, Upcoming lists a whole day under the day it was picked", async () => {
    const { asGabriel } = await fixture();
    const upcoming = await viewOk<UpcomingView>(asGabriel, "upcoming", TOKYO);
    expect(upcoming.days[0]?.date).toBe("2026-10-14");
    const listed = upcoming.days
      .filter((day) => day.tasks.length > 0)
      .map((day) => [day.date, titles(day.tasks)]);
    expect(listed).toEqual([["2026-10-20", ["dia 20"]]]);
    expect(upcoming.total).toBe(1);
  });

  test("seen from São Paulo, a whole day of Auckland is on its own day too", async () => {
    const { asGabriel } = await fixture();
    const mine = await viewOk<MineView>(asGabriel, "mine");
    expect(groupsOf(mine.data)).toMatchObject({
      "dia 12": "today",
      "dia 13": "next7",
      "dia 13 em Auckland": "next7",
      "13 às 10h em Tóquio": "today",
    });
    expect(overdueOf(mine.data)).toEqual([]);
    const counts = await viewOk<Counts>(asGabriel, "counts");
    expect(counts).toMatchObject({ overdue: 0, todayTotal: 2, upcoming: 3 });
  });

  test("a search reads a whole day the same way, under every operator and its negation", async () => {
    const { asGabriel } = await fixture();
    const found = async (filter: unknown) =>
      titles(
        (await searchOk(asGabriel, { filter, tz: "Asia/Tokyo", limit: 200 }))
          .data,
      );
    expect(await found({ field: "dueAt", op: "lt", value: "today" })).toEqual([
      "dia 12",
    ]);
    expect(
      await found({ field: "dueAt", op: "lte", value: "endOfWeek" }),
    ).toEqual([
      "13 às 10h em Tóquio",
      "dia 12",
      "dia 13",
      "dia 13 em Auckland",
    ]);
    expect(
      await found({ field: "dueAt", op: "gte", value: "tomorrow" }),
    ).toEqual(["dia 20", "dia 21"]);
    expect(
      await found({
        field: "dueAt",
        op: "gt",
        value: "2026-10-20T13:00:00+09:00",
      }),
    ).toEqual(["dia 21"]);
    expect(
      await found({
        field: "dueAt",
        op: "between",
        value: ["2026-10-13", "2026-10-13T23:59:59+09:00"],
      }),
    ).toEqual(["13 às 10h em Tóquio", "dia 13", "dia 13 em Auckland"]);
    expect(
      await found({ not: { field: "dueAt", op: "lt", value: "tomorrow" } }),
    ).toEqual(["começa dia 13", "dia 20", "dia 21", "sem data"]);
    expect(
      await found({ field: "startAt", op: "lt", value: "tomorrow" }),
    ).toEqual(["começa dia 13"]);
    // NOTE: a whole day is noon of its day, in Tokyo as in São Paulo: `eq` on Tokyo's noon of the
    // 13th is the whole days of the 13th, and `neq` everything else, the dateless included.
    const noon13 = "2026-10-13T12:00:00+09:00";
    expect(await found({ field: "dueAt", op: "eq", value: noon13 })).toEqual([
      "dia 13",
      "dia 13 em Auckland",
    ]);
    expect(await found({ field: "dueAt", op: "neq", value: noon13 })).toEqual([
      "13 às 10h em Tóquio",
      "começa dia 13",
      "dia 12",
      "dia 20",
      "dia 21",
      "sem data",
    ]);
    expect(await found({ field: "dueAt", op: "empty" })).toEqual([
      "começa dia 13",
      "sem data",
    ]);
  });

  // NOTE: Codex r3 on #360. Samoa skipped 30 December 2011, so Apia has no whole day of the 30th: a
  // bound on UTC's noon of the 30th is not the noon of Apia's 31st.
  test("a whole day after a day its zone skipped is not that day", async () => {
    const { asGabriel, me } = await fixture();
    await createTask(asGabriel, {
      ...me,
      timezone: "Pacific/Apia",
      title: "dia 31 em Apia",
      dueAt: "2011-12-31",
    });
    const found = async (op: string) =>
      titles(
        (
          await searchOk(asGabriel, {
            filter: {
              and: [
                { field: "dueAt", op, value: "2011-12-30T12:00:00Z" },
                { field: "dueAt", op: "lt", value: "2012-01-01" },
              ],
            },
            tz: "UTC",
          })
        ).data,
      );
    expect(await found("eq")).toEqual([]);
    expect(await found("gt")).toEqual(["dia 31 em Apia"]);
  });

  // NOTE: Codex r2 on #360. The zones a date condition branches on are those of the whole-day tasks
  // the caller can SEE: someone else's private tasks in 41 zones neither widen the caller's query
  // nor spend its parameter budget, or a refusal would tell the caller they exist. The same tasks
  // in a project the caller sees do spend it: 124 `between`s over 41 zones are past the budget.
  test("only the zones of tasks the caller sees shape the query and its budget", async () => {
    const { asGabriel } = await fixture();
    const lucas = await createHuman({
      email: "lucas@example.com",
      handle: "lucas",
      name: "Lucas",
    });
    const asLucas = withCookie(await sessionCookieFor(lucas));
    const zones = Intl.supportedValuesOf("timeZone")
      .filter(
        (zone) =>
          !["America/Sao_Paulo", "Asia/Tokyo", "Pacific/Auckland"].includes(
            zone,
          ),
      )
      .slice(0, 41);
    const many = {
      or: Array.from({ length: 124 }, () => ({
        field: "dueAt",
        op: "between",
        value: ["today", "tomorrow"],
      })),
    };
    const fill = async (projectId: string) => {
      for (const timezone of zones) {
        await createTask(asLucas, {
          projectId,
          timezone,
          title: `de ${timezone}`,
          dueAt: "2026-10-13",
        });
      }
    };
    const hidden = await createProject(asLucas, {
      title: "Privado do Lucas",
      isPrivate: true,
    });
    await fill(hidden.id);
    const res = await search(asGabriel, { filter: many, tz: "Asia/Tokyo" });
    expect(res.status).toBe(200);
    expect(titles((await res.json()).data)).toEqual([
      "13 às 10h em Tóquio",
      "dia 13",
      "dia 13 em Auckland",
    ]);

    const shared = await createProject(asLucas, { title: "Do Lucas" });
    await fill(shared.id);
    const refused = await search(asGabriel, {
      filter: many,
      tz: "Asia/Tokyo",
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ code: "filterTooBroad" });
  });
});
