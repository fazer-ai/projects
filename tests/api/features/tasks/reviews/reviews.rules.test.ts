import { describe, expect, test } from "bun:test";
import {
  businessDaysSince,
  nudgeAvailableAt,
  reminderDue,
  sameLocalDay,
} from "@/api/features/tasks/reviews/reviews.rules";

// NOTE: fazer-ai/projects#259, reminders. A business day is Monday to Friday on the calendar of
// whoever is reminded (no holidays: the app has no calendar of them). "N business days since" is
// how many such days have begun after the day of the last signal, today included.
const SP = "America/Sao_Paulo";
const at = (iso: string) => new Date(iso);

describe("business days since an instant, on a person's calendar", () => {
  test.each([
    [
      "the same day",
      "2026-10-05T10:00:00-03:00",
      "2026-10-05T23:00:00-03:00",
      0,
    ],
    [
      "Monday to Tuesday",
      "2026-10-05T10:00:00-03:00",
      "2026-10-06T00:01:00-03:00",
      1,
    ],
    [
      "Monday to Wednesday",
      "2026-10-05T10:00:00-03:00",
      "2026-10-07T09:00:00-03:00",
      2,
    ],
    [
      "Friday to Saturday",
      "2026-10-09T10:00:00-03:00",
      "2026-10-10T12:00:00-03:00",
      0,
    ],
    [
      "Friday to Sunday",
      "2026-10-09T10:00:00-03:00",
      "2026-10-11T12:00:00-03:00",
      0,
    ],
    [
      "Friday to Monday",
      "2026-10-09T10:00:00-03:00",
      "2026-10-12T09:00:00-03:00",
      1,
    ],
    [
      "Friday to Tuesday",
      "2026-10-09T10:00:00-03:00",
      "2026-10-13T09:00:00-03:00",
      2,
    ],
    [
      "Saturday to Monday",
      "2026-10-10T10:00:00-03:00",
      "2026-10-12T09:00:00-03:00",
      1,
    ],
    [
      "Monday to the next Monday",
      "2026-10-05T10:00:00-03:00",
      "2026-10-12T09:00:00-03:00",
      5,
    ],
    ["two weeks", "2026-10-05T10:00:00-03:00", "2026-10-19T09:00:00-03:00", 10],
    [
      "Thursday to Friday: Friday is one",
      "2026-10-08T10:00:00-03:00",
      "2026-10-09T09:00:00-03:00",
      1,
    ],
    [
      "a later instant first",
      "2026-10-07T10:00:00-03:00",
      "2026-10-05T10:00:00-03:00",
      0,
    ],
  ])("%s", (_name, from, now, days) => {
    expect(businessDaysSince(at(from), at(now), SP)).toBe(days);
  });

  test("the calendar is the person's: late Monday in São Paulo is already Tuesday in Tokyo", () => {
    const from = at("2026-10-05T10:00:00-03:00");
    const now = at("2026-10-05T22:00:00-03:00");
    expect(businessDaysSince(from, now, SP)).toBe(0);
    expect(businessDaysSince(from, now, "Asia/Tokyo")).toBe(1);
  });
});

describe("when a reminder is due", () => {
  const since = at("2026-10-05T10:00:00-03:00");
  test.each([
    ["too early", "2026-10-06T12:00:00-03:00", false],
    ["the day, before nine", "2026-10-07T08:59:00-03:00", false],
    ["the day, at nine", "2026-10-07T09:00:00-03:00", true],
    ["the day, in the evening", "2026-10-07T21:00:00-03:00", true],
    ["a later business day", "2026-10-08T10:00:00-03:00", true],
    ["a Friday", "2026-10-09T10:00:00-03:00", true],
    ["a Saturday, however late", "2026-10-10T10:00:00-03:00", false],
    ["a Sunday", "2026-10-11T10:00:00-03:00", false],
    ["the Monday after", "2026-10-12T09:00:00-03:00", true],
  ])("after two business days: %s", (_name, now, due) => {
    expect(reminderDue(since, at(now), SP, 2)).toBe(due);
  });

  test("an unknown zone reads as UTC and never throws", () => {
    expect(
      reminderDue(since, at("2026-10-07T12:00:00Z"), "Nowhere/Nope", 2),
    ).toBe(true);
  });
});

test("the same local day is by the person's calendar", () => {
  const a = at("2026-10-05T23:30:00-03:00");
  const b = at("2026-10-06T00:30:00-03:00");
  expect(sameLocalDay(a, b, SP)).toBe(false);
  expect(sameLocalDay(a, b, "America/Los_Angeles")).toBe(true);
});

// NOTE: Codex r4 on fazer-ai/projects#277. When a nudge can go again, for a screen that shows it
// disabled to let it go at that instant without a reread: the start of the approver's next day,
// on the approver's calendar, from the same rule that refuses one.
describe("when a nudge can go again", () => {
  const told = (
    at: string,
    timezone = SP,
    owner: { timezone: string } | null = null,
  ) => ({
    createdAt: new Date("2026-10-01T10:00:00-03:00"),
    approverToldAt: new Date(at),
    approver: { timezone, owner },
  });

  test("told today: at the start of the approver's next day", () => {
    expect(
      nudgeAvailableAt(
        told("2026-10-07T10:00:00-03:00"),
        at("2026-10-07T21:30:00-03:00"),
      )?.toISOString(),
    ).toBe(new Date("2026-10-08T00:00:00-03:00").toISOString());
  });

  test("not told today: it can go now", () => {
    expect(
      nudgeAvailableAt(
        told("2026-10-06T10:00:00-03:00"),
        at("2026-10-07T09:00:00-03:00"),
      ),
    ).toBeNull();
  });

  test("the day is the approver's, an agent's being its owner's", () => {
    // NOTE: 21:30 in São Paulo is already the 8th in Tokyo, where the next day starts at 00:00.
    expect(
      nudgeAvailableAt(
        told("2026-10-07T21:00:00-03:00", "Asia/Tokyo"),
        at("2026-10-07T21:30:00-03:00"),
      )?.toISOString(),
    ).toBe(new Date("2026-10-09T00:00:00+09:00").toISOString());
    expect(
      nudgeAvailableAt(
        told("2026-10-07T21:00:00-03:00", SP, { timezone: "Asia/Tokyo" }),
        at("2026-10-07T21:30:00-03:00"),
      )?.toISOString(),
    ).toBe(new Date("2026-10-09T00:00:00+09:00").toISOString());
  });
});
