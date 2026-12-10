import { expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: fazer-ai/projects#260, Codex r10 on #262. Approving a review is a completion, and what
// follows a completion in the client (the toast, an Undo bound to the completion recorded, the
// live views read again) is written once, in `useTaskActions`. The approval had a copy of it in
// the panel, which offered an Undo the original withholds. Whoever calls one of the two writes
// from anywhere else fails here, and goes through the hook's `complete` or `approve` instead.
const WRITES = [
  "completeOccurrence",
  "approveTaskReview",
  "completeWithStatus",
];
const ALLOWED = new Set([
  "src/client/lib/taskMutations.ts",
  "src/client/components/tasks/useTaskActions.ts",
]);

test("the writes that complete a task are called from useTaskActions alone", async () => {
  const callers: string[] = [];
  let seen = 0;
  for await (const path of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
    seen += 1;
    if (ALLOWED.has(path)) continue;
    const source = await Bun.file(path).text();
    for (const write of WRITES) {
      if (new RegExp(`\\b${write}\\s*\\(`).test(source)) {
        callers.push(`${path}: ${write}`);
      }
    }
  }
  expect(seen).toBeGreaterThan(100);
  expect(callers).toEqual([]);
  // NOTE: and the hook does call both, or this guards nothing.
  const hook = await Bun.file(
    "src/client/components/tasks/useTaskActions.ts",
  ).text();
  for (const write of WRITES) expect(hook).toContain(`${write}(`);
});

// NOTE: fazer-ai/projects#272. A PATCH of `statusId` into a DONE status completes the task too, and
// the panel's status field had its own copy of what follows (no toast, no Undo). A field PATCH that
// carries a status, or the `occurrence` that binds one to the occurrence on screen, is written in
// the shared code alone: anywhere else it goes through `useTaskActions().changeStatus`, or, for the
// board's drop into a DONE column, `completeIntoStatus` (fazer-ai/projects#378).
const PATCH_CALL =
  /\b(?:patchFields|patchTask|apiPatchTask)\s*\(([^;]*?)\)\s*[;,)]/gs;
const CLOSING_KEY = /\b(?:statusId|occurrence)\b/;
const PATCH_ALLOWED = new Set([...ALLOWED, "src/client/lib/tasks.ts"]);

test("a PATCH that can close a task is written in the shared code alone", async () => {
  const callers: string[] = [];
  for await (const path of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
    if (PATCH_ALLOWED.has(path)) continue;
    const source = await Bun.file(path).text();
    for (const match of source.matchAll(PATCH_CALL)) {
      if (CLOSING_KEY.test(match[1] ?? ""))
        callers.push(`${path}: ${match[0]}`);
    }
  }
  expect(callers).toEqual([]);
  // NOTE: the pattern does see such a call, or this guards nothing.
  const sample = "await patchFields(task.id, { statusId });";
  expect(
    [...sample.matchAll(PATCH_CALL)].some((m) => CLOSING_KEY.test(m[1] ?? "")),
  ).toBe(true);
  const hook = await Bun.file(
    "src/client/components/tasks/useTaskActions.ts",
  ).text();
  expect(hook).toMatch(
    /patchFields\(\s*task\.id,[^;]*\{ statusId: status\.id \}/,
  );
});
