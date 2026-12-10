import { describe, expect, test } from "bun:test";
import {
  scheduleUpdateChecks,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_MIN_GAP_MS,
} from "@/client/lib/serviceWorkerUpdates";

// NOTE: fazer-ai/projects#607, from fazer-ai/bunfire#485. The clock and the timer are injected: no test waits for real time.
function setup() {
  let clock = 1_000_000;
  const timers: { callback: () => void; ms: number }[] = [];
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  let checks = 0;
  const dispose = scheduleUpdateChecks({
    check: () => {
      checks += 1;
    },
    window: win,
    document: doc,
    now: () => clock,
    setTimer: (callback, ms) => {
      timers.push({ callback, ms });
      return timers.length;
    },
    clearTimer: () => {
      timers.length = 0;
    },
  });
  return {
    win,
    doc,
    dispose,
    timers,
    checks: () => checks,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe("scheduleUpdateChecks", () => {
  test("a window that gains focus looks for a new version, with no visibility change", () => {
    const s = setup();
    s.advance(UPDATE_CHECK_MIN_GAP_MS);
    s.win.dispatchEvent(new Event("focus"));
    expect(s.checks()).toBe(1);
  });

  test("a tab that becomes visible looks too", () => {
    const s = setup();
    s.advance(UPDATE_CHECK_MIN_GAP_MS);
    s.doc.dispatchEvent(new Event("visibilitychange"));
    expect(s.checks()).toBe(1);
  });

  test("returns within a minute of the last check make one check, not several", () => {
    const s = setup();
    s.advance(UPDATE_CHECK_MIN_GAP_MS);
    s.win.dispatchEvent(new Event("focus"));
    s.advance(UPDATE_CHECK_MIN_GAP_MS - 1);
    s.doc.dispatchEvent(new Event("visibilitychange"));
    s.win.dispatchEvent(new Event("focus"));
    expect(s.checks()).toBe(1);
    s.advance(1);
    s.win.dispatchEvent(new Event("focus"));
    expect(s.checks()).toBe(2);
  });

  test("a focus right after the page loaded does not check again", () => {
    const s = setup();
    s.win.dispatchEvent(new Event("focus"));
    expect(s.checks()).toBe(0);
  });

  test("a visibility change to hidden does not check", () => {
    const s = setup();
    s.advance(UPDATE_CHECK_MIN_GAP_MS);
    s.doc.visibilityState = "hidden";
    s.doc.dispatchEvent(new Event("visibilitychange"));
    expect(s.checks()).toBe(0);
  });

  test("left alone, it checks every 15 minutes, and the timer's check counts for the gap", () => {
    const s = setup();
    expect(s.timers).toHaveLength(1);
    expect(s.timers[0]?.ms).toBe(15 * 60 * 1000);
    expect(UPDATE_CHECK_INTERVAL_MS).toBe(15 * 60 * 1000);
    s.advance(UPDATE_CHECK_INTERVAL_MS);
    s.timers[0]?.callback();
    expect(s.checks()).toBe(1);
    s.win.dispatchEvent(new Event("focus"));
    expect(s.checks()).toBe(1);
  });

  test("disposed, nothing checks anymore", () => {
    const s = setup();
    s.dispose();
    s.advance(UPDATE_CHECK_MIN_GAP_MS);
    s.win.dispatchEvent(new Event("focus"));
    s.doc.dispatchEvent(new Event("visibilitychange"));
    expect(s.checks()).toBe(0);
    expect(s.timers).toHaveLength(0);
  });
});
