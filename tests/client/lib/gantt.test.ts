import { describe, expect, test } from "bun:test";
import {
  barEdit,
  buildGantt,
  drawnSpan,
  editSpan,
  GANTT_REACH_DAYS,
  ganttChange,
  ganttHeader,
  ganttRange,
  taskSpan,
} from "@/client/lib/gantt";
import type { Task } from "@/client/lib/tasks";
import { makeTask } from "../utils/taskFixture";

const SP = "America/Sao_Paulo";

function task(id: string, extra: Partial<Task> = {}): Task {
  return makeTask({ id, title: `Tarefa ${id}`, ...extra });
}

// NOTE: a whole day as the API answers it: noon in the task's zone.
const day = (date: string) => `${date}T12:00:00-03:00`;

function link(
  id: string,
  kind: string,
  direction: "out" | "in",
  other: string,
): Task["links"][number] {
  return {
    id,
    kind,
    direction,
    task: {
      id: other,
      title: `Tarefa ${other}`,
      projectId: "10",
      doneAt: null,
    },
    createdAt: "2026-09-01T12:00:00.000Z",
  } as Task["links"][number];
}

describe("taskSpan", () => {
  test("start to due is a bar, a due alone is a milestone, a start alone is one day, neither is none", () => {
    expect(
      taskSpan(
        task("1", { startAt: day("2026-10-01"), dueAt: day("2026-10-05") }),
        SP,
      ),
    ).toEqual({ start: "2026-10-01", end: "2026-10-05", milestone: false });
    expect(taskSpan(task("2", { dueAt: day("2026-10-05") }), SP)).toEqual({
      start: "2026-10-05",
      end: "2026-10-05",
      milestone: true,
    });
    expect(taskSpan(task("3", { startAt: day("2026-10-01") }), SP)).toEqual({
      start: "2026-10-01",
      end: "2026-10-01",
      milestone: false,
    });
    expect(taskSpan(task("4"), SP)).toBeNull();
  });

  test("a whole day is read in the task's zone, whatever zone the reader is in", () => {
    const wholeDay = task("1", { dueAt: day("2026-10-05") });
    expect(taskSpan(wholeDay, "Asia/Tokyo")?.start).toBe("2026-10-05");
    expect(taskSpan(wholeDay, "Pacific/Honolulu")?.start).toBe("2026-10-05");
  });

  test("an exact time is read on the reader's calendar", () => {
    const late = task("1", {
      allDay: false,
      dueAt: "2026-10-05T23:30:00-03:00",
    });
    expect(taskSpan(late, SP)?.start).toBe("2026-10-05");
    expect(taskSpan(late, "UTC")?.start).toBe("2026-10-06");
  });

  test("a start saved after the due still covers the days between them", () => {
    expect(
      taskSpan(
        task("1", { startAt: day("2026-10-09"), dueAt: day("2026-10-02") }),
        SP,
      ),
    ).toEqual({ start: "2026-10-02", end: "2026-10-09", milestone: false });
  });
});

describe("buildGantt", () => {
  test("a subtask sits right under its parent, one step in; a parent off the list leaves it a root", () => {
    const tasks = [
      task("1", { dueAt: day("2026-10-01") }),
      task("2", { dueAt: day("2026-10-02") }),
      task("3", {
        dueAt: day("2026-10-03"),
        links: [link("30", "SUBTASK_OF", "out", "1")],
      }),
      task("4", {
        dueAt: day("2026-10-04"),
        links: [link("40", "SUBTASK_OF", "out", "3")],
      }),
      task("5", {
        dueAt: day("2026-10-05"),
        links: [link("50", "SUBTASK_OF", "out", "99")],
      }),
    ];
    const { rows } = buildGantt(tasks, SP);
    expect(rows.map((row) => [row.task.id, row.depth])).toEqual([
      ["1", 0],
      ["3", 1],
      ["4", 2],
      ["2", 0],
      ["5", 0],
    ]);
  });

  test("a task with no date goes to the unscheduled group, in the list's order, and a dateless parent of a dated subtask also holds its row", () => {
    const tasks = [
      task("1"),
      task("2", { dueAt: day("2026-10-02") }),
      task("3"),
      task("4", {
        startAt: day("2026-10-03"),
        dueAt: day("2026-10-06"),
        links: [link("40", "SUBTASK_OF", "out", "3")],
      }),
    ];
    const model = buildGantt(tasks, SP);
    expect(model.unscheduled.map((t) => t.id)).toEqual(["1", "3"]);
    expect(model.rows.map((row) => [row.task.id, row.depth, row.span])).toEqual(
      [
        ["2", 0, { start: "2026-10-02", end: "2026-10-02", milestone: true }],
        ["3", 0, null],
        ["4", 1, { start: "2026-10-03", end: "2026-10-06", milestone: false }],
      ],
    );
    // NOTE: every task is somewhere: on the chart or in the unscheduled group.
    const shown = new Set([
      ...model.rows.map((row) => row.task.id),
      ...model.unscheduled.map((t) => t.id),
    ]);
    expect([...shown].sort()).toEqual(["1", "2", "3", "4"]);
  });

  test("BLOCKS and PRECEDES become one arrow each, from the side that points out, between two dated bars", () => {
    const tasks = [
      task("1", {
        dueAt: day("2026-10-01"),
        links: [
          link("10", "BLOCKS", "out", "2"),
          link("11", "PRECEDES", "out", "3"),
          link("12", "RELATED", "out", "2"),
          link("13", "BLOCKS", "out", "4"),
          link("14", "BLOCKS", "out", "99"),
        ],
      }),
      task("2", {
        dueAt: day("2026-10-02"),
        links: [link("10", "BLOCKED_BY", "in", "1")],
      }),
      task("3", {
        dueAt: day("2026-10-03"),
        links: [link("11", "FOLLOWS", "in", "1")],
      }),
      task("4", { links: [link("13", "BLOCKED_BY", "in", "1")] }),
    ];
    expect(buildGantt(tasks, SP).links).toEqual([
      { id: "10", kind: "BLOCKS", from: "1", to: "2" },
      { id: "11", kind: "PRECEDES", from: "1", to: "3" },
    ]);
  });

  test("a cycle read across two moments places each task once", () => {
    const tasks = [
      task("1", {
        dueAt: day("2026-10-01"),
        links: [link("10", "SUBTASK_OF", "out", "2")],
      }),
      task("2", {
        dueAt: day("2026-10-02"),
        links: [link("20", "SUBTASK_OF", "out", "1")],
      }),
    ];
    const ids = buildGantt(tasks, SP).rows.map((row) => row.task.id);
    expect(ids.sort()).toEqual(["1", "2"]);
  });
});

describe("ganttRange and ganttHeader", () => {
  test("the range holds every bar and today, with room, cut at whole weeks or months", () => {
    const spans = [
      { start: "2026-10-05", end: "2026-10-09", milestone: false },
      { start: "2026-10-20", end: "2026-10-20", milestone: true },
    ];
    expect(ganttRange(spans, "2026-09-28", "day")).toEqual({
      start: "2026-09-25",
      end: "2026-10-23",
      days: 29,
    });
    const week = ganttRange(spans, "2026-09-28", "week");
    expect(week.start).toBe("2026-09-21");
    expect(new Date(`${week.start}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(week.end).toBe("2026-11-01");
    expect(ganttRange(spans, "2026-09-28", "month")).toEqual({
      start: "2026-09-01",
      end: "2026-11-30",
      days: 91,
    });
  });

  test("the header's units cover the range with no gap", () => {
    const range = { start: "2026-09-25", end: "2026-10-23", days: 29 };
    const { top, bottom } = ganttHeader(range, "day");
    expect(top).toEqual([
      { date: "2026-09-01", offset: 0, days: 6 },
      { date: "2026-10-01", offset: 6, days: 23 },
    ]);
    expect(bottom).toHaveLength(29);
    expect(bottom.reduce((sum, unit) => sum + unit.days, 0)).toBe(29);
    const months = ganttHeader(
      { start: "2026-12-01", end: "2027-01-31", days: 62 },
      "month",
    );
    expect(months.top.map((unit) => [unit.date, unit.days])).toEqual([
      ["2026-01-01", 31],
      ["2027-01-01", 31],
    ]);
    expect(months.bottom.map((unit) => unit.date)).toEqual([
      "2026-12-01",
      "2027-01-01",
    ]);
  });
});

describe("a date years away", () => {
  // NOTE: Codex r3 on #101. The API takes any date, so a milestone on 9999-01-01 (or a typo of 2206
  // for 2026) stretched the range over millions of days; it now stops three years from today.
  const today = "2026-09-28";
  const far = [
    { start: "2026-10-05", end: "2026-10-09", milestone: false },
    { start: "9999-01-01", end: "9999-01-01", milestone: true },
    { start: "1900-01-01", end: "2026-10-01", milestone: false },
  ];

  test("the range stops three years from today on each side", () => {
    const range = ganttRange(far, today, "day");
    expect(GANTT_REACH_DAYS).toBe(1096);
    expect(range.start).toBe("2023-09-25");
    expect(range.end).toBe("2029-10-01");
    expect(range.days).toBeLessThanOrEqual(2 * GANTT_REACH_DAYS + 7);
    const months = ganttRange(far, today, "month");
    expect(months.start).toBe("2023-09-01");
    expect(months.end).toBe("2029-10-31");
  });

  test("a span past the range is drawn cut at its edge and says where; one inside is drawn as it is", () => {
    const range = ganttRange(far, today, "day");
    expect(drawnSpan(far[0] as never, range)).toEqual({
      start: "2026-10-05",
      end: "2026-10-09",
      milestone: false,
      before: false,
      after: false,
    });
    expect(drawnSpan(far[1] as never, range)).toEqual({
      start: range.end,
      end: range.end,
      milestone: true,
      before: false,
      after: true,
    });
    expect(drawnSpan(far[2] as never, range)).toEqual({
      start: range.start,
      end: "2026-10-01",
      milestone: false,
      before: true,
      after: false,
    });
  });

  test("the header builds only the units that overlap its window, at their offsets in the range", () => {
    const range = ganttRange(far, today, "day");
    const { top, bottom } = ganttHeader(range, "day", {
      from: "2026-09-20",
      to: "2026-10-10",
    });
    expect(bottom.map((unit) => unit.date)).toEqual(
      Array.from({ length: 21 }, (_, n) =>
        new Date(Date.UTC(2026, 8, 20 + n)).toISOString().slice(0, 10),
      ),
    );
    expect(bottom[0]?.offset).toBe(
      (Date.UTC(2026, 8, 20) - Date.UTC(2023, 8, 25)) / 86_400_000,
    );
    expect(top.map((unit) => unit.date)).toEqual(["2026-09-01", "2026-10-01"]);
    expect(top[0]?.days).toBe(30);
    expect(ganttHeader(range, "day").bottom).toHaveLength(range.days);
  });
});

describe("editSpan", () => {
  const bar = { start: "2026-10-05", end: "2026-10-09", milestone: false };
  test("a move shifts both ends; a resize one end, never past the other", () => {
    expect(editSpan(bar, { kind: "move", days: 2 })).toMatchObject({
      start: "2026-10-07",
      end: "2026-10-11",
    });
    expect(editSpan(bar, { kind: "start", days: -3 })).toMatchObject({
      start: "2026-10-02",
      end: "2026-10-09",
    });
    expect(editSpan(bar, { kind: "start", days: 10 })).toMatchObject({
      start: "2026-10-09",
      end: "2026-10-09",
    });
    expect(editSpan(bar, { kind: "end", days: -10 })).toMatchObject({
      start: "2026-10-05",
      end: "2026-10-05",
    });
  });
  test("a milestone only moves", () => {
    const point = { start: "2026-10-05", end: "2026-10-05", milestone: true };
    expect(editSpan(point, { kind: "end", days: 3 })).toMatchObject({
      start: "2026-10-08",
      end: "2026-10-08",
    });
  });
});

describe("barEdit", () => {
  test("pulling the start of a start-only task moves it; every other edit is what was asked", () => {
    const startOnly = makeTask({
      startAt: "2026-09-01T12:00:00-03:00",
      dueAt: null,
    });
    const both = makeTask({
      startAt: "2026-09-01T12:00:00-03:00",
      dueAt: "2026-09-03T12:00:00-03:00",
    });
    expect(barEdit(startOnly, { kind: "start", days: 2 })).toEqual({
      kind: "move",
      days: 2,
    });
    expect(barEdit(startOnly, { kind: "end", days: 2 })).toEqual({
      kind: "end",
      days: 2,
    });
    expect(barEdit(both, { kind: "start", days: 2 })).toEqual({
      kind: "start",
      days: 2,
    });
  });
});

describe("ganttChange", () => {
  test("a whole-day bar moves by whole days as the API's own dates, both ends at once", () => {
    const change = ganttChange(
      task("1", { startAt: day("2026-10-05"), dueAt: day("2026-10-09") }),
      { kind: "move", days: 3 },
      SP,
    );
    expect(change?.patch).toEqual({
      startAt: "2026-10-08",
      dueAt: "2026-10-12",
    });
    expect(change?.preview.startAt).toBe("2026-10-08T12:00:00-03:00");
    expect(change?.preview.dueAt).toBe("2026-10-12T12:00:00-03:00");
  });

  test("a whole day read by someone far from the task's zone still moves exactly the days dragged", () => {
    const wholeDay = task("1", { dueAt: day("2026-10-05") });
    for (const zone of ["Asia/Tokyo", "Pacific/Honolulu", "UTC", SP]) {
      expect(
        ganttChange(wholeDay, { kind: "move", days: 1 }, zone)?.patch,
      ).toEqual({
        dueAt: "2026-10-06",
      });
    }
  });

  test("an exact time keeps its seconds and milliseconds on the new day", () => {
    // NOTE: Codex r6 on #101: only hours and minutes were carried, so 09:00:59 moved to 09:00:00.
    const precise = task("1", {
      allDay: false,
      startAt: "2026-10-05T09:00:59-03:00",
      dueAt: "2026-10-07T18:30:05.250-03:00",
    });
    expect(ganttChange(precise, { kind: "move", days: 1 }, SP)?.patch).toEqual({
      startAt: "2026-10-06T09:00:59-03:00",
      dueAt: "2026-10-08T18:30:05.250-03:00",
    });
    // NOTE: a whole minute stays as it was written.
    const whole = task("2", {
      allDay: false,
      dueAt: "2026-10-05T09:00:00-03:00",
    });
    expect(ganttChange(whole, { kind: "move", days: -1 }, SP)?.patch).toEqual({
      dueAt: "2026-10-04T09:00:00-03:00",
    });
  });

  test("an exact time keeps its wall clock hour on the new day, late at night and across a daylight saving change", () => {
    const late = task("1", {
      allDay: false,
      dueAt: "2026-10-05T23:30:00-03:00",
    });
    expect(ganttChange(late, { kind: "move", days: 1 }, SP)?.patch).toEqual({
      dueAt: "2026-10-06T23:30:00-03:00",
    });
    const beforeFallBack = task("2", {
      allDay: false,
      timezone: "America/New_York",
      dueAt: "2026-10-31T09:00:00-04:00",
    });
    expect(
      ganttChange(beforeFallBack, { kind: "move", days: 1 }, "America/New_York")
        ?.patch,
    ).toEqual({ dueAt: "2026-11-01T09:00:00-05:00" });
  });

  test("a resize writes only the end pulled, and a milestone moves its due", () => {
    const range = task("1", {
      startAt: day("2026-10-05"),
      dueAt: day("2026-10-09"),
    });
    expect(ganttChange(range, { kind: "end", days: 2 }, SP)?.patch).toEqual({
      dueAt: "2026-10-11",
    });
    expect(ganttChange(range, { kind: "start", days: -1 }, SP)?.patch).toEqual({
      startAt: "2026-10-04",
    });
    expect(ganttChange(range, { kind: "start", days: 9 }, SP)?.patch).toEqual({
      startAt: "2026-10-09",
    });
    const point = task("2", { dueAt: day("2026-10-05") });
    expect(ganttChange(point, { kind: "end", days: -2 }, SP)?.patch).toEqual({
      dueAt: "2026-10-03",
    });
  });

  test("a start with no due moves as one day, and pulling its end gives it a due of the same kind", () => {
    const startOnly = task("1", { startAt: day("2026-10-05") });
    expect(
      ganttChange(startOnly, { kind: "start", days: 2 }, SP)?.patch,
    ).toEqual({
      startAt: "2026-10-07",
    });
    expect(ganttChange(startOnly, { kind: "end", days: 3 }, SP)?.patch).toEqual(
      {
        dueAt: "2026-10-08",
      },
    );
  });

  test("a start saved after its due resizes whichever date sits at the end pulled", () => {
    const inverted = task("1", {
      startAt: day("2026-10-09"),
      dueAt: day("2026-10-02"),
    });
    expect(ganttChange(inverted, { kind: "end", days: 1 }, SP)?.patch).toEqual({
      startAt: "2026-10-10",
    });
  });

  test("a recurring task's move writes its dates and nothing about the series; no change writes nothing", () => {
    const recurring = task("1", {
      dueAt: day("2026-10-05"),
      recurrence: { rrule: "FREQ=WEEKLY" } as Task["recurrence"],
    });
    expect(
      Object.keys(
        ganttChange(recurring, { kind: "move", days: 1 }, SP)?.patch ?? {},
      ),
    ).toEqual(["dueAt"]);
    expect(ganttChange(recurring, { kind: "move", days: 0 }, SP)).toBeNull();
    expect(ganttChange(task("2"), { kind: "move", days: 1 }, SP)).toBeNull();
  });
});
