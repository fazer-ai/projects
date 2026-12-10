import { describe, expect, test } from "bun:test";
import {
  addDays,
  calendarDateIn,
  daysBetween,
  isOverdue,
  msUntilNextMidnight,
  numericDayMonth,
  postponeToTomorrow,
  relativeDay,
  shortDate,
  taskDate,
  todayIn,
  wallTimeIn,
  zonedIso,
} from "@/client/lib/taskDates";

const SP = "America/Sao_Paulo";

describe("zoned dates", () => {
  test("a wall time in a zone becomes that instant, with the zone's offset on that date", () => {
    expect(zonedIso("2026-09-24", "14:30", SP)).toBe(
      "2026-09-24T14:30:00-03:00",
    );
    expect(zonedIso("2026-09-24", "14:30", "UTC")).toBe(
      "2026-09-24T14:30:00+00:00",
    );
    // NOTE: each side of a daylight-saving change gets its own offset, not today's.
    expect(zonedIso("2026-01-15", "09:00", "Europe/Lisbon")).toBe(
      "2026-01-15T09:00:00+00:00",
    );
    expect(zonedIso("2026-07-15", "09:00", "Europe/Lisbon")).toBe(
      "2026-07-15T09:00:00+01:00",
    );
    expect(zonedIso("2026-03-10", "08:00", "Asia/Kolkata")).toBe(
      "2026-03-10T08:00:00+05:30",
    );
    // NOTE: the clock jumps at 02:00 in New York on 8 March: 03:30 read as UTC still falls before
    // the change, so the offset has to be read again at the instant it gives.
    expect(zonedIso("2026-03-08", "03:30", "America/New_York")).toBe(
      "2026-03-08T03:30:00-04:00",
    );
  });

  test("a wall time inside a spring-forward gap lands right after the jump, not before it", () => {
    // NOTE: New York's clocks jump from 02:00 to 03:00 on 8 March 2026, so 02:30 never happens.
    // The previous implementation paired this requested "02:30" with the offset on the OTHER side
    // of the jump (-04:00), which is only valid for a wall time that actually falls there: read
    // back, "2026-03-08T02:30:00-04:00" is the instant 06:30 UTC, which New York (still on
    // -05:00 at that UTC instant) shows as 01:30, an hour EARLIER than requested (round 3 review).
    const iso = zonedIso("2026-03-08", "02:30", "America/New_York");
    expect(iso).toBe("2026-03-08T03:30:00-04:00");
    // The returned string has to round-trip to the SAME hour it claims, in the zone it claims it
    // in: that is what a nonexistent-wall-time bug breaks, not any single hardcoded string.
    expect(wallTimeIn(iso, "America/New_York")).toBe(
      iso.slice(11, 16), // the "HH:mm" the string itself carries
    );
  });

  test("a spring-forward gap in a zone EAST of UTC also lands right after the jump", () => {
    // NOTE: Berlin's clocks jump from 02:00 to 03:00 on 29 March 2026 too, but its offset is
    // POSITIVE: the transition instant, in UTC, falls at 01:00, i.e. EARLY in the UTC day, the
    // opposite of New York's (a negative-offset zone, whose transition falls LATE in the UTC day).
    // A fix that assumed "the offset read at the naive instant is always the pre-transition one"
    // (true for New York, by coincidence of the sign) got this direction backwards for Berlin and
    // landed an hour BEFORE the gap instead of after (round 4 review).
    const iso = zonedIso("2026-03-29", "02:30", "Europe/Berlin");
    expect(iso).toBe("2026-03-29T03:30:00+02:00");
    expect(wallTimeIn(iso, "Europe/Berlin")).toBe(iso.slice(11, 16));
  });

  test("the calendar date and wall time of an instant depend on the zone", () => {
    const late = "2026-09-23T22:00:00-03:00";
    expect(calendarDateIn(late, SP)).toBe("2026-09-23");
    expect(calendarDateIn(late, "UTC")).toBe("2026-09-24");
    expect(wallTimeIn(late, SP)).toBe("22:00");
    expect(wallTimeIn(late, "UTC")).toBe("01:00");
    expect(todayIn(SP, new Date("2026-09-24T02:00:00Z"))).toBe("2026-09-23");
  });

  test("day arithmetic crosses months and years", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-09-23", "2026-10-01")).toBe(8);
  });

  test("a whole day is read in the task's zone, an exact time in the viewer's", () => {
    const noonSp = "2026-09-23T12:00:00-03:00";
    expect(taskDate(noonSp, { allDay: true, timezone: SP }, "Asia/Tokyo")).toBe(
      "2026-09-23",
    );
    expect(
      taskDate(noonSp, { allDay: false, timezone: SP }, "Asia/Tokyo"),
    ).toBe("2026-09-24");
  });

  test("the next local midnight is counted in the user's zone", () => {
    const now = new Date("2026-09-23T20:00:00Z"); // 17:00 in São Paulo
    expect(msUntilNextMidnight(SP, now)).toBe(7 * 3_600_000);
    expect(msUntilNextMidnight("UTC", now)).toBe(4 * 3_600_000);
    // NOTE: 23:30 in São Paulo is already the next day in UTC; midnight is still 30 minutes away.
    expect(msUntilNextMidnight(SP, new Date("2026-09-24T02:30:00Z"))).toBe(
      30 * 60_000,
    );
  });
});

describe("overdue and postpone", () => {
  const now = new Date("2026-09-23T20:00:00Z"); // 17:00 in São Paulo

  // NOTE: fazer-ai/projects#221. By whole days, like the overdue group: an exact time that passed
  // today is still today's.
  test("a whole day and an exact time are both overdue from the next day on", () => {
    const base = { startAt: null, timezone: SP };
    expect(
      isOverdue(
        { ...base, allDay: true, dueAt: "2026-09-23T12:00:00-03:00" },
        SP,
        now,
      ),
    ).toBe(false);
    expect(
      isOverdue(
        { ...base, allDay: true, dueAt: "2026-09-22T12:00:00-03:00" },
        SP,
        now,
      ),
    ).toBe(true);
    expect(
      isOverdue(
        { ...base, allDay: false, dueAt: "2026-09-23T16:00:00-03:00" },
        SP,
        now,
      ),
    ).toBe(false);
    expect(
      isOverdue(
        { ...base, allDay: false, dueAt: "2026-09-22T23:30:00-03:00" },
        SP,
        now,
      ),
    ).toBe(true);
    // NOTE: the day is the viewer's: 22:30 of the 22nd in São Paulo is already the 23rd in UTC.
    expect(
      isOverdue(
        { ...base, allDay: false, dueAt: "2026-09-22T22:30:00-03:00" },
        "UTC",
        new Date("2026-09-23T20:00:00Z"),
      ),
    ).toBe(false);
    expect(
      isOverdue(
        { ...base, allDay: false, dueAt: "2026-09-23T18:00:00-03:00" },
        SP,
        now,
      ),
    ).toBe(false);
    expect(isOverdue({ ...base, allDay: true, dueAt: null }, SP, now)).toBe(
      false,
    );
  });

  test("a whole day moves as the word tomorrow; an exact time keeps its hour on tomorrow", () => {
    expect(
      postponeToTomorrow(
        {
          startAt: null,
          dueAt: "2026-09-20T12:00:00-03:00",
          allDay: true,
          timezone: SP,
        },
        SP,
        now,
      ),
    ).toEqual({ dueAt: "tomorrow" });
    expect(
      postponeToTomorrow(
        {
          startAt: null,
          dueAt: "2026-09-20T15:00:00-03:00",
          allDay: false,
          timezone: SP,
        },
        SP,
        now,
      ),
    ).toEqual({ dueAt: "2026-09-24T15:00:00-03:00" });
    // NOTE: read from Tokyo (already the 24th there), 15:00 in São Paulo is 03:00: tomorrow for this
    // viewer is the 25th, at the 03:00 the row shows them.
    expect(
      postponeToTomorrow(
        {
          startAt: null,
          dueAt: "2026-09-20T15:00:00-03:00",
          allDay: false,
          timezone: SP,
        },
        "Asia/Tokyo",
        now,
      ),
    ).toEqual({ dueAt: "2026-09-25T03:00:00+09:00" });
  });

  test("the start moves when there is no due date, and a dateless task gets tomorrow as due", () => {
    expect(
      postponeToTomorrow(
        {
          startAt: "2026-09-23T12:00:00-03:00",
          dueAt: null,
          allDay: true,
          timezone: SP,
        },
        SP,
        now,
      ),
    ).toEqual({ startAt: "tomorrow" });
    expect(
      postponeToTomorrow(
        { startAt: null, dueAt: null, allDay: false, timezone: SP },
        SP,
        now,
      ),
    ).toEqual({ dueAt: "tomorrow" });
  });

  test("with a `reason`, the row's OWN reason wins over the guess: a task on Today by its start moves the start, not the unrelated due date", () => {
    // NOTE: a task starting today but due next week appears in Today with `reason: "start"`
    // (`todayReason` in the API). The presence-based guess alone (`task.dueAt || !task.startAt`)
    // picks `dueAt` here, since it is set, bringing an unrelated deadline forward a week while
    // leaving the start untouched, so the row reappears in Today right after the optimistic hide
    // (round 8 review).
    const task = {
      startAt: "2026-09-23T09:00:00-03:00",
      dueAt: "2026-09-30T18:00:00-03:00",
      allDay: false,
      timezone: SP,
    };
    expect(postponeToTomorrow(task, SP, now, "start")).toEqual({
      startAt: "2026-09-24T09:00:00-03:00",
    });
    // The unrelated case: `reason: "due"` (or none) still moves the due date, unchanged behavior.
    expect(postponeToTomorrow(task, SP, now, "due")).toEqual({
      dueAt: "2026-09-24T18:00:00-03:00",
    });
    expect(postponeToTomorrow(task, SP, now)).toEqual({
      dueAt: "2026-09-24T18:00:00-03:00",
    });
  });
});

describe("date words", () => {
  test("short dates: 12/set in Portuguese, Sep 12 in English, with the year only when it differs", () => {
    expect(shortDate("2026-09-12", "pt-BR", "2026-09-23")).toBe("12/set");
    expect(shortDate("2026-09-12", "en", "2026-09-23")).toBe("Sep 12");
    expect(shortDate("2025-12-01", "pt-BR", "2026-09-23")).toBe("1/dez/2025");
  });

  test("day and month in numbers, in the locale's order", () => {
    expect(numericDayMonth("2026-10-01", "pt-BR")).toBe("01/10");
    expect(numericDayMonth("2026-10-01", "en-US")).toBe("10/01");
  });

  test("relative days: today, tomorrow, yesterday, a weekday this week, else a date", () => {
    const today = "2026-09-23"; // a Wednesday
    expect(relativeDay("2026-09-23", today, "en")).toEqual({ kind: "today" });
    expect(relativeDay("2026-09-24", today, "en")).toEqual({
      kind: "tomorrow",
    });
    expect(relativeDay("2026-09-22", today, "en")).toEqual({
      kind: "yesterday",
    });
    expect(relativeDay("2026-09-26", today, "pt-BR")).toEqual({
      kind: "weekday",
      label: "sábado",
    });
    expect(relativeDay("2026-09-30", today, "en")).toEqual({
      kind: "date",
      label: "Sep 30",
    });
    expect(relativeDay("2026-09-12", today, "pt-BR")).toEqual({
      kind: "date",
      label: "12/set",
    });
  });
});
