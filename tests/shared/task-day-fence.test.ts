import { describe, expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#231. A task's due or start date is read as a day through `taskDay`
// (`src/shared/task-day.ts`), which reads a whole day in the task's own zone: read as an instant
// against a bound resolved in the viewer's zone, or as a day in the viewer's zone, a whole day of
// another zone lands a day off, and the chip, the groups and the counters disagree. This walks the
// source for the two direct shapes of that read. A read through an intermediate variable is not
// seen here; the integration tests in `integration-tests/all-day-zone.test.ts` cover the views.
const FORBIDDEN: { pattern: RegExp; why: string }[] = [
  {
    pattern:
      /(?:new Date|Date\.parse)\(\s*[\w.?]*\b(?:dueAt|startAt)\)\s*[<>]|[<>]=?\s*(?:new Date|Date\.parse)\(\s*[\w.?]*\b(?:dueAt|startAt)\)/,
    why: "a task's date compared as an instant; compare its taskDay with the viewer's day",
  },
  {
    pattern:
      /\b(?:calendarDateIn|dayIn)\(\s*(?:new Date\()?[\w.?]*\b(?:dueAt|startAt)\b[^,]*,(?!\s*[\w.?]*\btimezone\b)/,
    why: "a task's date read as a day in a zone that is not its own; use taskDay",
  },
];

const HELPER = "src/shared/task-day.ts";

async function sources(): Promise<{ path: string; text: string }[]> {
  const files: { path: string; text: string }[] = [];
  for await (const path of new Glob("src/**/*.{ts,tsx}").scan(".")) {
    if (path === HELPER) continue;
    files.push({ path, text: await Bun.file(path).text() });
  }
  return files;
}

describe("a task's date is read as a day through taskDay", () => {
  test("the walk reads the server, the client and the shared rules", async () => {
    const paths = (await sources()).map((file) => file.path);
    expect(paths).toContain("src/api/features/tasks/views/views.service.ts");
    expect(paths).toContain("src/client/lib/taskBoard.ts");
    expect(paths).toContain("src/shared/view-filters.ts");
  });

  test.each([
    ["return task.dueAt !== null && new Date(task.dueAt) < tomorrow", 0],
    ["if (bounds.today > Date.parse(task.startAt)) return", 0],
    ["const day = calendarDateIn(task.dueAt, viewerTimeZone);", 1],
    ["dayIn(new Date(row.startAt), ctx.timeZone)", 1],
  ] as const)("the fence catches %p", (line, index) => {
    expect(FORBIDDEN[index]?.pattern.test(line)).toBe(true);
  });

  test.each([
    "calendarDateIn(task.dueAt, task.timezone)",
    "taskDay(task.dueAt, task, timeZone) < today",
    "new Date(task.dueAt).getTime() - new Date(task.startAt).getTime()",
  ])("the fence lets %p through", (line) => {
    for (const { pattern } of FORBIDDEN) expect(pattern.test(line)).toBe(false);
  });

  test.each(FORBIDDEN)("no source file has $why", async ({ pattern }) => {
    const hits: string[] = [];
    for (const { path, text } of await sources()) {
      text.split("\n").forEach((line, index) => {
        if (pattern.test(line))
          hits.push(`${path}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(hits).toEqual([]);
  });
});
