import { afterEach, beforeEach } from "bun:test";
import { clock } from "@/api/lib/clock";

const originalNow = clock.now;

// NOTE: `clock` is one per `bun test` process: a file that pins it here and does not call
// `restoreClock` when the test ends hands every later file its date (`today` in GET /me, `amanhã` in
// a task's dates), and the clock guard fails that test (fazer-ai/projects#187).
export function setClock(at: Date): void {
  clock.now = () => Temporal.Instant.fromEpochMilliseconds(at.getTime());
}

export function restoreClock(): void {
  clock.now = originalNow;
}

// NOTE: noon in São Paulo and mid-afternoon in UTC.
export const MIDDAY = new Date("2026-10-15T15:00:00.000Z");

// NOTE: fazer-ai/projects#1330. A file that counts its dates from today reads the day more than once, and so
// do the routes it calls: a midnight between two of those readings puts them a day apart. This holds the
// API clock at midday for each test, and `todayOf` is that clock's day.
export function holdMidday(): void {
  beforeEach(() => setClock(MIDDAY));
  afterEach(restoreClock);
}

export const todayOf = (timeZone: string): Temporal.PlainDate =>
  clock.now().toZonedDateTimeISO(timeZone).toPlainDate();
