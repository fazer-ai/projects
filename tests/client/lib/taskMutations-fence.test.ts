import { describe, expect, test } from "bun:test";

// NOTE: round 31 review. `taskMutations.ts` is the ONLY caller allowed to reach a task write on
// the api client directly (every guard - completion lock, fusion, busy state, date baseline - lives
// there, evaluated inside the queued action). A component importing one of these functions straight
// from `tasks.ts` would carry its own write logic again, exactly the defect this round fixed. This
// test fails the moment that happens, instead of relying on review to catch it by eye.
const TASK_WRITE_EXPORTS = [
  "patchTask",
  "completeTask",
  "reopenTask",
  "moveTask",
  "deleteTask",
  "setRecurrence",
  "removeRecurrence",
  "previewMerge",
  "mergeTask",
];

// NOTE: an import can rename what it pulls in (`import { patchTask as apiPatchTask }`), so the fence
// matches on the ORIGINAL export name inside a `{ ... } from "@/client/lib/tasks"` clause, not on the
// local binding it is used under.
function importedTaskWriteNames(source: string): string[] {
  const found: string[] = [];
  const importRe =
    /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']@\/client\/lib\/tasks["']/g;
  for (const match of source.matchAll(importRe)) {
    const clause = match[1] ?? "";
    for (const rawSpecifier of clause.split(",")) {
      const specifier = rawSpecifier.trim();
      if (!specifier) continue;
      // NOTE: a `type X` specifier inside a mixed import, or the "as" alias's ORIGINAL half.
      const name = specifier
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name && TASK_WRITE_EXPORTS.includes(name)) found.push(name);
    }
  }
  return found;
}

// NOTE: fazer-ai/projects#260, Codex r3 on #262. The four writes of a review request are writes to
// the task too (an approval completes it, and rolls it when it recurs), so they live behind the
// same fence: `lib/reviews.ts` holds the raw calls and only `taskMutations.ts` may import them.
const REVIEW_WRITE_EXPORTS = [
  "requestReview",
  "cancelReview",
  "approveReview",
  "requestReviewChanges",
  "nudgeReview",
];

function importedReviewWriteNames(source: string): string[] {
  const found: string[] = [];
  const importRe =
    /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']@\/client\/lib\/reviews["']/g;
  for (const match of source.matchAll(importRe)) {
    for (const rawSpecifier of (match[1] ?? "").split(",")) {
      const name = rawSpecifier
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name && REVIEW_WRITE_EXPORTS.includes(name)) found.push(name);
    }
  }
  return found;
}

describe("review write fence (fazer-ai/projects#260)", () => {
  test("no file outside taskMutations.ts imports a review write from reviews.ts", async () => {
    const root = "src/client";
    const allowed = new Set([
      `${root}/lib/reviews.ts`,
      `${root}/lib/taskMutations.ts`,
    ]);
    const offenders: string[] = [];
    for (const relPath of new Bun.Glob("**/*.{ts,tsx}").scanSync(root)) {
      const path = `${root}/${relPath}`;
      if (allowed.has(path)) continue;
      const names = importedReviewWriteNames(await Bun.file(path).text());
      if (names.length > 0) offenders.push(`${path}: ${names.join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  test("every review write of reviews.ts is one the fence knows", async () => {
    // NOTE: a fifth write added to `reviews.ts` and left off the list would walk past the fence.
    const source = await Bun.file("src/client/lib/reviews.ts").text();
    const writes = [
      ...source.matchAll(/export async function (\w+)\([\s\S]*?\n\}/g),
    ]
      .filter((match) => /\.(post|put|patch|delete)\(/.test(match[0]))
      .map((match) => match[1]);
    expect(writes.sort()).toEqual([...REVIEW_WRITE_EXPORTS].sort());
  });

  test("the fence's own regex actually catches a violation", () => {
    const violation = `import { approveReview as approve, isMine } from "@/client/lib/reviews";`;
    expect(importedReviewWriteNames(violation)).toEqual(["approveReview"]);
  });
});

describe("task write fence (round 31 review)", () => {
  test("no file outside taskMutations.ts imports a task write from tasks.ts", async () => {
    const root = "src/client";
    const allowed = new Set([
      `${root}/lib/tasks.ts`,
      `${root}/lib/taskMutations.ts`,
    ]);
    const glob = new Bun.Glob("**/*.{ts,tsx}");
    const offenders: string[] = [];
    for (const relPath of glob.scanSync(root)) {
      const path = `${root}/${relPath}`;
      if (allowed.has(path)) continue;
      const source = await Bun.file(path).text();
      const names = importedTaskWriteNames(source);
      if (names.length > 0) {
        offenders.push(`${path}: ${names.join(", ")}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the fence's own regex actually catches a violation", () => {
    // NOTE: a fence test that always passes because its pattern never matches is worse than no
    // fence at all. Prove the matcher fires on the exact shape a violation would take.
    const violation = `import { patchTask as apiPatchTask, type Task } from "@/client/lib/tasks";`;
    expect(importedTaskWriteNames(violation)).toEqual(["patchTask"]);
  });
});

// Round 35 review, team decision (see decisions[]): rounds 31-34 each found a new way this module's
// OWN completion/reopen bookkeeping (a lock, a reopened-occurrence set, two retry-key maps) could
// disagree with what the server actually decided, because the server already owns eligibility --
// completing the same occurrence twice is a no-op by the recurrence rule's `rollSeq`
// (docs/recurrence.md), and a reopen with nothing eligible answers 422 -- and
// every fix added one more piece of state trying to reproduce that decision on the client. The fix
// this round deleted all of it rather than unifying it. This is the fence that keeps it deleted: a
// module-level `Map`/`Set` in this file is, by construction, memory of past completions/reopens
// surviving BETWEEN calls, which is exactly the shape every one of those four deleted maps had.
// `dateBaselines` (a cache of confirmed DATES, for `changeDates`'s own undo baseline -- never asked
// "was this occurrence already completed/reopened") and `busyCounts`/`busyListeners` (a live count of
// in-flight writes, cleared and re-set every request, never asked about occurrence identity either)
// are the two the team decision explicitly kept.
//
// Round 35-37 review added, then round 38 review REMOVED, a third and fourth exception:
// `pendingActionKeys` (an Idempotency-Key retained across a failed attempt, so a sequential retry
// could reuse it) and `patchActionGenerations` (a write-generation stamp deciding whether a retained
// key was still a genuine retry). Both were the same defect family this fence already exists to keep
// out -- a client-side structure surviving PAST one call's own response, standing in for something
// the server should own -- just applied to idempotency keys instead of completion state. Round 38's
// team decision deleted them rather than fixing the third bug that family produced (see decisions[]):
// no Idempotency-Key here now survives past the response it was minted for.
//
// Round 42 review widened `dateBaselines` into `taskSnapshots` (the FULL last-confirmed task, not
// just its dates) plus `snapshotListeners` (the `useTaskBusy`-style subscriber set `useTaskSnapshot`
// needs), so a row reads the task's freshest known state ahead of its list's reread. Same shape as the original exception -- a cache of what the server
// already answered, never a decision this module makes on the server's behalf -- just wider.
//
// fazer-ai/projects#313 (Codex r4 on #331) added `snapshotReadAt`: when the read behind each snapshot
// started, so a newer answer is told from an older one on a tie. It is a stamp on
// that same cache of server answers, set and dropped with the snapshot, never a decision.
describe("no client-side memory of completion/reopen state, or a retained idempotency key (round 35, round 38, round 42 review)", () => {
  const ALLOWED_STATE_NAMES = new Set([
    "taskSnapshots",
    "snapshotReadAt",
    "snapshotListeners",
    "busyCounts",
    "busyListeners",
    // NOTE: fazer-ai/projects#434. The versions this tab's own writes were answered with, beside the
    // snapshots: no completion state and no key (Codex r23 on #438).
    "savedVersions",
    // NOTE: the last task the queue had from the server, without the writes waiting laid over: a
    // cache of server answers a refused write's snapshot goes back to (Codex r68 on #438).
    "serverTasks",
  ]);

  test("taskMutations.ts declares no Map or Set beyond the allowed snapshot/busy caches", async () => {
    const source = await Bun.file("src/client/lib/taskMutations.ts").text();
    const declRe = /const\s+(\w+)\s*=\s*new\s+(Map|Set)\b/g;
    const offenders: string[] = [];
    for (const match of source.matchAll(declRe)) {
      const name = match[1] ?? "";
      if (!ALLOWED_STATE_NAMES.has(name)) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });

  test("the fence's own regex actually catches a violation", () => {
    const violation = `const completionLocks = new Map<string, string>();`;
    const declRe = /const\s+(\w+)\s*=\s*new\s+(Map|Set)\b/g;
    const found = [...violation.matchAll(declRe)].map((m) => m[1]);
    expect(found).toEqual(["completionLocks"]);
  });
});
