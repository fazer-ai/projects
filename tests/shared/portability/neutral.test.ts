import { describe, expect, test } from "bun:test";
import { noonIn, normalizeTaskDates } from "@/shared/portability/neutral";

describe("one date rule for every source", () => {
  const zone = "America/Sao_Paulo";

  test("a day is 12:00 of that day in the run's zone, with the zone's offset", () => {
    expect(noonIn("2026-01-09", zone)).toBe("2026-01-09T12:00:00-03:00");
    expect(noonIn("2026-07-09", "Europe/Lisbon")).toBe(
      "2026-07-09T12:00:00+01:00",
    );
  });

  test("two days stay a whole-day task, with no loss", () => {
    expect(
      normalizeTaskDates(
        { kind: "day", date: "2026-01-06" },
        { kind: "day", date: "2026-01-09" },
        zone,
        "card:1",
      ),
    ).toEqual({
      startAt: "2026-01-06T12:00:00-03:00",
      dueAt: "2026-01-09T12:00:00-03:00",
      allDay: true,
      loss: null,
    });
  });

  test("two instants stay timed and untouched", () => {
    expect(
      normalizeTaskDates(
        { kind: "instant", at: "2026-01-06T09:00:00Z" },
        { kind: "instant", at: "2026-01-09T18:30:00-03:00" },
        zone,
        "card:1",
      ),
    ).toEqual({
      startAt: "2026-01-06T09:00:00Z",
      dueAt: "2026-01-09T18:30:00-03:00",
      allDay: false,
      loss: null,
    });
  });

  test("a day beside an instant becomes noon, timed, and is reported", () => {
    const result = normalizeTaskDates(
      { kind: "day", date: "2026-01-06" },
      { kind: "instant", at: "2026-01-09T18:30:00Z" },
      zone,
      "card:7",
    );
    expect(result).toMatchObject({
      startAt: "2026-01-06T12:00:00-03:00",
      dueAt: "2026-01-09T18:30:00Z",
      allDay: false,
      loss: { kind: "date_precision", sourceRef: "card:7" },
    });
  });

  test("one date alone keeps its own kind", () => {
    expect(
      normalizeTaskDates(null, { kind: "day", date: "2026-02-01" }, zone, "x"),
    ).toMatchObject({ startAt: null, allDay: true, loss: null });
    expect(normalizeTaskDates(null, null, zone, "x")).toEqual({
      startAt: null,
      dueAt: null,
      allDay: false,
      loss: null,
    });
  });
});
