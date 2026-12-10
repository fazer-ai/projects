import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// NOTE: fazer-ai/projects#433, the verifier on #437. Only the screens the issue names answer their
// lists from the offline copy (My tasks and Inbox in list layout, a project's list); every other
// screen keeps its "no connection" state.
const page = (name: string) =>
  readFileSync(join(import.meta.dir, "../../src/client/pages", name), "utf8");

describe("the screens served from the offline copy", () => {
  test.each([
    ["MyTasksPage.tsx", 'useOfflineScreen(layout === "list")'],
    ["ProjectPage.tsx", 'useOfflineScreen(layout === "list")'],
    ["InboxPage.tsx", "useOfflineScreen(true)"],
  ])("%s says so, in list layout only", (name, call) => {
    expect(page(name)).toContain(call);
  });

  // NOTE: Codex r58 on #437. On the page itself, not inside one scope's board: Today and Next 7 days
  // mount neither of the others.
  test("My tasks says so for every scope, from the page itself", () => {
    const source = page("MyTasksPage.tsx");
    const start = source.indexOf("export function MyTasksPage(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain('useOfflineScreen(layout === "list")');
    expect(source.split("useOfflineScreen(").length - 1).toBe(1);
  });

  test.each([
    "SavedViewPage.tsx",
    "ReviewsPage.tsx",
    "PersonPage.tsx",
    "TrashPage.tsx",
  ])("%s does not", (name) => {
    expect(page(name)).not.toContain("useOfflineScreen");
  });
});
