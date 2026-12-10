import { describe, expect, test } from "bun:test";
import {
  allDayInstant,
  calendarDateIn,
  formatInstant,
  parseDateValue,
  parseRelativeDate,
  type RelativeDateContext,
  resolveDateInput,
  resolveDateValue,
  resolveRelativeDate,
  toIsoWithOffset,
  weekdayOf,
} from "@/shared/dates";

function at(iso: string, timeZone: string): RelativeDateContext {
  return { timeZone, now: Temporal.Instant.from(iso) };
}

function resolved(expr: string, ctx: RelativeDateContext): string {
  const zdt = resolveRelativeDate(expr, ctx);
  if (!zdt) throw new Error(`"${expr}" did not parse`);
  return toIsoWithOffset(zdt);
}

// 22:00 on a Wednesday in São Paulo is already 01:00 on Thursday in UTC: the instant the
// "tarefa das 23:30" story is about.
const SAO_PAULO_22H = at("2026-09-23T22:00:00-03:00", "America/Sao_Paulo");
const SAME_INSTANT_UTC = at("2026-09-23T22:00:00-03:00", "UTC");

describe("resolveRelativeDate in America/Sao_Paulo", () => {
  test("every base resolves to the start of its local day, in ISO with the local offset", () => {
    expect(resolved("now", SAO_PAULO_22H)).toBe("2026-09-23T22:00:00-03:00");
    expect(resolved("today", SAO_PAULO_22H)).toBe("2026-09-23T00:00:00-03:00");
    expect(resolved("tomorrow", SAO_PAULO_22H)).toBe(
      "2026-09-24T00:00:00-03:00",
    );
    expect(resolved("yesterday", SAO_PAULO_22H)).toBe(
      "2026-09-22T00:00:00-03:00",
    );
    expect(resolved("startOfMonth", SAO_PAULO_22H)).toBe(
      "2026-09-01T00:00:00-03:00",
    );
  });

  test("the Portuguese aliases resolve exactly like their English twins", () => {
    for (const [pt, en] of [
      ["hoje", "today"],
      ["amanhã", "tomorrow"],
      ["ontem", "yesterday"],
      ["amanhã+2d", "tomorrow+2d"],
    ] as const) {
      expect(resolved(pt, SAO_PAULO_22H)).toBe(resolved(en, SAO_PAULO_22H));
    }
  });

  test("the week starts on Monday at 00:00 local, and ends at the last millisecond of Sunday", () => {
    expect(resolved("startOfWeek", SAO_PAULO_22H)).toBe(
      "2026-09-21T00:00:00-03:00",
    );
    expect(resolved("endOfWeek", SAO_PAULO_22H)).toBe(
      "2026-09-27T23:59:59.999-03:00",
    );
    expect(resolved("endOfMonth", SAO_PAULO_22H)).toBe(
      "2026-09-30T23:59:59.999-03:00",
    );
  });

  test("on a Sunday the week is still the one that began the Monday before", () => {
    const sunday = at("2026-09-27T10:00:00-03:00", "America/Sao_Paulo");
    expect(resolved("startOfWeek", sunday)).toBe("2026-09-21T00:00:00-03:00");
    expect(resolved("endOfWeek", sunday)).toBe("2026-09-27T23:59:59.999-03:00");
    const mondayMidnight = at("2026-09-28T00:00:00-03:00", "America/Sao_Paulo");
    expect(resolved("startOfWeek", mondayMidnight)).toBe(
      "2026-09-28T00:00:00-03:00",
    );
  });

  test("the offset suffix moves by local days, weeks and months", () => {
    expect(resolved("today+1d", SAO_PAULO_22H)).toBe(
      resolved("tomorrow", SAO_PAULO_22H),
    );
    expect(resolved("today-1d", SAO_PAULO_22H)).toBe(
      resolved("yesterday", SAO_PAULO_22H),
    );
    expect(resolved("today+1w", SAO_PAULO_22H)).toBe(
      "2026-09-30T00:00:00-03:00",
    );
    expect(resolved("today+1m", SAO_PAULO_22H)).toBe(
      "2026-10-23T00:00:00-03:00",
    );
    expect(resolved("now+2d", SAO_PAULO_22H)).toBe("2026-09-25T22:00:00-03:00");
    expect(resolved("now-1w", SAO_PAULO_22H)).toBe("2026-09-16T22:00:00-03:00");
    expect(resolved("startOfMonth-1m", SAO_PAULO_22H)).toBe(
      "2026-08-01T00:00:00-03:00",
    );
    expect(resolved("endOfWeek+1w", SAO_PAULO_22H)).toBe(
      "2026-10-04T23:59:59.999-03:00",
    );
    expect(resolved("today+0d", SAO_PAULO_22H)).toBe(
      resolved("today", SAO_PAULO_22H),
    );
  });

  test("endOfMonth plus a month is the end of the next month, not the same day number", () => {
    // NOTE: Adding a month to September 30 lands on October 30; the period's end is October 31.
    expect(resolved("endOfMonth+1m", SAO_PAULO_22H)).toBe(
      "2026-10-31T23:59:59.999-03:00",
    );
    expect(resolved("endOfMonth-1m", SAO_PAULO_22H)).toBe(
      "2026-08-31T23:59:59.999-03:00",
    );
    expect(resolved("endOfMonth-1d", SAO_PAULO_22H)).toBe(
      "2026-09-29T23:59:59.999-03:00",
    );
    const january31 = at("2027-01-31T12:00:00-03:00", "America/Sao_Paulo");
    expect(resolved("endOfMonth+1m", january31)).toBe(
      "2027-02-28T23:59:59.999-03:00",
    );
    expect(resolved("today+1m", january31)).toBe("2027-02-28T00:00:00-03:00");
    const december = at("2026-12-10T12:00:00-03:00", "America/Sao_Paulo");
    expect(resolved("endOfMonth", december)).toBe(
      "2026-12-31T23:59:59.999-03:00",
    );
    expect(resolved("startOfMonth+1m", december)).toBe(
      "2027-01-01T00:00:00-03:00",
    );
  });

  test("now is truncated to the millisecond, the precision the database stores", () => {
    const ctx = at("2026-09-23T22:00:00.123456789-03:00", "America/Sao_Paulo");
    expect(resolved("now", ctx)).toBe("2026-09-23T22:00:00.123-03:00");
  });
});

describe("the same instant in another time zone", () => {
  test("22:00 in São Paulo is already the next day in UTC", () => {
    expect(resolved("today", SAME_INSTANT_UTC)).toBe(
      "2026-09-24T00:00:00+00:00",
    );
    expect(resolved("tomorrow", SAME_INSTANT_UTC)).toBe(
      "2026-09-25T00:00:00+00:00",
    );
    expect(resolved("now", SAME_INSTANT_UTC)).toBe("2026-09-24T01:00:00+00:00");
  });
});

// NOTE: The United States moved clocks forward at 02:00 on 2026-03-08 and back at 02:00 on
// 2026-11-01. A day there is 23 or 25 hours long, so "tomorrow" is not "now + 24h" and a naive
// `+ 86_400_000` lands an hour off.
describe("daylight saving time is resolved by Temporal (America/New_York)", () => {
  const springForward = at("2026-03-08T12:00:00-04:00", "America/New_York");
  const fallBack = at("2026-11-01T12:00:00-05:00", "America/New_York");

  test("the day the clocks go forward is 23 hours long", () => {
    expect(resolved("today", springForward)).toBe("2026-03-08T00:00:00-05:00");
    expect(resolved("tomorrow", springForward)).toBe(
      "2026-03-09T00:00:00-04:00",
    );
    const today = resolveRelativeDate("today", springForward);
    const tomorrow = resolveRelativeDate("today+1d", springForward);
    expect(today && tomorrow && today.until(tomorrow).total("hours")).toBe(23);
  });

  test("the day the clocks go back is 25 hours long", () => {
    expect(resolved("today", fallBack)).toBe("2026-11-01T00:00:00-04:00");
    expect(resolved("tomorrow", fallBack)).toBe("2026-11-02T00:00:00-05:00");
    const today = resolveRelativeDate("today", fallBack);
    const tomorrow = resolveRelativeDate("tomorrow", fallBack);
    expect(today && tomorrow && today.until(tomorrow).total("hours")).toBe(25);
  });

  test("a week and a day offset keep the local wall-clock time across the change", () => {
    expect(resolved("now-1d", springForward)).toBe("2026-03-07T12:00:00-05:00");
    expect(resolved("startOfWeek", springForward)).toBe(
      "2026-03-02T00:00:00-05:00",
    );
    expect(resolved("endOfWeek", springForward)).toBe(
      "2026-03-08T23:59:59.999-04:00",
    );
  });

  test("a day whose midnight does not exist starts at the first instant that does", () => {
    // NOTE: Brazil still had DST in 2018, and it began AT midnight: 2018-11-04 went from 23:59:59
    // straight to 01:00, so that day started at 01:00-02:00.
    const saturdayNight = at("2018-11-03T22:00:00-03:00", "America/Sao_Paulo");
    expect(resolved("tomorrow", saturdayNight)).toBe(
      "2018-11-04T01:00:00-02:00",
    );
    expect(resolved("endOfWeek", saturdayNight)).toBe(
      "2018-11-04T23:59:59.999-02:00",
    );
  });
});

describe("parseRelativeDate", () => {
  test("accepts every base, with and without an offset, in any letter case", () => {
    for (const expr of [
      "now",
      "today",
      "hoje",
      "tomorrow",
      "amanhã",
      "yesterday",
      "ontem",
      "startOfWeek",
      "endOfWeek",
      "startOfMonth",
      "endOfMonth",
      "today+1d",
      "today-12w",
      "startOfMonth+9999m",
      "TODAY",
      "StartOfWeek",
      "AMANHÃ",
      "amanha",
      " today ",
    ]) {
      expect(`${expr}: ${parseRelativeDate(expr) !== null}`).toBe(
        `${expr}: true`,
      );
    }
  });

  test("accepts amanhã whether the tilde is precomposed or combining", () => {
    expect(parseRelativeDate("amanhã")?.base).toBe("tomorrow");
    expect(parseRelativeDate("amanhã")?.base).toBe("tomorrow");
  });

  test("refuses anything outside the grammar", () => {
    for (const expr of [
      "",
      "tomorow",
      "today+",
      "today+1",
      "today+1y",
      "now+1h",
      "today+10000d",
      "today +1d",
      "today+1d+1d",
      "+1d",
      "2026-09-23",
      "endOfYear",
    ]) {
      expect(`${expr}: ${parseRelativeDate(expr)}`).toBe(`${expr}: null`);
    }
  });

  // NOTE: `BASES` is a plain object, and every one of these is all letters, so `\p{L}+` matches
  // them and a bracket lookup finds them on `Object.prototype`: `BASES.constructor` is the `Object`
  // constructor, truthy, and used to pass as a "valid" base with no case in `resolveRelativeDate`'s
  // `switch` to handle it, an unhandled 500 instead of the 422 the DSL gives an unknown base.
  test("refuses every inherited Object.prototype member the same way", () => {
    for (const expr of [
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
      "propertyIsEnumerable",
      "toLocaleString",
    ]) {
      expect(`${expr}: ${parseRelativeDate(expr)}`).toBe(`${expr}: null`);
    }
  });

  test("the parsed form names the canonical base and a signed offset", () => {
    expect(parseRelativeDate("hoje-3w")).toEqual({
      base: "today",
      offset: { amount: -3, unit: "w" },
    });
    expect(parseRelativeDate("endOfMonth")).toEqual({
      base: "endOfMonth",
      offset: null,
    });
  });
});

describe("parseDateValue and resolveDateValue", () => {
  test("an ISO instant with an offset or Z is taken as that exact instant, in any zone", () => {
    for (const iso of ["2026-09-21T00:00:00-03:00", "2026-09-21T03:00:00Z"]) {
      const value = resolveDateValue(iso, SAME_INSTANT_UTC);
      expect(value?.kind).toBe("instant");
      expect(value?.date.toISOString()).toBe("2026-09-21T03:00:00.000Z");
    }
  });

  test("a calendar date is the start of that day in the caller's time zone", () => {
    const sp = resolveDateValue("2026-10-01", SAO_PAULO_22H);
    expect(sp?.kind).toBe("date");
    expect(sp?.iso).toBe("2026-10-01T00:00:00-03:00");
    expect(sp?.date.toISOString()).toBe("2026-10-01T03:00:00.000Z");
    expect(resolveDateValue("2026-10-01", SAME_INSTANT_UTC)?.iso).toBe(
      "2026-10-01T00:00:00+00:00",
    );
  });

  test("a relative expression resolves in the context and reports it", () => {
    const value = resolveDateValue("startOfWeek", SAO_PAULO_22H);
    expect(value?.kind).toBe("relative");
    expect(value?.iso).toBe("2026-09-21T00:00:00-03:00");
    expect(value?.date.toISOString()).toBe("2026-09-21T03:00:00.000Z");
  });

  test("the Date carries exactly the millisecond the ISO form shows", () => {
    const value = resolveDateValue("endOfWeek", SAO_PAULO_22H);
    expect(value?.date.toISOString()).toBe("2026-09-28T02:59:59.999Z");
  });

  test("refuses values that are not a date the database can hold", () => {
    for (const raw of [
      "",
      "2026-09-23T10:00:00",
      "2026-02-30",
      "2026-9-3",
      "0000-01-01",
      "0000-01-01T00:00:00Z",
      "+010000-01-01T00:00:00Z",
      "-000001-01-01T00:00:00Z",
      "23/09/2026",
      "1726000000",
      "not a date",
    ]) {
      expect(`${raw}: ${parseDateValue(raw)}`).toBe(`${raw}: null`);
    }
  });

  test("accepts the extremes of the four-digit years", () => {
    expect(parseDateValue("0001-01-01")).not.toBeNull();
    expect(parseDateValue("9999-12-31T23:59:59.999Z")).not.toBeNull();
  });
});

const SP = "America/Sao_Paulo";
// NOTE: 2026-09-23 22:30 in São Paulo is already the 24th in UTC, which is exactly the hour where a
// "today" computed on the server's clock instead of the caller's would pick the wrong day.
const LATE_EVENING_SP = new Date("2026-09-24T01:30:00Z");

describe("resolveDateInput", () => {
  test("a bare date is a whole day, anchored at noon in the task's timezone", () => {
    const result = resolveDateInput("2026-10-01", {
      callerTimezone: SP,
      taskTimezone: SP,
    });
    expect(result).toEqual({
      at: new Date("2026-10-01T15:00:00Z"),
      allDay: true,
    });
    expect(formatInstant(result?.at as Date, SP)).toBe(
      "2026-10-01T12:00:00-03:00",
    );
  });

  test("the noon anchor follows the task's timezone, not the caller's", () => {
    const result = resolveDateInput("2026-10-01", {
      callerTimezone: SP,
      taskTimezone: "Asia/Tokyo",
    });
    expect(result?.at).toEqual(new Date("2026-10-01T03:00:00Z"));
    expect(formatInstant(result?.at as Date, "Asia/Tokyo")).toBe(
      "2026-10-01T12:00:00+09:00",
    );
  });

  test("an ISO timestamp with an offset is that exact instant, not a whole day", () => {
    expect(
      resolveDateInput("2026-10-01T09:30:00-03:00", {
        callerTimezone: SP,
        taskTimezone: SP,
      }),
    ).toEqual({ at: new Date("2026-10-01T12:30:00Z"), allDay: false });
    expect(
      resolveDateInput("2026-10-01T12:30:00.250Z", {
        callerTimezone: SP,
        taskTimezone: SP,
      }),
    ).toEqual({ at: new Date("2026-10-01T12:30:00.250Z"), allDay: false });
  });

  test("today and tomorrow are computed on the CALLER's calendar, in both languages", () => {
    const options = {
      callerTimezone: SP,
      taskTimezone: SP,
      now: LATE_EVENING_SP,
    };
    const today = new Date("2026-09-23T15:00:00Z");
    const tomorrow = new Date("2026-09-24T15:00:00Z");
    for (const word of ["hoje", "today", "HOJE", " Today "]) {
      expect(resolveDateInput(word, options)).toEqual({
        at: today,
        allDay: true,
      });
    }
    for (const word of ["amanhã", "amanha", "tomorrow", "Amanhã"]) {
      expect(resolveDateInput(word, options)).toEqual({
        at: tomorrow,
        allDay: true,
      });
    }
  });

  test("the day a word names is the caller's even when the task lives in another zone", () => {
    expect(
      resolveDateInput("hoje", {
        callerTimezone: SP,
        taskTimezone: "UTC",
        now: LATE_EVENING_SP,
      }),
    ).toEqual({ at: new Date("2026-09-23T12:00:00Z"), allDay: true });
  });

  test("a caller in UTC at the same instant is already on the next day", () => {
    expect(
      resolveDateInput("today", {
        callerTimezone: "UTC",
        taskTimezone: "UTC",
        now: LATE_EVENING_SP,
      }),
    ).toEqual({ at: new Date("2026-09-24T12:00:00Z"), allDay: true });
  });

  test("anything else is refused rather than guessed", () => {
    const options = { callerTimezone: SP, taskTimezone: SP };
    for (const raw of [
      "",
      "2026-02-30",
      "2026-13-01",
      "01/10/2026",
      "2026-10-01T09:30:00",
      "next week",
      "ontem",
      "2026-10-01 09:30",
    ]) {
      expect(resolveDateInput(raw, options)).toBeNull();
    }
  });
});

// NOTE: Issue #6 reads `hoje`/`amanhã` in a task's `dueAt`, issue #8 reads them in a filter, and
// the two must never disagree about which day that is: a task created "for tomorrow" has to show up
// under `dueAt between [amanhã, amanhã+1d)` for the same caller at the same instant.
describe("a task's input and a filter read the words as the same day", () => {
  const cases: [Date, string][] = [
    [LATE_EVENING_SP, SP],
    [LATE_EVENING_SP, "UTC"],
    [new Date("2026-03-08T17:00:00Z"), "America/New_York"],
    [new Date("2018-11-04T01:30:00Z"), SP],
  ];
  for (const [now, timeZone] of cases) {
    test(`${now.toISOString()} in ${timeZone}`, () => {
      const ctx = {
        timeZone,
        now: Temporal.Instant.fromEpochMilliseconds(now.getTime()),
      };
      for (const word of [
        "hoje",
        "today",
        "amanhã",
        "amanha",
        "tomorrow",
        " Today ",
      ]) {
        const input = resolveDateInput(word, {
          callerTimezone: timeZone,
          taskTimezone: timeZone,
          now,
        });
        const dayStart = resolveDateValue(word, ctx);
        const nextDayStart = resolveRelativeDate(
          `${parseRelativeDate(word)?.base}+1d`,
          ctx,
        );
        if (!input || !dayStart || !nextDayStart) {
          throw new Error(`"${word}" did not resolve`);
        }
        expect(calendarDateIn(input.at, timeZone)).toBe(
          dayStart.iso.slice(0, 10),
        );
        expect(input.at >= dayStart.date).toBe(true);
        expect(input.at.getTime() < nextDayStart.epochMilliseconds).toBe(true);
      }
    });
  }
});

describe("formatting and anchors", () => {
  test("output is ISO with the offset of the given timezone", () => {
    const at = new Date("2026-10-01T15:00:00Z");
    expect(formatInstant(at, SP)).toBe("2026-10-01T12:00:00-03:00");
    expect(formatInstant(at, "UTC")).toBe("2026-10-01T15:00:00+00:00");
    expect(formatInstant(new Date("2026-10-01T15:00:00.120Z"), SP)).toBe(
      "2026-10-01T12:00:00.12-03:00",
    );
  });

  test("the calendar date of an instant depends on the timezone it is read in", () => {
    expect(calendarDateIn(LATE_EVENING_SP, SP)).toBe("2026-09-23");
    expect(calendarDateIn(LATE_EVENING_SP, "UTC")).toBe("2026-09-24");
  });

  test("a whole day is noon of that date in the zone", () => {
    expect(allDayInstant("2026-10-01", SP)).toEqual(
      new Date("2026-10-01T15:00:00Z"),
    );
    expect(allDayInstant("2026-10-01", "Europe/Lisbon")).toEqual(
      new Date("2026-10-01T11:00:00Z"),
    );
  });
});

describe("weekdayOf", () => {
  test("names the ISO weekday of a calendar date, in lowercase English", () => {
    expect(
      [
        "2026-09-28",
        "2026-09-29",
        "2026-09-30",
        "2026-10-01",
        "2026-10-02",
        "2026-10-03",
        "2026-10-04",
      ].map(weekdayOf),
    ).toEqual([
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ]);
  });

  test("reads the date as written, wherever the process runs", () => {
    // NOTE: `new Date("2026-10-02").getDay()` is a Thursday west of UTC, because the bare date is
    // read as UTC midnight and then shown in the local zone.
    // `bun test` runs in UTC, where that slip cannot show, so the process zone moves west here.
    const processZone = process.env.TZ;
    try {
      for (const zone of ["America/Sao_Paulo", "Pacific/Pago_Pago"]) {
        process.env.TZ = zone;
        expect(`${zone}: ${weekdayOf("2026-10-02")}`).toBe(`${zone}: friday`);
        expect(`${zone}: ${weekdayOf("2027-01-02")}`).toBe(`${zone}: saturday`);
      }
    } finally {
      if (processZone === undefined) delete process.env.TZ;
      else process.env.TZ = processZone;
    }
  });
});
