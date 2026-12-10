import { describe, expect, test } from "bun:test";
import {
  FILTER_MAX_LIST,
  type FilterNode,
  validateFilter,
} from "@/shared/filter-dsl";
import {
  activeProjectFilter,
  assignedToFilter,
  completedFilter,
  DUE_GROUPS,
  dueGroupFilter,
  inProgressFilter,
  isTodayTask,
  mineFilter,
  myTasksFilter,
  notInReviewFilter,
  openFilter,
  overdueFilter,
  todayBucketFilter,
  todayCondition,
  todayFilter,
  todayTotalCondition,
  todayTotalFilter,
  UPCOMING_MAX_DAYS,
  upcomingCondition,
  upcomingFilter,
} from "@/shared/view-filters";

describe("the views are filters of the DSL itself", () => {
  test("every one of them is a valid filter, unchanged by validation", () => {
    for (const filter of [
      todayFilter(),
      overdueFilter(),
      todayBucketFilter(),
      todayTotalFilter(),
      inProgressFilter(),
      upcomingFilter(),
      upcomingFilter(UPCOMING_MAX_DAYS),
      myTasksFilter(),
      ...DUE_GROUPS.map((group) => dueGroupFilter(group)),
    ]) {
      const result = validateFilter(filter);
      expect(result).toEqual({ ok: true, filter });
    }
  });

  // NOTE: Codex r9 on #252. A list holds at most FILTER_MAX_LIST values and a person may own more
  // agents than that, so past it "assigned to these people" is an `or` of lists: the same people,
  // in a filter the API accepts when the page sends it back as the board's.
  test("assigned to more people than a list holds is an or of lists, every id once, and every view with it is still a valid filter", () => {
    const ids = (count: number) =>
      Array.from({ length: count }, (_, index) => String(index + 1));
    expect(assignedToFilter(ids(FILTER_MAX_LIST))).toEqual({
      field: "assignee",
      op: "in",
      value: ids(FILTER_MAX_LIST),
    });
    for (const count of [FILTER_MAX_LIST + 1, 2 * FILTER_MAX_LIST, 950]) {
      const whose = assignedToFilter(ids(count));
      const lists = (whose as { or: Array<{ value: string[] }> }).or;
      expect(lists.length).toBe(Math.ceil(count / FILTER_MAX_LIST));
      expect(lists.every((list) => list.value.length <= FILTER_MAX_LIST)).toBe(
        true,
      );
      expect(lists.flatMap((list) => list.value)).toEqual(ids(count));
      for (const filter of [
        whose,
        todayFilter(whose),
        upcomingFilter(7, whose),
        myTasksFilter(whose),
        completedFilter(whose),
        // NOTE: as the board sends it: the scope's filter, open, and a search.
        {
          and: [
            todayFilter(whose),
            openFilter(),
            { field: "text", op: "contains", value: "x" },
          ],
        } as FilterNode,
      ]) {
        expect([count, validateFilter(filter).ok]).toEqual([count, true]);
      }
    }
  });

  // NOTE: fazer-ai/projects#248. A person's page is every view above with "mine" swapped for
  // "assigned to these people": the swap is the only difference, so the rules cannot drift apart.
  test("a person's views are the same filters with whose swapped, valid filters too, and never take in what the person only created", () => {
    const whose = assignedToFilter(["8", "9"]);
    expect(whose).toEqual({ field: "assignee", op: "in", value: ["8", "9"] });
    const swap = (node: FilterNode): FilterNode =>
      JSON.parse(
        JSON.stringify(node).replaceAll(
          JSON.stringify(mineFilter()),
          JSON.stringify(whose),
        ),
      ) as FilterNode;
    const pairs: Array<[FilterNode, FilterNode]> = [
      [todayFilter(whose), todayFilter()],
      [overdueFilter(whose), overdueFilter()],
      [todayBucketFilter(whose), todayBucketFilter()],
      [todayTotalFilter(whose), todayTotalFilter()],
      [inProgressFilter(whose), inProgressFilter()],
      [upcomingFilter(7, whose), upcomingFilter()],
      [myTasksFilter(whose), myTasksFilter()],
      ...DUE_GROUPS.map((group): [FilterNode, FilterNode] => [
        dueGroupFilter(group, whose),
        dueGroupFilter(group),
      ]),
    ];
    for (const [theirs, mine] of pairs) {
      expect(theirs).toEqual(swap(mine));
      expect(JSON.stringify(theirs)).not.toContain("creator");
      expect(validateFilter(theirs)).toEqual({ ok: true, filter: theirs });
    }
    const completed = completedFilter(whose);
    expect(completed).toEqual({
      and: [whose, { field: "doneAt", op: "gte", value: "today-7d" }],
    });
    expect(validateFilter(completed)).toEqual({ ok: true, filter: completed });
  });

  test("mine is assigned to me, or created by me with nobody assigned; the Inbox is open, mine and dateless", () => {
    expect(mineFilter()).toEqual({
      or: [
        { field: "assignee", op: "eq", value: "me" },
        {
          and: [
            { field: "creator", op: "eq", value: "me" },
            { field: "assignee", op: "empty" },
          ],
        },
      ],
    });
    expect(openFilter()).toEqual({ field: "done", op: "eq", value: false });
  });

  test("upcoming is the window [tomorrow, tomorrow + days) by either date", () => {
    expect(JSON.stringify(upcomingFilter(3))).toContain('"tomorrow+3d"');
    expect(JSON.stringify(upcomingFilter(3))).toContain('"startAt"');
  });

  test("each call builds a fresh tree, so a caller mutating one cannot change the next", () => {
    const first = todayFilter() as { and: unknown[] };
    first.and.pop();
    expect((todayFilter() as { and: unknown[] }).and).toHaveLength(5);
  });

  // NOTE: fazer-ai/projects#209, #220. Today is overdue + the Today view's today bucket, the very
  // node `todayTotal` counts; the other groups go by the due date and leave out what already started.
  // NOTE: fazer-ai/projects#216. Next 7 days is the Upcoming view's own condition, and Later and
  // No date keep what has no date in the window.
  test("My tasks is open, mine and outside archived projects, its Today and Next 7 days groups are the views' own rules, and the rest go by the due date", () => {
    const base = [openFilter(), mineFilter(), activeProjectFilter()];
    expect(myTasksFilter()).toEqual({ and: base });
    expect(DUE_GROUPS).toEqual(["today", "next7", "later", "noDate"]);
    const extra = (group: (typeof DUE_GROUPS)[number]) =>
      (dueGroupFilter(group) as { and: unknown[] }).and.slice(3);
    expect(
      (dueGroupFilter("today") as { and: unknown[] }).and.slice(0, 3),
    ).toEqual(base);
    const startsLater = {
      not: { field: "startAt", op: "lt", value: "tomorrow+7d" },
    };
    expect(extra("today")).toEqual([todayTotalCondition()]);
    // NOTE: fazer-ai/projects#259. Today leaves out a task under review and My tasks keeps it in
    // its group, marked, so the two differ by that one node and by nothing else.
    const today = todayTotalFilter() as { and: FilterNode[] };
    expect(today.and).toContainEqual(notInReviewFilter());
    expect(dueGroupFilter("today")).toEqual({
      and: today.and.filter(
        (node) => JSON.stringify(node) !== JSON.stringify(notInReviewFilter()),
      ),
    });
    expect(todayTotalCondition()).toEqual({
      or: [
        { field: "dueAt", op: "lt", value: "tomorrow" },
        { field: "startAt", op: "lt", value: "tomorrow" },
      ],
    });
    expect(todayBucketFilter()).toEqual({
      and: [...base, notInReviewFilter(), todayCondition()],
    });
    expect(extra("next7")).toEqual([upcomingCondition()]);
    expect(upcomingFilter()).toEqual({
      and: [...base, upcomingCondition()],
    });
    expect(extra("later")).toEqual([
      { field: "dueAt", op: "gte", value: "tomorrow+7d" },
      startsLater,
    ]);
    expect(extra("noDate")).toEqual([
      { field: "dueAt", op: "empty" },
      startsLater,
    ]);
    expect(JSON.stringify(upcomingFilter())).toContain('"tomorrow+7d"');
  });

  test("isTodayTask reads one task the way todayCondition reads the table", () => {
    const at = (dueAt: string | null, startAt: string | null) =>
      isTodayTask(
        { dueAt, startAt, allDay: false, timezone: "UTC" },
        "2026-10-08",
        "America/Sao_Paulo",
      );
    // NOTE: started yesterday and due in three days, due today, started today with no due date.
    expect(at("2026-10-11T15:00:00Z", "2026-10-07T15:00:00Z")).toBe(true);
    expect(at("2026-10-08T15:00:00Z", null)).toBe(true);
    expect(at(null, "2026-10-08T15:00:00Z")).toBe(true);
    // NOTE: overdue wins over a start date; one starting tomorrow is not today; no dates is not.
    expect(at("2026-10-07T15:00:00Z", "2026-10-06T15:00:00Z")).toBe(false);
    expect(at("2026-10-12T15:00:00Z", "2026-10-09T03:00:00Z")).toBe(false);
    expect(at(null, null)).toBe(false);
  });

  // NOTE: fazer-ai/projects#231. A whole day is the day its author picked: São Paulo's noon of the
  // 8th is already the 9th in Tokyo, and still today's for a reader there whose today is the 8th.
  test("isTodayTask reads a whole day in the task's zone and an exact time in the caller's", () => {
    const task = (allDay: boolean, dueAt: string) => ({
      dueAt,
      startAt: null,
      allDay,
      timezone: "America/Sao_Paulo",
    });
    const noon8 = "2026-10-08T12:00:00-03:00";
    expect(isTodayTask(task(true, noon8), "2026-10-08", "Asia/Tokyo")).toBe(
      true,
    );
    expect(isTodayTask(task(false, noon8), "2026-10-08", "Asia/Tokyo")).toBe(
      false,
    );
    expect(isTodayTask(task(true, noon8), "2026-10-09", "Asia/Tokyo")).toBe(
      false,
    );
    expect(isTodayTask(task(false, noon8), "2026-10-09", "Asia/Tokyo")).toBe(
      true,
    );
  });
});
