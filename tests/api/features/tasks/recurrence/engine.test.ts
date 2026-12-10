import { describe, expect, test } from "bun:test";
import { RRuleTemporal } from "rrule-temporal";
import {
  anchorFor,
  type CompletedOccurrence,
  nextOccurrence,
  nextUnusedOccurrence,
  previewOccurrences,
  type RecurrenceRule,
  rescheduleOnComplete,
  upcomingOccurrences,
} from "@/api/features/tasks/recurrence/engine";
import {
  parseShorthand,
  RecurrenceSpecError,
} from "@/shared/recurrence/shorthand";

const TZ = "America/Sao_Paulo";

const date = (iso: string) => Temporal.PlainDate.from(iso);
const local = (iso: string, timeZone = TZ) =>
  Temporal.PlainDateTime.from(iso).toZonedDateTime(timeZone);
const ymd = (
  value: Temporal.ZonedDateTime | Temporal.PlainDate | null | undefined,
) => (value ? [value.year, value.month, value.day] : null);

function ruleFor(
  spec: string,
  dtstart: string,
  overrides: Partial<RecurrenceRule> = {},
): RecurrenceRule {
  const { rrule, mode } = parseShorthand(spec);
  return {
    rrule,
    mode,
    dtstart: date(dtstart),
    timeZone: TZ,
    offsetDays: 0,
    ...overrides,
  };
}

// NOTE: `_next(spec, anchor, after)` in test_next_occurrence.py: both dates are naive local noons,
// which is what `anchorFor` builds.
function next(spec: string, anchor: string, after: string) {
  return nextOccurrence(ruleFor(spec, anchor), anchorFor(date(after), TZ));
}

// Ported one by one from the Python engine's `tests/test_next_occurrence.py`, names preserved.
describe("test_next_occurrence.py", () => {
  test.each([
    ["2026-06-30", [2026, 7, 31]], // julho tem 31
    ["2027-01-31", [2027, 2, 28]], // fev NÃO bissexto -> 28 (não 03/mar)
    ["2027-02-28", [2027, 3, 31]],
    ["2028-01-31", [2028, 2, 29]], // 2028 bissexto -> 29
    ["2026-11-30", [2026, 12, 31]],
  ])("test_monthly_last_never_overflows[%s]", (after, expected) => {
    expect(ymd(next("monthly-last", "2026-06-30", after))).toEqual(expected);
  });

  test.each([
    ["2027-01-31", [2027, 3, 31]], // pula fev (sem dia 31)
    ["2027-03-31", [2027, 5, 31]], // pula abr
  ])("test_monthly_day31_skips_short_months[%s]", (after, expected) => {
    const nx = next("monthly:31", "2027-01-31", after);
    expect(ymd(nx)).toEqual(expected);
    expect(nx?.day).toBe(31); // nunca vira dia 1/3
  });

  test("test_monthly_day30_skips_february", () => {
    expect(ymd(next("monthly:30", "2027-01-30", "2027-01-30"))).toEqual([
      2027, 3, 30,
    ]);
  });

  test("test_edit_one_occurrence_does_not_drift_series", () => {
    // vence dia 1; usuário empurrou ESTA ocorrência pro dia 3; a próxima continua no dia 1.
    expect(ymd(next("monthly:1", "2026-06-01", "2026-06-03"))).toEqual([
      2026, 7, 1,
    ]);
  });

  test("test_weekly_friday", () => {
    const nx = next("weekly:fri", "2026-06-12", "2026-06-12"); // 12/06/2026 é sexta
    expect(nx?.dayOfWeek).toBe(5);
    expect(ymd(nx)).toEqual([2026, 6, 19]);
  });

  test("test_every_2_days", () => {
    expect(ymd(next("every:2d", "2026-06-01", "2026-06-01"))).toEqual([
      2026, 6, 3,
    ]);
  });
});

// Ported one by one from the Python engine's `tests/test_offset.py`, names preserved. The anchor case is
// "terça antes da última quinta": the last Thursday (BYDAY=-1TH) moved back two days.
describe("test_offset.py", () => {
  const LAST_THU = "FREQ=MONTHLY;BYDAY=-1TH";
  const DT = "2026-01-01";
  const lastThursday = (offsetDays: number) =>
    ruleFor(LAST_THU, DT, { offsetDays });

  test.each([
    ["2026-06-09", [2026, 6, 23]], // última quinta jun=25 -> terça 23
    ["2026-06-23", [2026, 7, 28]], // última quinta jul=30 -> terça 28
    ["2026-12-01", [2026, 12, 29]], // última quinta dez=31 -> terça 29
  ])("test_tuesday_before_last_thursday[%s]", (after, expected) => {
    const nx = nextOccurrence(lastThursday(-2), anchorFor(date(after), TZ));
    expect(ymd(nx)).toEqual(expected);
    expect(nx?.dayOfWeek).toBe(2); // sempre uma terça
  });

  // NOTE: `next_occurrence` in Python is the library's answer with no offset logic around it, so
  // the plain side here is rrule-temporal itself, evaluated in the real zone and handed Bun's
  // native Temporal, against the engine's wall-clock evaluation.
  test("test_offset_zero_matches_plain", () => {
    const rrule = parseShorthand("monthly:10").rrule;
    const plain = new RRuleTemporal({
      rruleString: rrule,
      dtstart: anchorFor(date(DT), TZ),
      temporal: Temporal,
    }).next(anchorFor(date("2026-06-09"), TZ));
    expect(plain).toBeInstanceOf(Temporal.ZonedDateTime);
    const withOffset = nextOccurrence(
      ruleFor("monthly:10", DT),
      anchorFor(date("2026-06-09"), TZ),
    );
    expect(withOffset?.toString()).toBe(plain?.toString());
    expect(withOffset?.toString()).toBe(
      "2026-06-10T12:00:00-03:00[America/Sao_Paulo]",
    );
  });

  test("test_positive_offset", () => {
    const nx = nextOccurrence(
      lastThursday(1),
      anchorFor(date("2026-06-09"), TZ),
    ); // última quinta + 1 = sexta 26
    expect(ymd(nx)).toEqual([2026, 6, 26]);
    expect(nx?.dayOfWeek).toBe(5);
  });

  test("test_offset_never_lands_after_last_thursday_over_120_months", () => {
    let month = Temporal.PlainYearMonth.from("2026-01");
    let checked = 0;
    for (let i = 0; i < 120; i++) {
      let lastThu = month.toPlainDate({ day: month.daysInMonth });
      while (lastThu.dayOfWeek !== 4) lastThu = lastThu.subtract({ days: 1 });
      const ref = anchorFor(month.toPlainDate({ day: 1 }), TZ);
      const nx = nextOccurrence(lastThursday(-2), ref)?.toPlainDate();
      // a ocorrência do mês corrente cai 2 dias antes da última quinta daquele mês
      if (nx && nx.year === month.year && nx.month === month.month) {
        expect(Temporal.PlainDate.compare(nx, lastThu)).toBeLessThanOrEqual(0);
        expect(nx.until(lastThu).days).toBe(2);
        checked += 1;
      }
      month = month.add({ months: 1 });
    }
    // NOTE: not in the original, which would pass vacuously if no month ever matched.
    expect(checked).toBe(120);
  });
});

// Ported from the Python engine's `tests/test_dates_store.py`. The Python anchor is a naive datetime; here
// it is the same wall clock pinned to the rule's zone, never shifted through UTC.
describe("test_dates_store.py", () => {
  test("test_anchor_naive_noon", () => {
    const a = anchorFor(date("2026-06-30"), TZ);
    expect([a.year, a.month, a.day, a.hour]).toEqual([2026, 6, 30, 12]);
    expect(a.timeZoneId).toBe(TZ);
    expect(a.toString()).toBe("2026-06-30T12:00:00-03:00[America/Sao_Paulo]");
  });
});

// Ported from the Python engine's `tests/test_engine_flow.py`, names preserved. There the poller found the
// task done and rescheduled it; here the roll runs inside `complete`, through `rescheduleOnComplete`.
// `cmd_set` anchored dtstart on the local date of the due date, and `poll_once(now=...)` is the
// completion instant (a naive local time).
describe("test_engine_flow.py", () => {
  test("test_poll_reschedules_done_task_to_next_occurrence", () => {
    const rolled = rescheduleOnComplete(ruleFor("monthly-last", "2026-06-30"), {
      dueAt: Temporal.Instant.from("2026-06-30T15:00:00Z"), // 12:00 -03:00, último dia de junho
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-06-30T09:00"),
    });
    expect([rolled?.dueAt?.month, rolled?.dueAt?.day]).toEqual([7, 31]); // último dia de julho
  });

  test("test_poll_advances_period_when_due_before_noon", () => {
    const rolled = rescheduleOnComplete(ruleFor("monthly-last", "2026-06-30"), {
      dueAt: Temporal.Instant.from("2026-06-30T07:00:00Z"), // 04:00 -03:00, último dia de junho
      startAt: null,
      allDay: false,
      timezone: TZ,
      now: local("2026-06-30T09:00"), // concluída de manhã
    });
    // pula pro último dia de julho, não fica em 30/jun
    expect([rolled?.dueAt?.month, rolled?.dueAt?.day]).toEqual([7, 31]);
  });

  test("test_poll_does_not_reschedule_into_past_when_overdue", () => {
    const rolled = rescheduleOnComplete(ruleFor("monthly-last", "2026-04-30"), {
      dueAt: Temporal.Instant.from("2026-04-30T15:00:00Z"), // último dia de abril, 12:00
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-06-30T09:00"),
    });
    // próximo último-dia no futuro, não 30/jun (hoje)
    expect([rolled?.dueAt?.month, rolled?.dueAt?.day]).toEqual([7, 31]);
  });

  // NOTE: Only the engine half ports here: the rule `set` builds (raw RRULE kept, offset -2) seeds a
  // Tuesday. Persisting it is the job of `PUT /tasks/:id/recurrence`, whose integration test carries
  // the "stored" half. Like the original, it runs on the real clock: the invariant holds on any day.
  test("test_set_offset_stored_and_seed_sets_due", () => {
    const now = Temporal.Now.zonedDateTimeISO(TZ);
    const rule = ruleFor(
      "FREQ=MONTHLY;BYDAY=-1TH",
      now.toPlainDate().toString(),
      {
        offsetDays: -2,
      },
    );
    expect(rule.rrule).toBe("FREQ=MONTHLY;BYDAY=-1TH");
    expect(rule.offsetDays).toBe(-2);
    const seeded = nextOccurrence(rule, now);
    expect(seeded).not.toBeNull();
    expect(seeded?.dayOfWeek).toBe(2); // semeou numa terça (antes da última quinta)
  });
});

describe("rescheduleOnComplete", () => {
  // The case that motivated the whole design: the task is due on the 1st, this month's delivery was
  // pushed to the 25th by editing the due date, and finishing it on the 25th must bring back the 1st.
  test("moving this occurrence's due date does not move the next one", () => {
    const rule = ruleFor("monthly:1", "2026-10-01");
    const rolled = rescheduleOnComplete(rule, {
      dueAt: local("2026-10-25T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-10-25T16:30"),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-11-01T12:00:00-03:00[America/Sao_Paulo]",
    );
    expect(rolled?.dtstart.toString()).toBe("2026-10-01");
  });

  // NOTE: `monthly:1` pins the day with BYMONTHDAY, so it cannot tell whether the series is read from
  // dtstart or from the current due date. A rule with no BY part takes its day from the anchor.
  test("a rule that takes its day from the anchor ignores the moved due date too", () => {
    const pushed = {
      dueAt: local("2026-10-25T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-10-25T16:30"),
    };
    expect(
      rescheduleOnComplete(
        ruleFor("monthly", "2026-10-01"),
        pushed,
      )?.dueAt?.toString(),
    ).toBe("2026-11-01T12:00:00-03:00[America/Sao_Paulo]");
    expect(
      rescheduleOnComplete(
        ruleFor("every:2w", "2026-10-01"),
        pushed,
      )?.dueAt?.toString(),
    ).toBe("2026-10-29T12:00:00-03:00[America/Sao_Paulo]");
  });

  test("an occurrence overdue for two months rolls into the future, never into a skipped month", () => {
    const rule = ruleFor("monthly:10", "2026-07-10");
    const overdue = {
      dueAt: local("2026-07-10T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
    };
    expect(
      rescheduleOnComplete(rule, {
        ...overdue,
        now: local("2026-09-23T10:00"),
      })?.dueAt?.toString(),
    ).toBe("2026-10-10T12:00:00-03:00[America/Sao_Paulo]");
    expect(
      rescheduleOnComplete(rule, {
        ...overdue,
        now: local("2026-09-05T10:00"),
      })?.dueAt?.toString(),
    ).toBe("2026-09-10T12:00:00-03:00[America/Sao_Paulo]");
  });

  test("finishing early still moves to the next period, not to the current one", () => {
    const rolled = rescheduleOnComplete(ruleFor("monthly-last", "2026-06-30"), {
      dueAt: local("2026-06-30T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-06-27T08:00"),
    });
    expect(ymd(rolled?.dueAt)).toEqual([2026, 7, 31]);
  });

  test("keeps the time of day when the task is not all-day", () => {
    // daily at 04:00, done at 05:00 the same day: tomorrow at 04:00, not today at noon
    const rolled = rescheduleOnComplete(ruleFor("daily", "2026-10-05"), {
      dueAt: local("2026-10-05T04:00"),
      startAt: null,
      allDay: false,
      timezone: TZ,
      now: local("2026-10-05T05:00"),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-10-06T04:00:00-03:00[America/Sao_Paulo]",
    );
  });

  test("an all-day task lands on the local noon of the next occurrence", () => {
    const rolled = rescheduleOnComplete(ruleFor("weekly:sex", "2026-09-18"), {
      dueAt: local("2026-09-18T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-09-18T21:00"),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-09-25T12:00:00-03:00[America/Sao_Paulo]",
    );
  });

  // NOTE: The convention stores an all-day date at noon in the TASK's zone; a rule in another zone
  // (or a row written before the convention) sees some other hour, and the roll still lands on noon.
  test("an all-day task lands on the anchor noon even when its stored time is not noon", () => {
    const rolled = rescheduleOnComplete(ruleFor("daily", "2026-10-05"), {
      dueAt: local("2026-10-05T00:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-10-05T08:00"),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-10-06T12:00:00-03:00[America/Sao_Paulo]",
    );
  });

  test("startAt moves with dueAt by the same duration", () => {
    const rolled = rescheduleOnComplete(ruleFor("monthly-last", "2026-06-30"), {
      dueAt: local("2026-06-30T18:00"),
      startAt: local("2026-06-28T09:00"),
      allDay: false,
      timezone: TZ,
      now: local("2026-06-30T20:00"),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-07-31T18:00:00-03:00[America/Sao_Paulo]",
    );
    expect(rolled?.startAt?.toString()).toBe(
      "2026-07-29T09:00:00-03:00[America/Sao_Paulo]",
    );
  });

  test("a task with only a start date rolls the start date", () => {
    const rolled = rescheduleOnComplete(ruleFor("weekly:seg", "2026-09-21"), {
      dueAt: null,
      startAt: local("2026-09-21T08:30"),
      allDay: false,
      timezone: TZ,
      now: local("2026-09-21T11:00"),
    });
    expect(rolled?.startAt?.toString()).toBe(
      "2026-09-28T08:30:00-03:00[America/Sao_Paulo]",
    );
    expect(rolled?.dueAt).toBeNull();
  });

  test("keeps the local hour across a daylight-saving change", () => {
    const NY = "America/New_York";
    const rule = ruleFor("daily", "2026-03-07", { timeZone: NY });
    // 2026-03-08 is the spring-forward Sunday in New York: 09:00 is -05:00 the day before, -04:00 after
    const timed = rescheduleOnComplete(rule, {
      dueAt: local("2026-03-07T09:00", NY),
      startAt: local("2026-03-06T09:00", NY),
      allDay: false,
      timezone: NY,
      now: local("2026-03-07T10:00", NY),
    });
    expect(timed?.dueAt?.toString()).toBe(
      "2026-03-08T09:00:00-04:00[America/New_York]",
    );
    expect(timed?.startAt?.toString()).toBe(
      "2026-03-07T09:00:00-05:00[America/New_York]",
    );
    const allDay = rescheduleOnComplete(rule, {
      dueAt: local("2026-03-07T12:00", NY),
      startAt: null,
      allDay: true,
      timezone: NY,
      now: local("2026-03-07T13:00", NY),
    });
    expect(allDay?.dueAt?.toString()).toBe(
      "2026-03-08T12:00:00-04:00[America/New_York]",
    );
  });

  // NOTE: Pacific/Kiritimati (UTC+14) placed at noon is already the next calendar day in UTC. A
  // rule kept in UTC must still advance the task by a real day, not collapse back onto the instant
  // it started from (measured: reading the current day through the rule's zone put it a day early,
  // so the "next" day the rule found was the task's OWN day, and placing it at noon in the task's
  // zone landed on the exact same instant).
  test("an all-day task straddles a day boundary between its own zone and the rule's", () => {
    const KIRITIMATI = "Pacific/Kiritimati";
    const due = local("2026-10-01T12:00", KIRITIMATI);
    const rule = ruleFor("daily", "2026-09-01", { timeZone: "UTC" });
    const rolled = rescheduleOnComplete(rule, {
      dueAt: due,
      startAt: null,
      allDay: true,
      timezone: KIRITIMATI,
      now: due,
    });
    expect(rolled?.dueAt).not.toBeNull();
    expect(rolled?.dueAt?.epochMilliseconds).toBeGreaterThan(
      due.epochMilliseconds,
    );
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-10-02T12:00:00+14:00[Pacific/Kiritimati]",
    );
  });

  test("every!:30d re-anchors dtstart on the local date of the completion", () => {
    const rule = ruleFor("every:30d!", "2026-09-01");
    expect(rule.mode).toBe("FROM_COMPLETION");
    const task = {
      dueAt: local("2026-10-01T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
    };
    const rolled = rescheduleOnComplete(rule, {
      ...task,
      now: local("2026-10-15T18:00"),
    });
    expect(rolled?.dtstart.toString()).toBe("2026-10-15");
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-11-14T12:00:00-03:00[America/Sao_Paulo]",
    );
    // 22:00 in São Paulo is already the 16th in UTC; the completion date is the rule's local one
    const lateNight = rescheduleOnComplete(rule, {
      ...task,
      now: Temporal.Instant.from("2026-10-16T01:00:00Z"),
    });
    expect(lateNight?.dtstart.toString()).toBe("2026-10-15");
    // the calendar twin keeps its anchor: 2026-09-01 + 60 days
    const calendar = rescheduleOnComplete(ruleFor("every:30d", "2026-09-01"), {
      ...task,
      now: local("2026-10-15T18:00"),
    });
    expect(calendar?.dtstart.toString()).toBe("2026-09-01");
    expect(ymd(calendar?.dueAt)).toEqual([2026, 10, 31]);
  });

  // NOTE: The test above never actually exercises "the rule's zone" as distinct from "the task's":
  // its rule and its all-day task share the same TZ, so reading the completion date through either
  // zone agrees by coincidence. This one gives them different zones on purpose. fazer-ai/projects#46:
  // an all-day task counts from the day it was completed on its OWN calendar, the same calendar
  // CALENDAR mode already reads its dates on; anchoring on the rule's day was what moved the next
  // date a day off whenever the two zones disagreed on the date.
  test("every!:30d on an all-day task anchors on the task's own calendar, not the rule's zone", () => {
    const rule = ruleFor("every:30d!", "2026-09-01", { timeZone: "UTC" });
    expect(rule.mode).toBe("FROM_COMPLETION");
    const task = {
      dueAt: local("2026-10-01T12:00", TZ),
      startAt: null,
      allDay: true,
      timezone: TZ,
    };
    // 01:00 UTC on the 16th is still 22:00 on the 15th in São Paulo (-03:00), the day the person
    // completed it on: 30 days from the 15th is 14/Nov.
    const rolled = rescheduleOnComplete(rule, {
      ...task,
      now: Temporal.Instant.from("2026-10-16T01:00:00Z"),
    });
    expect(rolled?.dtstart.toString()).toBe("2026-10-15");
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-11-14T12:00:00-03:00[America/Sao_Paulo]",
    );
  });

  // NOTE: fazer-ai/projects#46, the issue's own case the other way round: a rule in a zone AHEAD of
  // the all-day task's. Completed on its due day, on time, a daily task must come back tomorrow; it
  // used to skip to the day after, since the completion read as tomorrow in the rule's zone.
  test("daily! with the rule's zone ahead of the all-day task's comes back the next day, not two days later", () => {
    const rule = ruleFor("daily!", "2026-09-01", {
      timeZone: "Pacific/Kiritimati",
    });
    const due = local("2026-10-14T12:00", "UTC");
    const rolled = rescheduleOnComplete(rule, {
      dueAt: due,
      startAt: null,
      allDay: true,
      timezone: "UTC",
      now: due,
    });
    expect(rolled?.dueAt?.toString()).toBe("2026-10-15T12:00:00+00:00[UTC]");
  });

  test("every:3d! with the rule's zone behind the all-day task's counts three days from the local completion", () => {
    const KIRITIMATI = "Pacific/Kiritimati";
    const rule = ruleFor("every:3d!", "2026-09-01", { timeZone: "UTC" });
    // 05:00 on the 13th in Kiritimati is still the 12th in UTC: three days from the 13th is the 16th,
    // where it used to land on the 15th.
    const rolled = rescheduleOnComplete(rule, {
      dueAt: local("2026-10-14T12:00", KIRITIMATI),
      startAt: null,
      allDay: true,
      timezone: KIRITIMATI,
      now: local("2026-10-13T05:00", KIRITIMATI),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-10-16T12:00:00+14:00[Pacific/Kiritimati]",
    );
  });

  // NOTE: The other reading #46 allowed, converting the rule's noon to the task's zone, would move a
  // day-picking rule to another weekday whenever the two zones are 12 hours or more apart (São
  // Paulo's Monday noon is already Tuesday in Tokyo). A rule that picks days keeps them on the task's
  // calendar.
  test("a rule that picks weekdays keeps them on an all-day task's own calendar, whatever the rule's zone", () => {
    const TOKYO = "Asia/Tokyo";
    const rule = ruleFor("weekly:seg", "2026-09-07", { timeZone: TZ });
    const due = local("2026-10-12T12:00", TOKYO);
    for (const hours of [0, 11, 13, 23, 30]) {
      const rolled = rescheduleOnComplete(rule, {
        dueAt: due,
        startAt: null,
        allDay: true,
        timezone: TOKYO,
        now: due.add({ hours }),
      });
      expect(rolled?.dueAt?.toString()).toBe(
        "2026-10-19T12:00:00+09:00[Asia/Tokyo]",
      );
    }
  });

  // NOTE: A timed task's calendar is the rule's zone, whatever its own `timezone` says: its hour is
  // the rule's wall clock, across daylight saving there (New York moves on 8/Mar; Tokyo never does).
  test("a timed task keeps the hour on the rule's clock, not on its own zone's", () => {
    const NY = "America/New_York";
    const rule = ruleFor("daily", "2026-03-01", { timeZone: NY });
    const rolled = rescheduleOnComplete(rule, {
      dueAt: local("2026-03-07T09:00", NY),
      startAt: null,
      allDay: false,
      timezone: "Asia/Tokyo",
      now: local("2026-03-07T13:00", NY),
    });
    expect(rolled?.dueAt?.toString()).toBe(
      "2026-03-08T09:00:00-04:00[America/New_York]",
    );
  });

  // NOTE: The sweep behind #46's rule: two zones 25 hours apart (they never agree on the date), both
  // ways round, a completion every hour from two days before the due date to three days after. An
  // interval counted from the completion lands N days after the later of the due day and the day it
  // was completed on, both read on the task's calendar, and never at or before the moment it was
  // completed.
  test("an interval from the completion is counted on the all-day task's calendar, swept across zones 25 hours apart", () => {
    const pairs = [
      ["Pacific/Kiritimati", "Pacific/Pago_Pago"],
      ["Pacific/Pago_Pago", "Pacific/Kiritimati"],
    ] as const;
    const misses: string[] = [];
    for (const [taskZone, ruleZone] of pairs) {
      for (const [spec, days] of [
        ["daily!", 1],
        ["every:3d!", 3],
      ] as const) {
        const rule = ruleFor(spec, "2026-09-01", { timeZone: ruleZone });
        const due = local("2026-10-14T12:00", taskZone);
        for (let hours = -48; hours <= 72; hours++) {
          const now = due.toInstant().add({ hours });
          const completedOn = now.toZonedDateTimeISO(taskZone).toPlainDate();
          const rolled = rescheduleOnComplete(rule, {
            dueAt: due,
            startAt: null,
            allDay: true,
            timezone: taskZone,
            now,
          });
          let expected = completedOn.add({ days });
          while (Temporal.PlainDate.compare(expected, due.toPlainDate()) <= 0)
            expected = expected.add({ days });
          const got = rolled?.dueAt?.withTimeZone(taskZone);
          if (
            !got?.toPlainDate().equals(expected) ||
            got.hour !== 12 ||
            Temporal.Instant.compare(got.toInstant(), now) <= 0
          )
            misses.push(
              `${spec} ${taskZone}<-${ruleZone} at ${now}: ${got} (expected ${expected})`,
            );
        }
      }
    }
    expect(misses).toEqual([]);
  });

  // NOTE: FROM_COMPLETION's reference used to be `completionDay` alone, dropping the "or the due
  // date, whichever is later" half CALENDAR mode keeps: completing EARLY, ahead of the due date,
  // reset `dtstart` to today and then handed back the due date itself as "next", since today plus one
  // interval lands exactly on it. `completeOccurrence` inserts that as `nextDueAt` next to an equal
  // `occurrenceDueAt`, which the `next_after_occurrence` CHECK constraint refuses (a 500, rolling
  // back the whole completion).
  test("every!:1d completed a day early still advances past the due date it completed", () => {
    const rule = ruleFor("daily!", "2026-09-01");
    expect(rule.mode).toBe("FROM_COMPLETION");
    const rolled = rescheduleOnComplete(rule, {
      dueAt: local("2026-09-25T12:00"),
      startAt: null,
      allDay: true,
      timezone: TZ,
      now: local("2026-09-24T09:00"),
    });
    expect(rolled?.dtstart.toString()).toBe("2026-09-24");
    expect(ymd(rolled?.dueAt)).toEqual([2026, 9, 26]);
  });

  // NOTE: The reviewer's own reproduction (round 9): an all-day task in a zone AHEAD of the rule's
  // (Kiritimati is +14, the rule UTC) can have its due date and the completion's own day compare as
  // EQUAL once both are read through the rule's zone, even though the due date is still genuinely in
  // the future in the task's OWN zone. `dtstart`/`reference` then advance the anchor correctly, but
  // reattaching the resulting bare calendar day onto the task's zone for final placement can still
  // reproduce the exact due instant being completed, since that reattachment never itself checks
  // against the instant it is replacing.
  test("every!:1d in a zone ahead of the rule's still advances past the all-day due instant being completed", () => {
    const KIRITIMATI = "Pacific/Kiritimati";
    const rule = ruleFor("daily!", "2026-09-01", { timeZone: "UTC" });
    const due = local("2026-10-16T12:00", KIRITIMATI);
    const rolled = rescheduleOnComplete(rule, {
      dueAt: due,
      startAt: null,
      allDay: true,
      timezone: KIRITIMATI,
      now: Temporal.Instant.from("2026-10-15T20:00:00Z"),
    });
    expect(Temporal.ZonedDateTime.compare(rolled?.dueAt as never, due)).toBe(1);
  });

  // NOTE: The reviewer's own reproduction (round 11): the guard above only checks the placed result
  // against the STALE due instant, never against "now" itself. An all-day task overdue by days, in a
  // zone AHEAD of the rule's, can complete at an instant that is already past midnight in the task's
  // own zone but not yet past midnight in the rule's; `reference` (rule zone) then anchors on the
  // completion's OWN day, and reattaching that day onto the task's zone for placement lands at noon
  // that same day, which is BEFORE "now" there (already past noon locally) even though it is well
  // after the stale due date the completion-instant guard checks against.
  test("every!:1d overdue in a zone ahead of the rule's never rolls to a due date already past locally", () => {
    const KIRITIMATI = "Pacific/Kiritimati";
    const rule = ruleFor("daily!", "2026-09-01", { timeZone: "UTC" });
    const due = local("2026-09-20T12:00", KIRITIMATI);
    const now = Temporal.Instant.from("2026-09-23T23:00:00Z");
    const rolled = rescheduleOnComplete(rule, {
      dueAt: due,
      startAt: null,
      allDay: true,
      timezone: KIRITIMATI,
      now,
    });
    expect(
      Temporal.Instant.compare(rolled?.dueAt?.toInstant() as never, now),
    ).toBe(1);
  });

  test("a series that ran out has nothing to roll to", () => {
    const rule = ruleFor("FREQ=DAILY;COUNT=3", "2026-01-01");
    expect(
      rescheduleOnComplete(rule, {
        dueAt: local("2026-01-03T12:00"),
        startAt: null,
        allDay: true,
        timezone: TZ,
        now: local("2026-01-03T13:00"),
      }),
    ).toBeNull();
  });

  test("refuses a task with no date at all", () => {
    expect(() =>
      rescheduleOnComplete(ruleFor("daily", "2026-01-01"), {
        dueAt: null,
        startAt: null,
        allDay: true,
        timezone: TZ,
        now: local("2026-01-03T13:00"),
      }),
    ).toThrow(RangeError);
  });
});

describe("previewOccurrences", () => {
  test("monthly-last lands on the real last day, leap year or not", () => {
    const rule = ruleFor("monthly-last", "2027-01-31");
    expect(
      previewOccurrences(rule, local("2028-01-01T00:00")).map(ymd),
    ).toEqual([
      [2028, 1, 31],
      [2028, 2, 29],
      [2028, 3, 31],
      [2028, 4, 30],
      [2028, 5, 31],
    ]);
    expect(
      previewOccurrences(rule, local("2027-01-01T00:00"), 2).map(ymd),
    ).toEqual([
      [2027, 1, 31],
      [2027, 2, 28],
    ]);
  });

  test("monthly:31 skips the months without a 31st", () => {
    const rule = ruleFor("monthly:31", "2027-01-31");
    expect(
      previewOccurrences(rule, local("2027-01-01T00:00"), 3).map(ymd),
    ).toEqual([
      [2027, 1, 31],
      [2027, 3, 31],
      [2027, 5, 31],
    ]);
  });

  test("the Tuesday before the last Thursday, over 120 months", () => {
    const rule = ruleFor("FREQ=MONTHLY;BYDAY=-1TH", "2026-01-01", {
      offsetDays: -2,
    });
    const dates = previewOccurrences(rule, local("2026-01-01T00:00"), 120);
    expect(dates).toHaveLength(120);
    for (const occurrence of dates) {
      const month = occurrence.toPlainDate().toPlainYearMonth();
      let lastThu = month.toPlainDate({ day: month.daysInMonth });
      while (lastThu.dayOfWeek !== 4) lastThu = lastThu.subtract({ days: 1 });
      expect(`${occurrence.toPlainDate()} ${occurrence.dayOfWeek}`).toBe(
        `${lastThu.subtract({ days: 2 })} 2`,
      );
    }
    expect(ymd(dates.at(-1))).toEqual([2035, 12, 25]);
  });

  test("five Fridays at local noon, in the zone the rule names", () => {
    const fridays = (timeZone: string) =>
      previewOccurrences(
        ruleFor("weekly:sex", "2026-09-18", { timeZone }),
        anchorFor(date("2026-09-18"), timeZone),
      ).map(String);
    expect(fridays(TZ)).toEqual([
      "2026-09-18T12:00:00-03:00[America/Sao_Paulo]",
      "2026-09-25T12:00:00-03:00[America/Sao_Paulo]",
      "2026-10-02T12:00:00-03:00[America/Sao_Paulo]",
      "2026-10-09T12:00:00-03:00[America/Sao_Paulo]",
      "2026-10-16T12:00:00-03:00[America/Sao_Paulo]",
    ]);
    expect(fridays("UTC")).toEqual([
      "2026-09-18T12:00:00+00:00[UTC]",
      "2026-09-25T12:00:00+00:00[UTC]",
      "2026-10-02T12:00:00+00:00[UTC]",
      "2026-10-09T12:00:00+00:00[UTC]",
      "2026-10-16T12:00:00+00:00[UTC]",
    ]);
  });

  test("includes an occurrence at the starting instant and nothing before it", () => {
    const rule = ruleFor("daily", "2026-01-01");
    expect(
      previewOccurrences(rule, local("2026-01-05T12:00"), 2).map(ymd),
    ).toEqual([
      [2026, 1, 5],
      [2026, 1, 6],
    ]);
    expect(
      previewOccurrences(rule, local("2026-01-05T12:01"), 1).map(ymd),
    ).toEqual([[2026, 1, 6]]);
  });

  test("never starts before dtstart", () => {
    const rule = ruleFor("weekly:sex", "2026-10-02");
    expect(
      ymd(previewOccurrences(rule, local("2026-09-01T00:00"), 1)[0]),
    ).toEqual([2026, 10, 2]);
  });

  test("an UNTIL given as a date keeps that day", () => {
    const rule = ruleFor("FREQ=DAILY;UNTIL=20260103", "2026-01-01");
    expect(
      previewOccurrences(rule, local("2026-01-01T00:00"), 5).map(ymd),
    ).toEqual([
      [2026, 1, 1],
      [2026, 1, 2],
      [2026, 1, 3],
    ]);
  });

  // NOTE: `UNTIL=...Z` is a real UTC instant (RFC 5545), but occurrences are evaluated on the wall
  // clock in synthetic UTC standing in for the rule's own zone. Left untranslated, the bound is
  // compared in the wrong space: 20260102T140000Z anchored in São Paulo is real 11:00 local, before
  // the 2nd's local noon occurrence (15:00Z), so that occurrence must be excluded, not kept because
  // its synthetic 12:00 reads as earlier than the literal 14:00.
  test("a timestamp UNTIL is measured in the rule's wall clock, not compared as literal UTC", () => {
    const rule = ruleFor("FREQ=DAILY;UNTIL=20260102T140000Z", "2026-01-01");
    expect(
      previewOccurrences(rule, local("2026-01-01T00:00"), 5).map((d) =>
        d.toString(),
      ),
    ).toEqual(["2026-01-01T12:00:00-03:00[America/Sao_Paulo]"]);
  });

  test("a rule that never occurs yields nothing instead of throwing", () => {
    const rule = ruleFor("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30", "2026-01-01");
    expect(previewOccurrences(rule, local("2026-01-01T00:00"))).toEqual([]);
    expect(nextOccurrence(rule, local("2026-01-01T00:00"))).toBeNull();
  });

  // NOTE: `normalizeRrule` (shorthand.ts) allowlists BY* combinations per FREQ instead of refusing
  // shapes one at a time: a denylist never closes, since each review round found ANOTHER combination
  // rrule-temporal 2.2.6 gets wrong instead of refusing outright (round 11: BYWEEKNO with no BYDAY
  // mis-expands the week; this round: FREQ=YEARLY;BYYEARDAY=1;BYDAY=MO previews January 1st every
  // year regardless of weekday, ignoring BYDAY entirely, and FREQ=YEARLY;BYMONTHDAY=31;BYDAY=-1FR
  // answers December 25th, ignoring BYMONTHDAY entirely). Every accepted shape here is checked
  // against occurrences fixed by hand (`bun run` against the real library, cross-checked against
  // each combination's own definition), not merely against its own syntax; the refused half is in
  // shorthand.test.ts, where `normalizeRrule` throws before the engine is ever reached.
  test.each([
    [
      "FREQ=DAILY",
      "2026-01-01",
      [
        [2026, 1, 1],
        [2026, 1, 2],
        [2026, 1, 3],
      ],
    ],
    [
      "FREQ=WEEKLY",
      "2026-01-01",
      [
        [2026, 1, 1],
        [2026, 1, 8],
        [2026, 1, 15],
      ],
    ],
    [
      "FREQ=WEEKLY;BYDAY=FR",
      "2026-09-18",
      [
        [2026, 9, 18],
        [2026, 9, 25],
        [2026, 10, 2],
      ],
    ],
    [
      "FREQ=MONTHLY",
      "2026-01-15",
      [
        [2026, 1, 15],
        [2026, 2, 15],
        [2026, 3, 15],
      ],
    ],
    [
      "FREQ=MONTHLY;BYMONTHDAY=-1",
      "2026-01-31",
      [
        [2026, 1, 31],
        [2026, 2, 28],
        [2026, 3, 31],
      ],
    ],
    [
      "FREQ=MONTHLY;BYDAY=-1TH",
      "2026-01-01",
      [
        [2026, 1, 29],
        [2026, 2, 26],
        [2026, 3, 26],
      ],
    ],
    [
      // NOTE: the last weekday of the month (Mon-Fri), a common combo the shorthands don't cover.
      "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      "2026-01-01",
      [
        [2026, 1, 30],
        [2026, 2, 27],
        [2026, 3, 31],
      ],
    ],
    [
      "FREQ=YEARLY",
      "2026-03-05",
      [
        [2026, 3, 5],
        [2027, 3, 5],
        [2028, 3, 5],
      ],
    ],
    [
      "FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15",
      "2026-01-01",
      [
        [2026, 3, 15],
        [2027, 3, 15],
        [2028, 3, 15],
      ],
    ],
    [
      // NOTE: the 2nd Monday of March, every year.
      "FREQ=YEARLY;BYMONTH=3;BYDAY=2MO",
      "2026-01-01",
      [
        [2026, 3, 9],
        [2027, 3, 8],
        [2028, 3, 13],
      ],
    ],
    [
      // NOTE: the last weekday of January, every year.
      "FREQ=YEARLY;BYMONTH=1;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
      "2026-01-01",
      [
        [2026, 1, 30],
        [2027, 1, 29],
        [2028, 1, 31],
      ],
    ],
  ] as const)(
    "%s from %s previews the dates fixed by hand",
    (rrule, dtstart, expected) => {
      const rule = ruleFor(rrule, dtstart);
      const from = anchorFor(date(dtstart), TZ);
      expect(previewOccurrences(rule, from, expected.length).map(ymd)).toEqual(
        expected.map((d) => [...d]),
      );
    },
  );
});

describe("upcomingOccurrences", () => {
  test("a calendar series lists the dates after the current one, skipping what is already past", () => {
    const rule = ruleFor("monthly:10", "2026-07-10");
    const dates = upcomingOccurrences(
      rule,
      {
        dueAt: local("2026-07-10T12:00"),
        startAt: null,
        allDay: true,
        timezone: TZ,
        now: local("2026-09-23T10:00"),
      },
      3,
    );
    expect(dates.map(String)).toEqual([
      "2026-10-10T12:00:00-03:00[America/Sao_Paulo]",
      "2026-11-10T12:00:00-03:00[America/Sao_Paulo]",
      "2026-12-10T12:00:00-03:00[America/Sao_Paulo]",
    ]);
  });

  test("a series counted from the completion steps from each date it gives", () => {
    const dates = upcomingOccurrences(
      ruleFor("every:30d!", "2026-09-01"),
      {
        dueAt: local("2026-10-15T09:00"),
        startAt: null,
        allDay: false,
        timezone: TZ,
        now: local("2026-10-15T08:00"),
      },
      3,
    );
    expect(dates.map(String)).toEqual([
      "2026-11-14T09:00:00-03:00[America/Sao_Paulo]",
      "2026-12-14T09:00:00-03:00[America/Sao_Paulo]",
      "2027-01-13T09:00:00-03:00[America/Sao_Paulo]",
    ]);
  });

  // NOTE: A date `isUsed` rejects was already completed in the task's real history, at some real
  // instant this pure function never sees; treating it as "completed right now" (advancing `now`
  // to it, same as an ACCEPTED date does) invents a completion event that never happened and
  // re-anchors FROM_COMPLETION's own reference from it. Round-15 review repro: `every:3d!` with
  // `offsetDays: 1`, one interval already completed. The real roll's own skip loop
  // (`completeOccurrence`, recurrence.roll.ts) never touches `now` across a skip, landing on
  // Oct 5; advancing `now` to the skipped Oct 2 candidate instead answers Oct 3, two days early
  // and agreeing with neither the used date nor what the real roll does (measured).
  test("skipping a used date never treats it as the completion that re-anchors the next one", () => {
    const rule = ruleFor("every:3d!", "2026-09-01", { offsetDays: 1 });
    const dueAt = local("2026-10-01T09:00");
    const first = upcomingOccurrences(
      rule,
      { dueAt, startAt: null, allDay: false, timezone: TZ, now: dueAt },
      1,
    );
    const used = first[0]?.epochMilliseconds;
    const dates = upcomingOccurrences(
      rule,
      { dueAt, startAt: null, allDay: false, timezone: TZ, now: dueAt },
      1,
      (date) => date.epochMilliseconds === used,
    );
    expect(dates.map(String)).toEqual([
      "2026-10-05T09:00:00-03:00[America/Sao_Paulo]",
    ]);
  });

  // NOTE: Round 16 review repro: a daily America/New_York task due 2027-03-13T02:30, one interval
  // already completed. The skipped candidate (2027-03-14) falls in that year's spring-forward gap
  // (2027-03-14, second Sunday of March: 02:00-02:59 does not exist), so Temporal disambiguates its
  // placement FORWARD to 03:30. Feeding that shifted time back into the search for the SUBSEQUENT
  // candidate used to compound it permanently (03:30 forever after, not just for the gap day
  // itself): `nextUnusedOccurrence` must land on 2027-03-15 at the task's own true 02:30, since the
  // 15th is a normal day with no gap (measured: without the fix this answers 03:30).
  test("skipping a date that falls in a DST gap never carries the shifted hour forward", () => {
    const NY = "America/New_York";
    const rule = ruleFor("daily", "2027-03-01", { timeZone: NY });
    const dueAt = local("2027-03-13T02:30", NY);
    const task = {
      dueAt,
      startAt: null,
      allDay: false,
      timezone: NY,
      now: dueAt,
    };
    const skipped = rescheduleOnComplete(rule, task);
    expect(skipped?.dueAt?.toString()).toBe(
      "2027-03-14T03:30:00-04:00[America/New_York]",
    );
    const used = skipped?.dueAt?.epochMilliseconds;
    const result = nextUnusedOccurrence(
      rule,
      task,
      (date) => date.epochMilliseconds === used,
    );
    expect(result?.dueAt?.toString()).toBe(
      "2027-03-15T02:30:00-04:00[America/New_York]",
    );
  });

  test("stops where the series ends", () => {
    const dates = upcomingOccurrences(
      ruleFor("FREQ=DAILY;COUNT=3", "2026-01-01"),
      {
        dueAt: local("2026-01-01T12:00"),
        startAt: null,
        allDay: true,
        timezone: TZ,
        now: local("2026-01-01T08:00"),
      },
    );
    expect(dates.map(ymd)).toEqual([
      [2026, 1, 2],
      [2026, 1, 3],
    ]);
  });
});

// NOTE: Rounds 13-15 found a real bug of one shape twice: the real roll (`completeOccurrence`,
// recurrence.roll.ts) and every preview path each grew their own copy of "skip a date already in
// this task's history", and the two disagreed (round 15: whether the simulated `now` moves across a
// skipped date). Round 16 unified both onto one core, `nextUnusedOccurrence` (engine.ts). This table
// pins the invariant that fix protects, `preview[0] === what the real roll would do`, against an
// ORACLE that reimplements the roll's pre-round-16 skip loop independently (by hand, `now` held
// constant across every skip) rather than importing `nextUnusedOccurrence`, so it keeps catching a
// regression in either shared implementation, not just a wiring mistake between them.
describe("upcomingOccurrences agrees with the real roll", () => {
  function realRollNext(
    rule: RecurrenceRule,
    task: CompletedOccurrence,
    isUsed: (date: Temporal.ZonedDateTime) => boolean,
  ): Temporal.ZonedDateTime | null {
    let dueAt = task.dueAt;
    let startAt = task.startAt;
    for (;;) {
      const rolled = rescheduleOnComplete(rule, { ...task, dueAt, startAt });
      const date = rolled?.dueAt ?? rolled?.startAt;
      if (!rolled || !date) return null;
      if (!isUsed(date)) return date;
      dueAt = rolled.dueAt;
      startAt = rolled.startAt;
    }
  }

  test.each([
    ["CALENDAR, no offset, no history", ruleFor("daily", "2026-09-01"), false],
    [
      "CALENDAR, offset 1, no history",
      ruleFor("daily", "2026-09-01", { offsetDays: 1 }),
      false,
    ],
    [
      "CALENDAR, no offset, one used date",
      ruleFor("daily", "2026-09-01"),
      true,
    ],
    [
      "CALENDAR, offset 1, one used date",
      ruleFor("daily", "2026-09-01", { offsetDays: 1 }),
      true,
    ],
    [
      "FROM_COMPLETION, no offset, no history",
      ruleFor("every:3d!", "2026-09-01"),
      false,
    ],
    [
      "FROM_COMPLETION, offset 1, no history",
      ruleFor("every:3d!", "2026-09-01", { offsetDays: 1 }),
      false,
    ],
    [
      "FROM_COMPLETION, no offset, one used date",
      ruleFor("every:3d!", "2026-09-01"),
      true,
    ],
    [
      "FROM_COMPLETION, offset 1, one used date (round 15's own repro)",
      ruleFor("every:3d!", "2026-09-01", { offsetDays: 1 }),
      true,
    ],
  ] as const)("%s", (_label, rule, withHistory) => {
    const dueAt = local("2026-10-01T09:00");
    const task: CompletedOccurrence = {
      dueAt,
      startAt: null,
      allDay: false,
      timezone: TZ,
      now: dueAt,
    };
    const bare = rescheduleOnComplete(rule, task);
    const usedEpoch = withHistory
      ? (bare?.dueAt ?? bare?.startAt)?.epochMilliseconds
      : undefined;
    const isUsed = (date: Temporal.ZonedDateTime) =>
      date.epochMilliseconds === usedEpoch;
    const expected = realRollNext(rule, task, isUsed);
    const preview = upcomingOccurrences(rule, task, 1, isUsed);
    expect(preview.map(String)).toEqual(expected ? [String(expected)] : []);
  });
});

describe("nextOccurrence", () => {
  test("answers in the rule's zone whatever zone the question came in", () => {
    const nx = nextOccurrence(
      ruleFor("daily", "2026-01-01"),
      Temporal.Instant.from("2026-01-05T16:00:00Z"), // 13:00 in São Paulo, past today's noon
    );
    expect(nx?.toString()).toBe("2026-01-06T12:00:00-03:00[America/Sao_Paulo]");
  });

  test("a rule the library cannot compile is a spec error, not an empty series", () => {
    for (const rrule of ["FREQ=SOMETIMES", "FREQ=DAILY;UNTIL=20260231"]) {
      expect(() =>
        nextOccurrence(
          { ...ruleFor("daily", "2026-01-01"), rrule },
          local("2026-01-01T00:00"),
        ),
      ).toThrow(RecurrenceSpecError);
    }
  });

  // NOTE: rrule-temporal's default iteration cap (10,000) is a computational limit on ITS search,
  // not a verdict on the rule: reaching the ~10,127th day of a plain daily rule anchored in 1999
  // already exceeds it, though 20,000 occurrences were asked for and thousands remain ahead.
  test("a large COUNT anchored decades ago still answers, past rrule-temporal's own default cap", () => {
    const rule = ruleFor("FREQ=DAILY;COUNT=20000", "1999-01-01");
    const nx = nextOccurrence(rule, anchorFor(date("2026-09-23"), TZ));
    expect(ymd(nx)).toEqual([2026, 9, 24]);
  });

  // NOTE: BYMONTH=2;BYMONTHDAY=30 can never occur under ANY frequency (February never has 30 days),
  // but only the YEARLY shape resolves that through rrule-temporal's own non-throwing "series
  // exhausted" path well under MAX_ITERATIONS; the DAILY shape searches far more candidates before
  // giving up and reaches the cap instead (measured). This is a spec error, not a silent `null`
  // (which used to mean a PUT rejecting a valid rule, or a completion closing a task with occurrences
  // still left) and not an uncaught throw either (which used to mean a 500 instead of a 422).
  test("an unsatisfiable rule that reaches the iteration cap is a spec error, not a silent series end", () => {
    // NOTE: `ruleFor` (via `parseShorthand`) would refuse this combination outright: DAILY does not
    // accept BYMONTH/BYMONTHDAY under the allowlist below (shorthand.test.ts). Built directly instead,
    // since this test is about the ENGINE's own iteration-cap handling, not the grammar layer in
    // front of it, and the two are deliberately independent (the engine trusts whatever `rrule` string
    // it is handed).
    const rule: RecurrenceRule = {
      rrule: "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30",
      mode: "CALENDAR",
      dtstart: date("2026-01-01"),
      timeZone: TZ,
      offsetDays: 0,
    };
    expect(() =>
      nextOccurrence(rule, anchorFor(date("2026-09-23"), TZ)),
    ).toThrow(RecurrenceSpecError);
  });
});

// NOTE: The engine is pure on purpose: `complete` calls it inside its transaction and the preview
// routes call it with no task at all, so it must not reach for Prisma, Elysia or the app config.
describe("purity", () => {
  test("engine.ts imports only the rule library and the shared parser", async () => {
    const source = await Bun.file(
      new URL(
        "../../../../../src/api/features/tasks/recurrence/engine.ts",
        import.meta.url,
      ).pathname,
    ).text();
    const imports = [
      ...source.matchAll(/^\s*import\s[^;]*?from\s+"([^"]+)"/gm),
    ].map((m) => m[1]);
    expect(imports.sort()).toEqual([
      "@/shared/recurrence/shorthand",
      "rrule-temporal",
    ]);
  });
});
