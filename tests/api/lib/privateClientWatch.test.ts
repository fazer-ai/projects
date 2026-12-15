import { describe, expect, test } from "bun:test";
import {
  createPrivateClientWatch,
  type PrivateMajorityReport,
} from "@/api/lib/privateClientWatch";

const setup = (window = 10, cooldownMs = 1000) => {
  const reports: PrivateMajorityReport[] = [];
  let clock = 0;
  const watch = createPrivateClientWatch({
    warn: (report) => reports.push(report),
    now: () => clock,
    window,
    cooldownMs,
  });
  return {
    reports,
    watch,
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

describe("private client watch", () => {
  // fullstack-master#802: on the cluster every recorded client was a load balancer pod. Each internal range alone
  // must be enough to say so.
  test("a window of internal clients warns, for every internal range", () => {
    for (const prefix of [
      "10.42.1.",
      "172.31.2.",
      "192.168.3.",
      "100.127.4.",
    ]) {
      const { reports, watch } = setup();
      for (let i = 1; i <= 10; i++) watch.record(`${prefix}${i}`);
      expect(`${prefix}: ${reports.length}`).toBe(`${prefix}: 1`);
      expect(reports[0]?.internal).toBe(10);
      expect(reports[0]?.examples).toHaveLength(3);
    }
  });

  test("public clients, including the addresses just outside the ranges, never warn", () => {
    const { reports, watch } = setup();
    for (let round = 0; round < 3; round++) {
      for (let i = 1; i <= 5; i++) watch.record(`172.32.0.${i}`);
      for (let i = 1; i <= 5; i++) watch.record(`100.128.0.${i}`);
    }
    expect(reports).toEqual([]);
  });

  test("a mixed window warns past half and not at half", () => {
    const majority = setup(9);
    for (let i = 0; i < 3; i++) {
      majority.watch.record(`10.42.0.${2 * i + 1}`);
      majority.watch.record(`10.42.0.${2 * i + 2}`);
      majority.watch.record(`172.32.0.${i + 1}`);
    }
    expect(majority.reports).toEqual([
      {
        window: 9,
        internal: 6,
        examples: ["10.42.0.6", "10.42.0.5", "10.42.0.4"],
      },
    ]);
    const half = setup(10);
    for (let i = 0; i < 5; i++) {
      half.watch.record(`10.42.0.${i + 1}`);
      half.watch.record(`203.0.113.${i + 1}`);
    }
    expect(half.reports).toEqual([]);
  });

  // NOTE: fixed batches would split an incident that straddles their boundary into two halves and
  // never warn; the window is the last `window` requests, wherever the process started.
  test("a majority across two batch boundaries still warns", () => {
    const { reports, watch } = setup(10);
    for (let i = 1; i <= 5; i++) watch.record(`203.0.113.${i}`);
    for (let i = 1; i <= 10; i++) watch.record(`10.42.1.${i}`);
    for (let i = 1; i <= 5; i++) watch.record(`203.0.113.${i}`);
    expect(reports.length).toBe(1);
    expect(reports[0]?.internal).toBeGreaterThan(5);
  });

  test("the examples come from the window that raised the warning", () => {
    const { reports, watch } = setup(10);
    watch.record("10.9.9.1");
    watch.record("10.9.9.2");
    for (let i = 1; i <= 8; i++) watch.record(`203.0.113.${i}`);
    expect(reports).toEqual([]);
    for (let i = 0; i < 10; i++) watch.record("192.168.7.7");
    expect(reports.at(-1)?.examples).toEqual(["192.168.7.7"]);
  });

  test("nothing is judged before a window fills", () => {
    const { reports, watch } = setup();
    for (let i = 1; i <= 9; i++) watch.record(`10.42.1.${i}`);
    expect(reports).toEqual([]);
  });

  // NOTE: one line per cooldown, not one per window: on a busy app the window refills in seconds.
  test("a second warning waits for the cooldown", () => {
    const { reports, watch, advance } = setup(10, 1000);
    const fill = () => {
      for (let i = 1; i <= 10; i++) watch.record(`10.42.1.${i}`);
    };
    fill();
    advance(999);
    fill();
    expect(reports).toHaveLength(1);
    advance(1);
    fill();
    expect(reports).toHaveLength(2);
  });
});
