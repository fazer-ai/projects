import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// NOTE: fazer-ai/projects#654 (Codex r1 on #1015). The entry point renders the whole app, so it is not
// imported here: its source is read instead. The recent errors a bug report offers come from the
// listeners `installRecentErrorCapture` adds, and from what an error boundary catches; without both
// at boot, a real exception never reaches the report panel nor its suggestion.
const entry = readFileSync(
  join(import.meta.dir, "../../src/client/frontend.tsx"),
  "utf8",
);

test("the entry point installs the recent-errors capture at boot, before the app renders", () => {
  const install = entry.search(/^installRecentErrorCapture\(\);$/m);
  expect(install).toBeGreaterThan(-1);
  expect(install).toBeLessThan(entry.indexOf("root.render("));
});

test("an error a boundary catches is recorded among the recent errors", () => {
  expect(entry).toMatch(/onCaughtError:[\s\S]*recordException\(error\)/);
});
