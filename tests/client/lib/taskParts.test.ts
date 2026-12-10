/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  removeAttachment,
  restoreAttachment,
  uploadAttachment,
} from "@/client/lib/attachments";
import { approveReview, requestReviewChanges } from "@/client/lib/reviews";
import {
  countIsCurrent,
  resetTaskPartsForTests,
  type TaskPart,
  taskReadSettled,
  taskReadStarted,
} from "@/client/lib/taskParts";
import {
  completeTask,
  deleteComment,
  patchTask,
  postComment,
  reopenTask,
} from "@/client/lib/tasks";
import { deferred, installFakeApi, reply } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#297, Codex r2 on #312. Every write of this tab that can raise a count of
// a task's comments, files or completions marks that part changed through the API function itself
// (`changingPart`), answered or not, so a count read before it is never trusted to skip a read.

// NOTE: a read of task 1 that succeeded, and when it started: the `asOf` its counts carry.
function readOfTask(): number {
  const at = taskReadStarted("1");
  taskReadSettled("1", at, true);
  return at;
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  resetTaskPartsForTests();
});

const task = makeTask({ id: "1" });
const file = {
  id: "7",
  taskId: "1",
  fileName: "nota.txt",
  contentType: "text/plain",
  size: 4,
  status: "READY",
  url: "/api/v1/attachments/7/content",
  previewKind: null,
  uploadedBy: null,
  createdAt: "2026-09-02T12:00:00.000Z",
  deletedAt: null,
};

const raising: [string, TaskPart, string, unknown, () => Promise<unknown>][] = [
  [
    "posting a comment",
    "comments",
    "POST /api/v1/tasks/:id/comments",
    { id: "10" },
    () => postComment("1", "Oi"),
  ],
  [
    "asking for changes on a review (a comment in the thread)",
    "comments",
    "POST /api/v1/tasks/:id/review/request-changes",
    { task, comment: { id: "10" } },
    () => requestReviewChanges("1", "3", "Falta o anexo"),
  ],
  [
    "uploading a file",
    "attachments",
    "POST /api/v1/tasks/:id/attachments",
    { attachment: file, upload: null },
    () => uploadAttachment("1", new File(["nota"], "nota.txt")),
  ],
  [
    "restoring a removed file",
    "attachments",
    "POST /api/v1/attachments/:id/restore",
    {},
    () => restoreAttachment({ id: "7", taskId: "1" }),
  ],
  [
    "completing",
    "completions",
    "POST /api/v1/tasks/:id/complete",
    { task, rolled: null },
    () => completeTask("1"),
  ],
  [
    "approving a review (it completes the task)",
    "completions",
    "POST /api/v1/tasks/:id/review/approve",
    { task, rolled: null },
    () => approveReview("1", "3"),
  ],
];

// NOTE: the verifier on #312. A status change's answer is the task with the server's count, which
// the panel merges; marking the history on every answered change read it on each one, though most
// record no completion. Only a change that got no answer is marked.
describe("a status change marks the history only when it got no answer", () => {
  test("answered: the count comes with the answer, nothing is marked", async () => {
    restore = installFakeApi({ "PATCH /api/v1/tasks/:id": () => task }).restore;
    const before = readOfTask();
    await patchTask("1", { statusId: "9" });
    expect(countIsCurrent("1", "completions", before)).toBe(true);
  });

  test("no answer: it may have landed, the history is marked", async () => {
    restore = installFakeApi({
      "PATCH /api/v1/tasks/:id": () =>
        reply(500, { error: "Internal Server Error" }),
    }).restore;
    const before = readOfTask();
    await expect(patchTask("1", { statusId: "9" })).rejects.toThrow();
    expect(countIsCurrent("1", "completions", before)).toBe(false);
  });
});

describe("a write that can raise a count marks its part changed", () => {
  test.each(raising)(
    "%s, answered",
    async (_name, part, route, body, write) => {
      restore = installFakeApi({ [route]: () => body }).restore;
      const before = readOfTask();
      await write();
      expect(countIsCurrent("1", part, before)).toBe(false);
      expect(countIsCurrent("1", part, readOfTask())).toBe(true);
    },
  );

  test.each(raising)(
    "%s, failed (it may still have landed)",
    async (_name, part, route, _body, write) => {
      restore = installFakeApi({
        [route]: () => reply(500, { error: "Internal Server Error" }),
      }).restore;
      const before = readOfTask();
      await expect(write()).rejects.toThrow();
      expect(countIsCurrent("1", part, before)).toBe(false);
    },
  );
});

// NOTE: a read that started while the write was out may have counted from before it landed.
test("the part is marked once the write settles, not when it is sent", async () => {
  const answer = deferred<unknown>();
  restore = installFakeApi({
    "POST /api/v1/tasks/:id/comments": () => answer.promise,
  }).restore;
  const posting = postComment("1", "Oi");
  await Promise.resolve();
  const readDuring = readOfTask();
  answer.resolve({ id: "10" });
  await posting;
  expect(countIsCurrent("1", "comments", readDuring)).toBe(false);
});

describe("a write that can only lower a count, or touches none, marks nothing", () => {
  const parts: TaskPart[] = ["comments", "attachments", "completions"];
  test.each<[string, string, unknown, () => Promise<unknown>]>([
    [
      "deleting a comment",
      "DELETE /api/v1/comments/:id",
      {},
      () => deleteComment("10"),
    ],
    [
      "removing a file",
      "DELETE /api/v1/attachments/:id",
      {},
      () => removeAttachment("7"),
    ],
    ["reopening", "POST /api/v1/tasks/:id/reopen", task, () => reopenTask("1")],
    [
      "renaming",
      "PATCH /api/v1/tasks/:id",
      task,
      () => patchTask("1", { title: "Outro" }),
    ],
  ])("%s", async (_name, route, body, write) => {
    restore = installFakeApi({ [route]: () => body }).restore;
    const before = readOfTask();
    await write();
    for (const part of parts) {
      expect(countIsCurrent("1", part, before)).toBe(true);
    }
  });
});

// NOTE: Codex r8 on #437. A read answered from the offline copy (or one that failed) settles the
// task's read, and still its zeros are not current: the copy's parts may be newer than its task.
describe("a read settled without trust", () => {
  test("its counts are not current", () => {
    const at = taskReadStarted("9");
    taskReadSettled("9", at, false);
    expect(countIsCurrent("9", "attachments", at)).toBe(false);
    const next = taskReadStarted("9");
    taskReadSettled("9", next, true);
    expect(countIsCurrent("9", "attachments", next)).toBe(true);
  });
});
