import { afterEach, describe, expect, test } from "bun:test";
import * as mutations from "@/client/lib/taskMutations";
import {
  approveTaskReview,
  cancelTaskReview,
  changeDates,
  completeOccurrence,
  completeWithStatus,
  deleteTaskIntent,
  getTaskSnapshot,
  getTaskSnapshotReadAt,
  moveTaskTo,
  nudgeTaskReview,
  patchFields,
  recordTaskRead,
  removeTaskRecurrence,
  reopenTask,
  requestTaskReview,
  requestTaskReviewChanges,
  resetTaskMutationsForTests,
  setTaskRecurrence,
  toggleDescriptionCheckbox,
  undoDates,
} from "@/client/lib/taskMutations";
import { tick } from "@/client/lib/taskParts";
import type { Task } from "@/client/lib/tasks";
import { deferred, installFakeApi } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#52. A row merges the snapshot cache over the task its list read
// (`fresherTask`), so every write that learns something about the task has to leave it there;
// `moveTaskTo` did not, and the row kept the old project until the reread. The
// table below is one case per write, and the last test fails when the module exports something this
// file has not classified, so a new write cannot skip the question.

const RULE = {
  rrule: "FREQ=DAILY",
  shorthand: "daily",
} as unknown as NonNullable<Task["recurrence"]>;

const base = makeTask({ id: "1", updatedAt: "2026-09-01T12:00:00.000Z" });
const later = (changes: Partial<Task>): Task => ({
  ...base,
  ...changes,
  updatedAt: "2026-09-02T12:00:00.000Z",
});
const moved = later({
  projectId: "20",
  project: { id: "20", title: "Operação", kind: "STANDARD" },
});
const patched = later({ title: "Pagar o DAS de setembro" });
const asked = later({
  review: { id: "50", approver: { id: "2" } },
} as unknown as Partial<Task>);
const approved = later({ isOpen: false, title: "Aprovada" });
const sentBack = later({ title: "Devolvida" });

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

function serve() {
  const api = installFakeApi({
    "PATCH /api/v1/tasks/:id": () => patched,
    "POST /api/v1/tasks/:id/complete": () => ({
      task: patched,
      rolled: null,
    }),
    "POST /api/v1/tasks/:id/reopen": () => patched,
    "POST /api/v1/tasks/:id/description/checkbox": () => patched,
    "POST /api/v1/tasks/:id/move": () => moved,
    "PUT /api/v1/tasks/:id/recurrence": () => ({ ...RULE, next: [] }),
    "DELETE /api/v1/tasks/:id/recurrence": () => ({ success: true }),
    "DELETE /api/v1/tasks/:id": () => ({ success: true }),
    "POST /api/v1/tasks/:id/review": () => ({ task: asked }),
    "DELETE /api/v1/tasks/:id/review": () => ({ task: patched }),
    "POST /api/v1/tasks/:id/review/approve": () => ({
      task: approved,
      rolled: null,
    }),
    "POST /api/v1/tasks/:id/review/request-changes": () => ({
      task: sentBack,
      comment: { id: "90" },
    }),
    "POST /api/v1/tasks/:id/review/nudge": () => ({ task: asked }),
  });
  restore = api.restore;
}

// NOTE: puts `task` in the cache the way a write does, through a PATCH answering it.
async function seed(task: Task): Promise<void> {
  restore?.();
  const api = installFakeApi({ "PATCH /api/v1/tasks/:id": () => task });
  await patchFields(task.id, { title: task.title });
  api.restore();
  serve();
}

// NOTE: fazer-ai/projects#313, Codex r5 on #331. A write's answer is the task as the server had it
// after the write began, so its snapshot carries when the write started (before its request): a
// read of the same version that started later keeps what it brought.
describe("every write that answers the task stamps its snapshot with the write's start", () => {
  const writes: Array<[string, () => Promise<unknown>]> = [
    ["moveTaskTo", () => moveTaskTo("1", "20")],
    ["patchFields", () => patchFields("1", { title: patched.title })],
    [
      "toggleDescriptionCheckbox",
      () =>
        toggleDescriptionCheckbox("1", { index: 0, checked: false, text: "a" }),
    ],
    ["changeDates", () => changeDates(base, { dueAt: "2026-09-10" })],
    ["undoDates", () => undoDates("1", { dueAt: null })],
    ["completeOccurrence", () => completeOccurrence(base.id, base.updatedAt)],
    ["reopenTask", () => reopenTask("1")],
    ["requestTaskReview", () => requestTaskReview("1", "2", "complete")],
    ["cancelTaskReview", () => cancelTaskReview("1", "50")],
    ["nudgeTaskReview", () => nudgeTaskReview("1", "50")],
    ["approveTaskReview", () => approveTaskReview("1", "50")],
    [
      "requestTaskReviewChanges",
      () => requestTaskReviewChanges("1", "50", "Falta o anexo"),
    ],
  ];
  for (const [name, write] of writes) {
    test(name, async () => {
      serve();
      const before = tick();
      await write();
      const stamped = getTaskSnapshotReadAt("1");
      expect(stamped).toBeGreaterThan(before);
      expect(stamped).toBeLessThan(tick());
    });
  }

  test("the stamp is taken before the request, not when its answer lands", async () => {
    const answer = deferred<Task>();
    const api = installFakeApi({
      "PATCH /api/v1/tasks/:id": () => answer.promise,
    });
    restore = api.restore;
    const write = patchFields("1", { title: patched.title });
    while (api.calls.length === 0) await Bun.sleep(1);
    const during = tick();
    answer.resolve(patched);
    await write;
    expect(getTaskSnapshotReadAt("1")).toBeLessThan(during);
  });

  // NOTE: fazer-ai/projects#277's nudge is held to the same rule.
  test("a nudge's stamp is taken before its request, not when its answer lands", async () => {
    const answer = deferred<unknown>();
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/review/nudge": () => answer.promise,
    });
    restore = api.restore;
    const write = nudgeTaskReview("1", "50");
    while (api.calls.length === 0) await Bun.sleep(1);
    const during = tick();
    answer.resolve({ task: asked });
    await write;
    expect(getTaskSnapshotReadAt("1")).toBeLessThan(during);
  });

  test("a recurrence write keeps the stamp of the answer the rest of the snapshot came from", async () => {
    await seed(base);
    const seeded = getTaskSnapshotReadAt("1");
    await setTaskRecurrence("1", "daily");
    expect(getTaskSnapshotReadAt("1")).toBe(seeded);
    await removeTaskRecurrence("1");
    expect(getTaskSnapshotReadAt("1")).toBe(seeded);
  });
});

describe("every write leaves what it learned about the task in the snapshot", () => {
  test("moveTaskTo: the moved task, with its new project", async () => {
    serve();
    await moveTaskTo("1", "20");
    expect(getTaskSnapshot("1")).toEqual(moved);
  });

  test("patchFields, changeDates and undoDates: the task the PATCH answered", async () => {
    serve();
    await patchFields("1", { title: patched.title });
    expect(getTaskSnapshot("1")).toEqual(patched);
    resetTaskMutationsForTests();
    await changeDates(base, { dueAt: "2026-09-10" });
    expect(getTaskSnapshot("1")).toEqual(patched);
    resetTaskMutationsForTests();
    await undoDates("1", { dueAt: null });
    expect(getTaskSnapshot("1")).toEqual(patched);
  });

  test("completeOccurrence and reopenTask: the task the call answered", async () => {
    serve();
    await completeOccurrence(base.id, base.updatedAt);
    expect(getTaskSnapshot("1")).toEqual(patched);
    resetTaskMutationsForTests();
    await reopenTask("1");
    expect(getTaskSnapshot("1")).toEqual(patched);
  });

  // NOTE: fazer-ai/projects#272. The status field's completion answers the task with the
  // completion's `completionId` and `rolled` beside it; the snapshot keeps only the task.
  test("completeWithStatus: the task the PATCH answered, without the completion's own fields", async () => {
    restore = installFakeApi({
      "PATCH /api/v1/tasks/:id": () => ({
        ...patched,
        completionId: "7",
        rolled: null,
      }),
    }).restore;
    await completeWithStatus("1", "9", null);
    expect(getTaskSnapshot("1")).toEqual(patched);
  });

  // NOTE: Codex r1 on #377. The same `{ statusId, occurrence }` from the board's drop and the panel's
  // field is one request, but each caller reads the answer in its own shape: the task for
  // `patchFields`, `/complete`'s for `completeWithStatus`, whichever of the two went first.
  test.each([
    ["patchFields first", true],
    ["completeWithStatus first", false],
  ])(
    "one PATCH for the same status and occurrence, each caller answered in its own shape (%s)",
    async (_, fieldsFirst) => {
      let answer: (value: unknown) => void = () => {};
      const api = installFakeApi({
        "PATCH /api/v1/tasks/:id": () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      });
      restore = api.restore;
      const fields = () =>
        patchFields("1", { statusId: "9", occurrence: null });
      const closing = () => completeWithStatus("1", "9", null);
      const [first, second] = fieldsFirst
        ? [fields(), closing()]
        : [closing(), fields()];
      await new Promise((resolve) => setTimeout(resolve, 10));
      answer({ ...patched, completionId: "7", rolled: null });
      const [a, b] = await Promise.all([first, second]);
      const task = (fieldsFirst ? a : b) as Task;
      const completion = (fieldsFirst ? b : a) as Awaited<
        ReturnType<typeof completeWithStatus>
      >;
      expect(api.calls.filter((call) => call.method === "PATCH")).toHaveLength(
        1,
      );
      expect(task.id).toBe("1");
      expect(task.title).toBe(patched.title);
      expect(completion.task).toEqual(patched);
      expect(completion.completionId).toBe("7");
      expect(completion.rolled).toBeNull();
    },
  );

  // NOTE: the panel's retry of a field save sends the key it kept (`TaskPanelBody`), and fusion is by
  // that key: two saves of the same fields under two keys are two requests, each with its own.
  test("patchFields forwards the caller's Idempotency-Key, and fuses by it", async () => {
    const api = installFakeApi({ "PATCH /api/v1/tasks/:id": () => patched });
    restore = api.restore;
    await Promise.all([
      patchFields("1", { title: "x" }, "key-a"),
      patchFields("1", { title: "x" }, "key-b"),
    ]);
    const keys = api.calls
      .filter((call) => call.method === "PATCH")
      .map((call) => call.headers["idempotency-key"]);
    expect(keys).toEqual(["key-a", "key-b"]);
  });

  test("setTaskRecurrence: a known task takes the rule it now has, without the preview of next dates", async () => {
    await seed(base);
    await setTaskRecurrence("1", "daily");
    expect(getTaskSnapshot("1")).toEqual({ ...base, recurrence: RULE });
  });

  test("removeTaskRecurrence: a known task loses its rule", async () => {
    await seed({ ...base, recurrence: RULE });
    await removeTaskRecurrence("1");
    expect(getTaskSnapshot("1")).toEqual({ ...base, recurrence: null });
  });

  test("a recurrence write on a task the cache never held starts no snapshot from a bare rule", async () => {
    serve();
    await setTaskRecurrence("1", "daily");
    await removeTaskRecurrence("1");
    expect(getTaskSnapshot("1")).toBeUndefined();
  });

  test("deleteTaskIntent: the snapshot is gone", async () => {
    await seed(base);
    await deleteTaskIntent("1");
    expect(getTaskSnapshot("1")).toBeUndefined();
  });

  test("recordTaskRead: a newer read or a tie replaces the snapshot, an older one does not (fazer-ai/projects#49)", async () => {
    await seed(patched);
    recordTaskRead("1", { ...base, title: "leitura velha" });
    expect(getTaskSnapshot("1")).toEqual(patched);
    const tie = { ...patched, title: "outra aba, mesmo instante" };
    recordTaskRead("1", tie);
    expect(getTaskSnapshot("1")).toEqual(tie);
    const newer = {
      ...patched,
      title: "outra aba, depois",
      updatedAt: "2026-09-03T12:00:00.000Z",
    };
    recordTaskRead("1", newer);
    expect(getTaskSnapshot("1")).toEqual(newer);
  });

  test("recordTaskRead: a 404 (null) evicts, and a read never starts a snapshot the cache did not hold", async () => {
    await seed(base);
    recordTaskRead("1", null);
    expect(getTaskSnapshot("1")).toBeUndefined();
    recordTaskRead("1", patched);
    expect(getTaskSnapshot("1")).toBeUndefined();
  });

  // NOTE: fazer-ai/projects#260. Each review write answers the task as it left it: with the
  // request, without it, or completed by the approval.
  test("the five review writes: the task each one answered", async () => {
    serve();
    await requestTaskReview("1", "2", "complete");
    expect(getTaskSnapshot("1")).toEqual(asked);
    await nudgeTaskReview("1", "50");
    expect(getTaskSnapshot("1")).toEqual(asked);
    await cancelTaskReview("1", "50");
    expect(getTaskSnapshot("1")).toEqual(patched);
    await approveTaskReview("1", "50");
    expect(getTaskSnapshot("1")).toEqual(approved);
    await requestTaskReviewChanges("1", "50", "Falta o anexo");
    expect(getTaskSnapshot("1")).toEqual(sentBack);
  });

  test("the module exports nothing this file has not classified", () => {
    const writesCovered = [
      "approveTaskReview",
      "cancelTaskReview",
      "changeDates",
      "completeOccurrence",
      "completeWithStatus",
      "deleteTaskIntent",
      "moveTaskTo",
      "nudgeTaskReview",
      "patchFields",
      "removeTaskRecurrence",
      "reopenTask",
      "requestTaskReview",
      "requestTaskReviewChanges",
      "setTaskRecurrence",
      "toggleDescriptionCheckbox",
      "undoDates",
    ];
    // NOTE: a reorder answers positions for several tasks, which every row reads from its list's
    // reread, so no snapshot is read for what it changes.
    // NOTE: fazer-ai/projects#1341. A merge leaves the target's new text out of the cache on purpose:
    // kept as this tab's own version, an edit begun on the text from before it would be saved over the
    // merged one with no conflict. Both screens read the tasks again.
    const writesWithoutTaskState = ["mergeTaskInto", "reorderInProject"];
    const notWrites = [
      "AheadFailedError",
      "clearTaskSnapshots",
      "fresherTask",
      "getTaskSnapshot",
      "getTaskSnapshotReadAt",
      "isTaskBusy",
      "newestVersion",
      "previewTaskMerge",
      "sameOutside",
      "readAfterReorders",
      "recordTaskRead",
      "resetTaskMutationsForTests",
      "restorableDate",
      // NOTE: fazer-ai/projects#1314. Who a write was made by, read by the merge screens' loops.
      "submittedBy",
      "useMergeHolds",
      "writesAhead",
      "useTaskBusy",
      "useTaskSnapshot",
    ];
    expect(Object.keys(mutations).sort()).toEqual(
      [...writesCovered, ...writesWithoutTaskState, ...notWrites].sort(),
    );
  });
});

// NOTE: Codex r20 on #437. A task read back from the offline copy stands for the read the copy kept,
// so a newer count laid over the snapshot is not taken back by a read that only reached the copy.
describe("a read from the offline copy", () => {
  test("stamps the snapshot with the copy's own read", async () => {
    const api = installFakeApi({
      "PATCH /api/v1/tasks/:id": () => patched,
    });
    restore = api.restore;
    await patchFields("1", { title: patched.title });
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_CACHED_HEADER, OFFLINE_READ_STAMP_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    const copy = unwrap({
      data: { ...patched, updatedAt: "2026-09-03T12:00:00.000Z" },
      error: null,
      status: 200,
      headers: new Headers({
        [OFFLINE_CACHED_HEADER]: "2026-09-03T12:00:00.000Z",
        [OFFLINE_READ_STAMP_HEADER]: "7",
      }),
    } as never) as Task;
    recordTaskRead("1", copy, tick());
    expect(getTaskSnapshotReadAt("1")).toBe(7);
  });
});

// NOTE: Codex r48 on #437. The snapshots go with the person signed in, and a write started before
// that lays none.
describe("the snapshots across a change of person", () => {
  test("a write answered after they were cleared lays no snapshot", async () => {
    const answer = deferred<Task>();
    const api = installFakeApi({
      "PATCH /api/v1/tasks/:id": () => answer.promise,
    });
    restore = api.restore;
    const writing = patchFields("1", { title: "x" });
    for (let i = 0; i < 20 && !api.calls.some((c) => c.method === "PATCH"); i++)
      await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.calls.some((c) => c.method === "PATCH")).toBe(true);
    (mutations as { clearTaskSnapshots?: () => void }).clearTaskSnapshots?.();
    answer.resolve(makeTask({ id: "1", title: "x" }));
    await writing;
    expect(getTaskSnapshot("1")).toBeUndefined();
  });
});

// NOTE: Codex r49 on #437.
describe("the snapshot and the offline copy", () => {
  test("a recurrence write after a task read from a copy kept by another tab still lands", async () => {
    await seed(base);
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const copy = unwrap({
      data: { ...base, updatedAt: "2026-09-02T12:00:00.000Z" },
      error: null,
      status: 200,
      headers: new Headers({
        [OFFLINE_CACHED_HEADER]: "2026-09-02T12:00:00.000Z",
      }),
    } as never) as Task;
    recordTaskRead("1", copy, tick());
    await setTaskRecurrence("1", "daily");
    expect(getTaskSnapshot("1")?.recurrence).toEqual(RULE);
  });

  test("a copy read before a confirmed write does not take back its snapshot on a tie", async () => {
    await seed(base);
    await setTaskRecurrence("1", "daily");
    const { unwrap } = await import("@/client/lib/tasks");
    const { OFFLINE_BEHIND_WRITE_HEADER, OFFLINE_CACHED_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    const copy = unwrap({
      data: { ...base, recurrence: null },
      error: null,
      status: 200,
      headers: new Headers({
        [OFFLINE_CACHED_HEADER]: "2026-09-01T12:00:00.000Z",
        [OFFLINE_BEHIND_WRITE_HEADER]: "1",
      }),
    } as never) as Task;
    recordTaskRead("1", copy, tick());
    expect(getTaskSnapshot("1")?.recurrence).toEqual(RULE);
  });
});
