import { setSystemTime, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts: the clock frozen at the present and never put back,
// which reads within a second of the real clock until a second has gone by (Codex r1 on #157).
test("a clock frozen at the present and left", () => {
  setSystemTime(new Date());
});

test("a second test, a moment later", async () => {
  await new Promise((resolve) => setTimeout(resolve, 250));
});
