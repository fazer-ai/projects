import { describe, expect, test } from "bun:test";
import {
  isPureInterval,
  normalizeRrule,
  parseShorthand,
  RecurrenceSpecError,
  type RecurrenceSpecErrorCode,
} from "@/shared/recurrence/shorthand";

function specError(spec: string): RecurrenceSpecError {
  try {
    parseShorthand(spec);
  } catch (error) {
    if (error instanceof RecurrenceSpecError) return error;
    throw error;
  }
  throw new Error(`${JSON.stringify(spec)} was accepted`);
}

// Ported one by one from the Python engine's `tests/test_rrule.py`, names preserved. `to_rrule(spec)`
// there is `parseShorthand(spec).rrule` here.
describe("test_rrule.py", () => {
  test.each([
    ["daily", "FREQ=DAILY"],
    ["weekly", "FREQ=WEEKLY"],
    ["monthly", "FREQ=MONTHLY"],
    ["monthly-last", "FREQ=MONTHLY;BYMONTHDAY=-1"],
    ["yearly", "FREQ=YEARLY"],
    ["monthly:10", "FREQ=MONTHLY;BYMONTHDAY=10"],
    ["monthly:31", "FREQ=MONTHLY;BYMONTHDAY=31"],
    ["monthly:-1", "FREQ=MONTHLY;BYMONTHDAY=-1"],
    ["every:3d", "FREQ=DAILY;INTERVAL=3"],
    ["every:2w", "FREQ=WEEKLY;INTERVAL=2"],
  ])("test_shorthands[%s]", (spec, expected) => {
    expect(parseShorthand(spec).rrule).toBe(expected);
  });

  test.each([
    ["weekly:fr", "FREQ=WEEKLY;BYDAY=FR"],
    ["weekly:fri", "FREQ=WEEKLY;BYDAY=FR"],
    ["weekly:sex", "FREQ=WEEKLY;BYDAY=FR"],
    ["weekly:mon", "FREQ=WEEKLY;BYDAY=MO"],
    ["weekly:seg", "FREQ=WEEKLY;BYDAY=MO"],
    ["weekly:SUN", "FREQ=WEEKLY;BYDAY=SU"],
  ])("test_weekday_variants[%s]", (spec, expected) => {
    expect(parseShorthand(spec).rrule).toBe(expected);
  });

  test("test_raw_rrule_passthrough_uppercased", () => {
    expect(parseShorthand("freq=monthly;byday=-1fr").rrule).toBe(
      "FREQ=MONTHLY;BYDAY=-1FR",
    );
  });

  test.each([
    "",
    "xpto",
    "monthly:0",
    "monthly:32",
    "monthly:abc",
    "weekly:xx",
    "every:5",
    "every:3m",
  ])("test_invalid_raises[%p]", (spec) => {
    expect(() => parseShorthand(spec)).toThrow(RecurrenceSpecError);
  });

  // NOTE: `SHORTHANDS`/`WEEKDAY_NAMES` are plain objects looked up by a user-supplied string; a bare
  // `SHORTHANDS[key]` inherits from `Object.prototype` for a key spelled like one of its own own
  // properties, resolving to a Function instead of `undefined` and reaching `isPureInterval`'s
  // `.split(";")` a few calls up, which threw a raw `TypeError` (a 500) instead of the 422 every
  // other malformed spec gets (measured against the pre-fix code).
  test.each([
    "constructor!",
    "__proto__!",
    "toString!",
    "hasOwnProperty!",
    "weekly:constructor",
    "weekly:__proto__",
  ])(
    "a shorthand spelled like an Object.prototype property is refused, not a 500[%p]",
    (spec) => {
      expect(() => parseShorthand(spec)).toThrow(RecurrenceSpecError);
    },
  );
});

describe("weekday names", () => {
  test.each([
    ["weekly:sexta", "FR"],
    ["weekly:sexta-feira", "FR"],
    ["weekly:Sexta-Feira", "FR"],
    ["weekly:segunda", "MO"],
    ["weekly:terça", "TU"],
    ["weekly:terca-feira", "TU"],
    ["weekly:quarta", "WE"],
    ["weekly:quinta-feira", "TH"],
    ["weekly:sábado", "SA"],
    ["weekly:sabado", "SA"],
    ["weekly:SÁB", "SA"],
    ["weekly:domingo", "SU"],
    ["weekly:friday", "FR"],
    ["weekly:Thursday", "TH"],
    ["weekly: qui ", "TH"],
  ])("%s is BYDAY=%s", (spec, day) => {
    expect(parseShorthand(spec).rrule).toBe(`FREQ=WEEKLY;BYDAY=${day}`);
  });

  test("a weekday name that only looks like one is refused", () => {
    for (const spec of [
      "weekly:sexy",
      "weekly:feira",
      "weekly:",
      "weekly:fr,mo",
    ]) {
      expect(`${spec}: ${specError(spec).code}`).toBe(`${spec}: weekday`);
    }
  });
});

describe("the ! suffix (FROM_COMPLETION)", () => {
  test.each([
    ["daily!", "FREQ=DAILY"],
    ["weekly!", "FREQ=WEEKLY"],
    ["monthly!", "FREQ=MONTHLY"],
    ["yearly!", "FREQ=YEARLY"],
    ["every:30d!", "FREQ=DAILY;INTERVAL=30"],
    ["every:2w!", "FREQ=WEEKLY;INTERVAL=2"],
    ["every!:30d", "FREQ=DAILY;INTERVAL=30"],
    ["FREQ=DAILY;INTERVAL=3!", "FREQ=DAILY;INTERVAL=3"],
  ])("%s counts from the completion", (spec, rrule) => {
    expect(parseShorthand(spec)).toMatchObject({
      rrule,
      mode: "FROM_COMPLETION",
    });
  });

  test("without the suffix the series is anchored on the calendar", () => {
    expect(parseShorthand("every:30d").mode).toBe("CALENDAR");
    expect(parseShorthand("weekly:sex").mode).toBe("CALENDAR");
    expect(parseShorthand("FREQ=DAILY").mode).toBe("CALENDAR");
  });

  // NOTE: "every Friday, counted from when I finished" has no meaning: the day is fixed by the
  // calendar, so re-anchoring on the completion either changes nothing or silently drifts it.
  test.each([
    "weekly:sex!",
    "weekly:fri!",
    "monthly:10!",
    "monthly-last!",
    "FREQ=MONTHLY;BYDAY=-1TH!",
    "FREQ=DAILY;COUNT=3!",
  ])(
    "%s is refused: only a pure interval can count from the completion",
    (spec) => {
      expect(specError(spec).code).toBe("from_completion");
    },
  );

  test("the suffix alone is an empty spec", () => {
    expect(specError("!").code).toBe("empty");
  });
});

describe("the normalized shorthand kept next to the rule", () => {
  test("is the spec as typed, trimmed and lowercased, with the suffix in its canonical place", () => {
    expect(parseShorthand("  Weekly:SEX ").shorthand).toBe("weekly:sex");
    expect(parseShorthand("every:30d!").shorthand).toBe("every:30d!");
    expect(parseShorthand("every!:30d").shorthand).toBe("every:30d!");
  });

  test("is null for a raw RRULE, which is kept as the rule itself", () => {
    expect(parseShorthand("FREQ=MONTHLY;BYDAY=-1TH").shorthand).toBeNull();
  });
});

describe("interval shorthands", () => {
  test("every:Nd needs at least one day", () => {
    expect(specError("every:0d").code).toBe("interval");
    expect(specError("every:-2d").code).toBe("interval");
    expect(specError("every:d").code).toBe("interval");
  });

  // NOTE: Same ceiling as raw RRULE's own `INTERVAL` (`PART_CHECKS` in shorthand.ts), which caps at
  // 6 digits. Without it, `Number(match[1])` on a longer digit string exceeds
  // `Number.MAX_SAFE_INTEGER` and stringifies back as exponential notation (`"1e+21"`), which
  // `parseInt` then silently reads as `1`: the request looks refused-or-accepted consistently, but
  // what actually runs is a DAILY rule with no interval at all, not the (nonsensical) one asked for.
  test("every:Nd refuses an interval longer than raw RRULE's own INTERVAL allows", () => {
    expect(specError("every:9999999d").code).toBe("interval");
    expect(specError(`every:${"9".repeat(21)}d`).code).toBe("interval");
    expect(parseShorthand("every:999999d").rrule).toBe(
      "FREQ=DAILY;INTERVAL=999999",
    );
  });

  test("monthly:DD accepts the negative days counted from the end", () => {
    expect(parseShorthand("monthly:-31").rrule).toBe(
      "FREQ=MONTHLY;BYMONTHDAY=-31",
    );
    expect(specError("monthly:-32").code).toBe("month_day");
    expect(specError("monthly:1.5").code).toBe("month_day");
  });

  test("an unknown keyword names the grammar", () => {
    const error = specError("fortnightly");
    expect(error.code).toBe("unknown");
    expect(error.message).toContain("monthly-last");
  });

  test("the error carries the fragment it refused", () => {
    expect(
      [
        "fortnightly",
        "monthly:40",
        "weekly:xyz",
        "every:3m",
        " Weekly:Sex! ",
      ].map((spec) => specError(spec).input),
    ).toEqual(["fortnightly", "40", "xyz", "3m", "Weekly:Sex!"]);
  });
});

describe("raw RRULE", () => {
  test("keeps the part order and strips an iCalendar RRULE: prefix", () => {
    expect(parseShorthand("interval=2;freq=weekly;byday=mo,we").rrule).toBe(
      "INTERVAL=2;FREQ=WEEKLY;BYDAY=MO,WE",
    );
    expect(parseShorthand("RRULE:FREQ=MONTHLY;BYDAY=-1TH").rrule).toBe(
      "FREQ=MONTHLY;BYDAY=-1TH",
    );
  });

  test("accepts the parts that select days", () => {
    for (const rrule of [
      "FREQ=MONTHLY;BYDAY=-1TH",
      "FREQ=MONTHLY;BYDAY=TU;BYSETPOS=-1",
      "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1",
      "FREQ=YEARLY;BYMONTH=3;BYDAY=2MO",
      "FREQ=YEARLY;BYMONTH=1;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      "FREQ=WEEKLY;WKST=SU;BYDAY=SU",
      "FREQ=DAILY;COUNT=3",
      "FREQ=DAILY;UNTIL=20261231",
      "FREQ=DAILY;UNTIL=20261231T235959Z",
    ]) {
      expect(parseShorthand(rrule).rrule).toBe(rrule);
    }
  });

  test.each([
    ["FREQ=HOURLY", "sub-daily"],
    ["FREQ=MINUTELY", "sub-daily"],
    ["FREQ=DAILY;BYHOUR=9", "BYHOUR"],
    ["FREQ=DAILY;DTSTART=20260101", "DTSTART"],
    ["FREQ=DAILY;FOO=1", "FOO"],
    ["FREQ=DAILY;FREQ=WEEKLY", "FREQ"],
    ["FREQ=DAILY;COUNT=3;UNTIL=20261231", "COUNT"],
    ["FREQ=MONTHLY;BYMONTHDAY=40", "BYMONTHDAY"],
    ["FREQ=MONTHLY;BYMONTHDAY=0", "BYMONTHDAY"],
    ["FREQ=WEEKLY;BYDAY=XX", "BYDAY"],
    ["FREQ=MONTHLY;BYDAY=0MO", "BYDAY"],
    ["FREQ=YEARLY;BYMONTH=13", "BYMONTH"],
    ["FREQ=MONTHLY;BYSETPOS=0;BYDAY=MO", "BYSETPOS"],
    ["FREQ=DAILY;INTERVAL=0", "INTERVAL"],
    ["FREQ=DAILY;COUNT=1.5", "COUNT"],
    ["FREQ=DAILY;UNTIL=2026-12-31", "UNTIL"],
    ["FREQ=DAILY;UNTIL=20261301", "UNTIL"],
    ["FREQ=DAILY;UNTIL=20261232", "UNTIL"],
    ["FREQ=DAILY;UNTIL=20261231T240000Z", "UNTIL"],
    ["FREQ=WEEKLY;WKST=XX", "WKST"],
    ["FREQ=FORTNIGHTLY", "FREQ"],
    ["FREQ=DAILY;;INTERVAL=2", "empty part"],
    ["FREQ=DAILY;INTERVAL", "INTERVAL"],
    // NOTE: `BYYEARDAY` is refused outright (not in `PART_CHECKS`): with `BYDAY` alongside it,
    // rrule-temporal 2.2.6 ignores `BYDAY` entirely (measured: `FREQ=YEARLY;BYYEARDAY=1;BYDAY=MO`
    // with dtstart=2026-01-01 previewed January 1st every year regardless of its weekday).
    ["FREQ=YEARLY;BYYEARDAY=100", "BYYEARDAY"],
    ["FREQ=YEARLY;BYYEARDAY=1;BYDAY=MO", "BYYEARDAY"],
    // NOTE: rrule-temporal has no fallback for BYWEEKNO's own RFC 5545 default (dtstart's weekday)
    // and instead mis-expands the week, silently skipping days it should include (measured:
    // FREQ=YEARLY;BYWEEKNO=1 answered 2026-01-01, then 2027-01-07/08, skipping 2026-01-02..04
    // entirely). Superseded round 11's narrower "BYWEEKNO requires BYDAY" with a stronger rule:
    // BYWEEKNO is refused outright now (also not in `PART_CHECKS`), with or without BYDAY.
    ["FREQ=YEARLY;BYWEEKNO=1", "BYWEEKNO"],
    ["FREQ=YEARLY;BYWEEKNO=1;BYDAY=MO", "BYWEEKNO"],
    // NOTE: `BYMONTHDAY` with `BYDAY` under YEARLY is refused as an unsupported combination: the
    // library ignores `BYMONTHDAY` when `BYDAY` is also present (measured:
    // `FREQ=YEARLY;BYMONTHDAY=31;BYDAY=-1FR` with dtstart=2026-01-01 answered December 25th, 2026,
    // not the last Friday that is ALSO the 31st).
    ["FREQ=YEARLY;BYMONTHDAY=31;BYDAY=-1FR", "does not support"],
    // NOTE: DAILY and WEEKLY accept no BY* selector combining with BYMONTH/BYMONTHDAY at all; only
    // the shapes the engine's own table test (engine.test.ts) verifies against fixed dates.
    ["FREQ=DAILY;BYMONTH=1", "does not support"],
    ["FREQ=WEEKLY;BYMONTHDAY=1", "does not support"],
    // NOTE: a position only means something under MONTHLY/YEARLY: a week has exactly one of each
    // weekday, so "the 2nd Friday of the week" is not a thing.
    ["FREQ=WEEKLY;BYDAY=2FR", "BYDAY"],
    // NOTE: BYSETPOS already picks which of BYDAY's matches counts; a positioned BYDAY item on top of
    // it doubles up on the same job.
    ["FREQ=MONTHLY;BYDAY=2FR;BYSETPOS=-1", "BYDAY"],
  ])("%s is refused (%s)", (rrule, mentioned) => {
    const error = specError(rrule);
    expect(error.code).toBe("rrule");
    expect(error.message).toContain(mentioned);
  });

  test("normalizeRrule takes only a raw rule, never a shorthand", () => {
    expect(normalizeRrule("freq=daily;interval=2")).toBe(
      "FREQ=DAILY;INTERVAL=2",
    );
    expect(() => normalizeRrule("daily")).toThrow(RecurrenceSpecError);
    expect(() => normalizeRrule("INTERVAL=2")).toThrow(RecurrenceSpecError);
  });
});

describe("isPureInterval", () => {
  test("is true only for FREQ with an optional INTERVAL", () => {
    expect(isPureInterval("FREQ=DAILY")).toBe(true);
    expect(isPureInterval("FREQ=DAILY;INTERVAL=30")).toBe(true);
    expect(isPureInterval("INTERVAL=2;FREQ=WEEKLY")).toBe(true);
    expect(isPureInterval("FREQ=WEEKLY;BYDAY=FR")).toBe(false);
    expect(isPureInterval("FREQ=MONTHLY;BYMONTHDAY=-1")).toBe(false);
    expect(isPureInterval("FREQ=DAILY;COUNT=3")).toBe(false);
  });
});

describe("error codes", () => {
  test("every refusal carries one of the documented codes", () => {
    const codes: Record<string, RecurrenceSpecErrorCode> = {
      "": "empty",
      "   ": "empty",
      xpto: "unknown",
      "monthly:0": "month_day",
      "weekly:xx": "weekday",
      "every:3m": "interval",
      "FREQ=HOURLY": "rrule",
      "weekly:sex!": "from_completion",
    };
    for (const [spec, code] of Object.entries(codes)) {
      expect(`${JSON.stringify(spec)}: ${specError(spec).code}`).toBe(
        `${JSON.stringify(spec)}: ${code}`,
      );
    }
  });
});

// NOTE: The parser is shared with the browser (the task UI previews a spec while it is typed), so it
// must stay a leaf: no `node:*`, no application module, no date library.
describe("isomorphism", () => {
  test("shorthand.ts imports nothing", async () => {
    const source = await Bun.file(
      new URL(
        "../../../../../src/shared/recurrence/shorthand.ts",
        import.meta.url,
      ).pathname,
    ).text();
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });
});
