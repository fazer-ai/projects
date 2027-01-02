import { expect, test } from "bun:test";
import { ACTIVITY_ACTIONS } from "@/shared/activity";
import {
  ACTIONS_WITHOUT_WEBHOOK,
  WEBHOOK_ATTEMPTS,
  WEBHOOK_EVENTS,
  WEBHOOK_RETRY_SECONDS,
} from "@/shared/webhooks";

test("every action of a task and a project is an event or was left out on purpose, never both", () => {
  const all = [...ACTIVITY_ACTIONS.TASK, ...ACTIVITY_ACTIONS.PROJECT];
  const decided: string[] = [...WEBHOOK_EVENTS, ...ACTIONS_WITHOUT_WEBHOOK];
  expect(new Set(decided)).toEqual(new Set<string>(all));
  expect(decided.length).toBe(new Set(decided).size);
});

test("eight attempts, each wait longer than the last, the whole inside a day", () => {
  expect(WEBHOOK_ATTEMPTS).toBe(8);
  expect([...WEBHOOK_RETRY_SECONDS]).toEqual(
    [...WEBHOOK_RETRY_SECONDS].sort((a, b) => a - b),
  );
  expect(WEBHOOK_RETRY_SECONDS.reduce((a, b) => a + b, 0)).toBeLessThan(86_400);
});
