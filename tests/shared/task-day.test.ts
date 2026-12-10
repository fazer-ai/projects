import { describe, expect, test } from "bun:test";
import { allDayBound, allDayInstant } from "@/shared/dates";
import { dayIn, taskDay } from "@/shared/task-day";

const SP = "America/Sao_Paulo";
const TOKYO = "Asia/Tokyo";

describe("taskDay (fazer-ai/projects#231)", () => {
  test("a whole day is its own zone's day for every reader, an exact time the reader's", () => {
    const noon = "2026-10-12T12:00:00-03:00";
    expect(taskDay(noon, { allDay: true, timezone: SP }, TOKYO)).toBe(
      "2026-10-12",
    );
    expect(taskDay(noon, { allDay: false, timezone: SP }, TOKYO)).toBe(
      "2026-10-13",
    );
    expect(dayIn(new Date(noon), TOKYO)).toBe("2026-10-13");
  });

  // NOTE: days are compared as strings, so the year is always four digits: `999-10-12` would sort
  // after `2026-10-12`.
  test("a year before 1000 is padded, so days still sort as strings", () => {
    const early = dayIn(new Date("0999-10-12T12:00:00Z"), "UTC");
    expect(early).toBe("0999-10-12");
    expect(early < dayIn(new Date("2026-10-12T12:00:00Z"), "UTC")).toBe(true);
  });
});

describe("allDayBound (fazer-ai/projects#231)", () => {
  const iso = (at: Date) => at.toISOString();

  test("midnight of a day in the caller's zone is midnight of the same day in the task's", () => {
    expect(
      iso(allDayBound(new Date("2026-10-13T00:00:00+09:00"), TOKYO, SP)),
    ).toBe("2026-10-13T03:00:00.000Z");
  });

  test("noon of a day in the caller's zone is noon of the same day in the task's", () => {
    expect(
      iso(allDayBound(allDayInstant("2026-10-13", TOKYO), TOKYO, SP)),
    ).toBe(iso(allDayInstant("2026-10-13", SP)));
  });

  test("before noon a bound moves to the start of its own day, after noon to the next", () => {
    expect(
      iso(allDayBound(new Date("2026-10-13T11:59:00+09:00"), TOKYO, SP)),
    ).toBe("2026-10-13T03:00:00.000Z");
    expect(
      iso(allDayBound(new Date("2026-10-13T12:01:00+09:00"), TOKYO, SP)),
    ).toBe("2026-10-14T03:00:00.000Z");
  });

  // NOTE: Codex r3 on #360. Samoa skipped 30 December 2011 (Pacific/Apia went from UTC-10 to UTC+14),
  // so that day has no noon there: a bound on the caller's noon of the 30th must fall between
  // Apia's whole days of the 29th and the 31st, never on the 31st's noon.
  test("a bound on a day the task's zone skipped falls between the days around it", () => {
    const APIA = "Pacific/Apia";
    const bound = allDayBound(new Date("2011-12-30T12:00:00Z"), "UTC", APIA);
    const before = allDayInstant("2011-12-29", APIA).getTime();
    const after = allDayInstant("2011-12-31", APIA).getTime();
    expect(before).toBeLessThan(bound.getTime());
    expect(after).toBeGreaterThan(bound.getTime());
  });

  test("every day compares with the moved bound as its noon in the caller's zone compares with the bound", () => {
    const bounds = [
      "2026-10-13T00:00:00+09:00",
      "2026-10-13T12:00:00+09:00",
      "2026-10-13T18:30:00+09:00",
      "2026-10-13T23:59:59.999+09:00",
    ].map((at) => new Date(at));
    const days = ["2026-10-12", "2026-10-13", "2026-10-14"];
    for (const bound of bounds) {
      for (const zone of [SP, "Pacific/Auckland", "UTC"]) {
        const moved = allDayBound(bound, TOKYO, zone).getTime();
        for (const day of days) {
          const read = allDayInstant(day, TOKYO).getTime();
          const stored = allDayInstant(day, zone).getTime();
          expect([stored < moved, stored === moved, stored > moved]).toEqual([
            read < bound.getTime(),
            read === bound.getTime(),
            read > bound.getTime(),
          ]);
        }
      }
    }
  });
});
