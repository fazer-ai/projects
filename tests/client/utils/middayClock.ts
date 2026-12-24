import { afterEach, beforeEach, jest, setSystemTime } from "bun:test";

// NOTE: noon in São Paulo and mid-afternoon in UTC, the two zones the client's tests render in.
export const MIDDAY = new Date("2026-10-15T15:00:00.000Z");

// NOTE: fazer-ai/projects#1330. The live provider rereads every view at the reader's midnight
// (`msUntilNextMidnight`), so a test that counts reads or timers fails when the machine's clock crosses it.
// This holds the date at midday for each test of the file that calls it. `Date.now()` stands still and the
// timers keep running.
export function holdMidday() {
  beforeEach(() => {
    setSystemTime(MIDDAY);
  });
  afterEach(() => {
    setSystemTime();
  });
}

// NOTE: `jest.useFakeTimers()` drops a time already set, so a test that advances the clock by hand starts it at
// midday through here.
export function fakeTimersAtMidday() {
  jest.useFakeTimers();
  setSystemTime(MIDDAY);
}
