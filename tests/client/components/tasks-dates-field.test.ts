import { describe, expect, test } from "bun:test";
import {
  datesPatch,
  readDates,
} from "@/client/components/tasks/TaskDatesField";

const SP = "America/Sao_Paulo";

describe("the dates field", () => {
  test("a whole day is read in the task's zone, an exact time in the viewer's", () => {
    expect(
      readDates(
        {
          startAt: null,
          dueAt: "2026-10-02T12:00:00-03:00",
          allDay: true,
          timezone: SP,
        },
        "Asia/Tokyo",
      ),
    ).toEqual({
      allDay: true,
      start: { date: "", time: "" },
      due: { date: "2026-10-02", time: "" },
    });
    expect(
      readDates(
        {
          startAt: "2026-10-01T09:00:00-03:00",
          dueAt: "2026-10-02T22:00:00-03:00",
          allDay: false,
          timezone: SP,
        },
        "UTC",
      ),
    ).toEqual({
      allDay: false,
      start: { date: "2026-10-01", time: "12:00" },
      due: { date: "2026-10-03", time: "01:00" },
    });
  });

  test("a task with no date offers whole days", () => {
    expect(
      readDates({ startAt: null, dueAt: null, allDay: false, timezone: SP }, SP)
        .allDay,
    ).toBe(true);
  });

  test("with nothing to diff against (no saved/original), both dates go together, in the same form", () => {
    expect(
      datesPatch(
        {
          allDay: true,
          start: { date: "", time: "" },
          due: { date: "2026-10-02", time: "" },
        },
        SP,
      ),
    ).toEqual({ startAt: null, dueAt: "2026-10-02" });
    expect(
      datesPatch(
        {
          allDay: false,
          start: { date: "2026-10-01", time: "08:30" },
          due: { date: "2026-10-02", time: "" },
        },
        SP,
      ),
    ).toEqual({
      startAt: "2026-10-01T08:30:00-03:00",
      dueAt: "2026-10-02T09:00:00-03:00",
    });
  });

  test("a half-typed date sends nothing", () => {
    expect(
      datesPatch(
        {
          allDay: true,
          start: { date: "", time: "" },
          due: { date: "0002-1", time: "" },
        },
        SP,
      ),
    ).toBeNull();
  });

  test("an untouched field is OMITTED, not resent (round 25: the server keeps it as-is)", () => {
    // NOTE: previously (round 7) an untouched field was resent as its ORIGINAL instant rather than
    // reconstructed from the draft, to dodge DST/seconds drift. Round 25 found a worse cost to
    // resending it at all: a `TaskPanelBody` write queue serializes every write to the SAME task,
    // so a Start value computed here can be stale by the time this PATCH actually reaches the
    // server (e.g. a completion rolled it in between). The API's `resolveDates()` already keeps an
    // omitted field at its current value, so the only correct PATCH for "only Due changed" is one
    // that never mentions Start at all.
    const original = {
      startAt: "2026-11-01T01:30:45-05:00",
      dueAt: "2026-10-30T09:00:00-04:00",
    };
    const NY = "America/New_York";
    const saved = readDates({ ...original, allDay: false, timezone: NY }, NY);
    // Only the due date is edited; start is left alone, exactly as `commit()` does.
    const draft = {
      ...saved,
      due: { date: "2026-11-02", time: "09:00" },
    };
    expect(datesPatch(draft, NY, original, saved)).toEqual({
      dueAt: "2026-11-02T09:00:00-05:00",
    });
  });

  test("an untouched ALL-DAY field is also omitted, not resent as a plain date", () => {
    const original = {
      startAt: "2026-11-01T12:00:00-04:00",
      dueAt: "2026-11-05T12:00:00-04:00",
    };
    const NY = "America/New_York";
    const saved = readDates({ ...original, allDay: true, timezone: NY }, NY);
    // Only the due date is edited; start is left alone, exactly as `commit()` does.
    const draft = {
      ...saved,
      due: { date: "2026-11-06", time: "" },
    };
    expect(datesPatch(draft, NY, original, saved)).toEqual({
      dueAt: "2026-11-06",
    });
  });

  test("switching all-day mode resends BOTH dates together, converted, even if only one was edited", () => {
    // NOTE: converting one date's shape without the other is exactly what `all_day_mismatch` exists
    // to catch, so a mode change can never omit either side.
    const original = {
      startAt: "2026-11-01T09:00:00-04:00",
      dueAt: "2026-11-01T17:00:00-04:00",
    };
    const NY = "America/New_York";
    const saved = readDates({ ...original, allDay: false, timezone: NY }, NY);
    const draft = { ...saved, allDay: true };
    expect(datesPatch(draft, NY, original, saved)).toEqual({
      startAt: "2026-11-01",
      dueAt: "2026-11-01",
    });
  });

  test("reverting a field back to its ORIGINAL value while a different edit is still pending reuses the original instant", () => {
    // NOTE: `touched` is decided against `touchedAgainst` (the pending write's own `baseline`, when
    // there is one), but the reuse-original-instant optimization inside `value()` still compares
    // against `saved` (the last CONFIRMED value) specifically: a field can be "touched" relative to
    // an in-flight write's target while happening to match the CONFIRMED value again (the user typed
    // a date, then typed it right back), and `value()` must still recognize that and reuse the exact
    // original instant rather than reconstruct a new one that could drop seconds or land on the wrong
    // side of a DST transition (round 7/8's own reasoning, now reachable through a DIFFERENT path).
    const original = {
      startAt: null,
      // Seconds (":45") are lost by the plain date/time draft representation, so a value RECONSTRUCTED
      // from the draft (rather than reused verbatim) would land on a provably different instant,
      // which is exactly what tells this test apart from the reconstruction m96 mutates in.
      dueAt: "2026-10-30T09:00:45-04:00",
    };
    const NY = "America/New_York";
    const saved = readDates({ ...original, allDay: false, timezone: NY }, NY);
    // A write for "2026-11-05 09:00" is still in flight (`baseline`); the user then retypes the
    // ORIGINAL due date, matching `saved` again but NOT `baseline`.
    const baseline = { ...saved, due: { date: "2026-11-05", time: "09:00" } };
    const draft = { ...saved, due: { date: "2026-10-30", time: "09:00" } };
    expect(datesPatch(draft, NY, original, saved, baseline)).toEqual({
      dueAt: original.dueAt,
    });
  });

  test("the same revert on an ALL-DAY task never reuses the raw instant, only the plain date", () => {
    const original = {
      startAt: null,
      dueAt: "2026-11-05T12:00:00-04:00",
    };
    const NY = "America/New_York";
    const saved = readDates({ ...original, allDay: true, timezone: NY }, NY);
    const baseline = { ...saved, due: { date: "2026-11-10", time: "" } };
    const draft = { ...saved, due: { date: "2026-11-05", time: "" } };
    expect(datesPatch(draft, NY, original, saved, baseline)).toEqual({
      dueAt: "2026-11-05",
    });
  });

  test("with no `original`/`saved` given, every field is still reconstructed from the draft (the plain call sites, e.g. existing tests above)", () => {
    expect(
      datesPatch(
        {
          allDay: false,
          start: { date: "2026-10-01", time: "08:30" },
          due: { date: "2026-10-02", time: "" },
        },
        SP,
      ),
    ).toEqual({
      startAt: "2026-10-01T08:30:00-03:00",
      dueAt: "2026-10-02T09:00:00-03:00",
    });
  });
});
