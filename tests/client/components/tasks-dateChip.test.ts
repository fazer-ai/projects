import { describe, expect, test } from "bun:test";
import { describeTaskDate } from "@/client/components/tasks/dateChip";

const SP = "America/Sao_Paulo";
const now = new Date("2026-09-23T20:00:00Z"); // 17:00 in São Paulo, a Wednesday
const ctx = { timezone: SP, locale: "pt-BR", now };
const whole = (dueAt: string | null, startAt: string | null = null) => ({
  dueAt,
  startAt,
  allDay: true,
  timezone: SP,
});

describe("describeTaskDate", () => {
  test("Today's reasons: overdue due date, start today, in progress", () => {
    expect(
      describeTaskDate(whole("2026-09-12T12:00:00-03:00"), {
        ...ctx,
        reason: "due",
      }),
    ).toEqual({
      kind: "due",
      past: true,
      day: { kind: "date", label: "12/set" },
      shortDay: { kind: "date", label: "12/set" },
      time: null,
      tone: "overdue",
    });
    expect(
      describeTaskDate(
        whole("2026-09-30T12:00:00-03:00", "2026-09-23T12:00:00-03:00"),
        { ...ctx, reason: "start" },
      ),
    ).toMatchObject({
      kind: "start",
      past: false,
      day: { kind: "today" },
      tone: "today",
    });
    expect(describeTaskDate(whole(null), { ...ctx, reason: "status" })).toEqual(
      {
        kind: "inProgress",
        tone: "neutral",
      },
    );
  });

  test("the short day: a weekday becomes its date, the rest stay as they are", () => {
    // NOTE: for a crowded row, which keeps the time visible (R8 review).
    const timed = (dueAt: string) => ({
      dueAt,
      startAt: null,
      allDay: false,
      timezone: SP,
    });
    // NOTE: each short day on its own `toEqual`: Bun's `toMatchObject` skips an object it has
    // already compared, and `shortDay` may be the very `day` object.
    const weekday = describeTaskDate(timed("2026-09-28T14:00:00-03:00"), ctx);
    expect(weekday).toMatchObject({
      day: { kind: "weekday", label: "segunda-feira" },
      time: "14:00",
    });
    expect(weekday && "shortDay" in weekday && weekday.shortDay).toEqual({
      kind: "date",
      label: "28/set",
    });
    const tomorrow = describeTaskDate(timed("2026-09-24T09:30:00-03:00"), ctx);
    expect(tomorrow && "shortDay" in tomorrow && tomorrow.shortDay).toEqual({
      kind: "tomorrow",
    });
    const date = describeTaskDate(timed("2026-10-20T09:30:00-03:00"), ctx);
    expect(date && "shortDay" in date && date.shortDay).toEqual({
      kind: "date",
      label: "20/out",
    });
  });

  test("without a reason the due date wins, else the start, else nothing", () => {
    expect(
      describeTaskDate(
        whole("2026-09-24T12:00:00-03:00", "2026-09-20T12:00:00-03:00"),
        ctx,
      ),
    ).toMatchObject({
      kind: "due",
      day: { kind: "tomorrow" },
      tone: "neutral",
    });
    expect(
      describeTaskDate(whole(null, "2026-09-26T12:00:00-03:00"), ctx),
    ).toMatchObject({
      kind: "start",
      day: { kind: "weekday", label: "sábado" },
    });
    expect(describeTaskDate(whole(null), ctx)).toBeNull();
  });

  // NOTE: fazer-ai/projects#221. A time that passed today is still today's: the chip shows the time
  // in today's tone, and turns overdue from tomorrow on, as the overdue group does.
  test("an exact time shows the time in the viewer's zone and stays today's after it passes", () => {
    const timed = {
      dueAt: "2026-09-23T16:00:00-03:00",
      startAt: null,
      allDay: false,
      timezone: SP,
    };
    expect(describeTaskDate(timed, ctx)).toMatchObject({
      kind: "due",
      past: false,
      day: { kind: "today" },
      time: "16:00",
    });
    expect(describeTaskDate(timed, ctx)?.tone).toBe("today");
    expect(describeTaskDate(timed, { ...ctx, timezone: "UTC" })).toMatchObject({
      time: "19:00",
    });
  });
});
