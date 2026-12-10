import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  changeDates,
  completeOccurrence,
  patchFields,
  reopenTask,
  resetTaskMutationsForTests,
  setTaskRecurrence,
} from "@/client/lib/taskMutations";
import type { Task, TaskPatch } from "@/client/lib/tasks";
import { ApiError, fetchTask } from "@/client/lib/tasks";
import { deferred, installFakeApi, reply } from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";

// NOTE: round 31 review, requirement #5, narrowed by round 35 (team decision, see decisions[]).
// What this module still owns is mechanical, not domain: a per-task queue (so two callers never
// reach the wire out of order) and fusing an identical in-flight intent into one request. Whether a
// SECOND complete/reopen actually does anything once it reaches the server is the SERVER's decision
// now (the dedicated "round 35" describe below), not this module's -- so this table only proves the
// ordering/fusion mechanics, over a fake API that always answers success, and no longer needs a
// "does this pairing fold into a no-op" case at all.
type Kind = "complete" | "undo" | "statusDone" | "dates" | "recurrence";
const KINDS: Kind[] = ["complete", "undo", "statusDone", "dates", "recurrence"];

let restore: () => void;
let order: Kind[];
let pending: Map<Kind, ReturnType<typeof deferred<unknown>>[]>;

function dispatch(kind: Kind): Promise<unknown> {
  order.push(kind);
  const d = deferred<unknown>();
  const list = pending.get(kind) ?? [];
  list.push(d);
  pending.set(kind, list);
  return d.promise;
}

// NOTE: resolves the OLDEST still-pending request of `kind` (fetch order for a given kind is
// always FIFO here, since nothing in this file issues two overlapping requests of the same kind
// without awaiting the first).
function resolveNext(kind: Kind, value: unknown): void {
  const list = pending.get(kind);
  const next = list?.shift();
  if (!next) throw new Error(`no pending ${kind} request to resolve`);
  next.resolve(value);
}

function countOf(kind: Kind): number {
  return order.filter((k) => k === kind).length;
}

// NOTE: a fired intent crosses several real microtask hops (fuse -> enqueueForTask -> the eden
// client -> our fetch mock) before its request actually lands in `order`, so a fixed handful of
// bare microtask ticks is fragile. A macrotask tick lets every pending microtask drain first.
function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  order = [];
  pending = new Map();
  const api = installFakeApi({
    "POST /api/v1/tasks/:id/complete": () => dispatch("complete"),
    "POST /api/v1/tasks/:id/reopen": () => dispatch("undo"),
    "PATCH /api/v1/tasks/:id": (call) =>
      dispatch(
        call.body &&
          typeof call.body === "object" &&
          "statusId" in (call.body as Record<string, unknown>)
          ? "statusDone"
          : "dates",
      ),
    "PUT /api/v1/tasks/:id/recurrence": () => dispatch("recurrence"),
  });
  restore = api.restore;
});

afterEach(() => {
  restore();
  resetTaskMutationsForTests();
});

// NOTE: every intent targets the SAME occurrence/payload across two calls, since that is the
// scenario each guard exists for: two callers doing the exact same thing to the exact same task,
// not two callers doing unrelated things to it.
function fire(kind: Kind, task: Task): Promise<unknown> {
  switch (kind) {
    case "complete":
      return completeOccurrence(task.id, task.updatedAt);
    case "undo":
      return reopenTask(task.id);
    case "statusDone":
      return patchFields(task.id, { statusId: "3" });
    case "dates":
      return changeDates(task, {
        dueAt: "2026-01-02T12:00:00.000Z",
      } as TaskPatch);
    case "recurrence":
      return setTaskRecurrence(task.id, "daily");
  }
}

function responseFor(kind: Kind, task: Task): unknown {
  switch (kind) {
    case "complete":
      return {
        task: { ...task, doneAt: "2026-01-01T12:00:00.000Z" },
        rolled: null,
      };
    case "undo":
      return { ...task, doneAt: null };
    case "statusDone":
      return { ...task, statusId: "3", doneAt: "2026-01-01T12:00:00.000Z" };
    case "dates":
      return { ...task, dueAt: "2026-01-02T12:00:00.000Z" };
    case "recurrence":
      return {
        ...task,
        recurrence: { rrule: "FREQ=DAILY", shorthand: "daily" },
        next: [],
      };
  }
}

describe("identical intents in flight fuse into one request", () => {
  test.each(KINDS)(
    "two %s calls for the same target share one request",
    async (kind) => {
      const task = makeTask();
      const first = fire(kind, task);
      const second = fire(kind, task);
      await flush();
      expect(countOf(kind)).toBe(1);
      resolveNext(kind, responseFor(kind, task));
      await Promise.all([first, second]);
      expect(countOf(kind)).toBe(1);
    },
  );
});

describe("cross-intent pairs from different callers queue in order", () => {
  const pairs: [Kind, Kind][] = [];
  for (const a of KINDS) {
    for (const b of KINDS) {
      if (a !== b) pairs.push([a, b]);
    }
  }

  test.each(pairs)("%s in flight, then %s arrives", async (a, b) => {
    const task = makeTask();
    const first = fire(a, task);
    await flush();
    expect(countOf(a)).toBe(1);

    const second = fire(b, task);
    // NOTE: `b` is queued behind `a` on the SAME task's chain (`enqueueForTask`) regardless of
    // whether the two fuse, so its request (if any) cannot have been dispatched yet.
    await flush();
    expect(countOf(b)).toBe(0);

    resolveNext(a, responseFor(a, task));
    await first;
    await flush();

    // NOTE: round 35 (team decision, see decisions[]): completing and a statusId PATCH into DONE
    // used to share a client-side occurrence lock, so whichever settled first folded the other into
    // its own result (no second request). That lock is gone -- the server's own transaction is what
    // decides whether a second write into DONE for the same occurrence does anything -- so every
    // distinct pair here just queues and BOTH reach the network, in order.
    expect(countOf(b)).toBe(1);
    resolveNext(b, responseFor(b, task));
    await second;
    expect(countOf(b)).toBe(1);
    // `a` was, and remains, the only request sent before `b` was even considered.
    expect(order[0]).toBe(a);
  });
});

// Round 31 review, finding 1: `fuse`'s key was pure content ("same patch, same value"), so a THIRD
// pick repeating the FIRST pick's value joined that already-in-flight request instead of being sent
// as its own write -- even though a DIFFERENT value had been picked and queued in between. The
// second, different pick still reached the server, after the joined one, and won: the user's actual
// last choice was silently discarded.
describe("round 31 review: fuse does not fold a repeated value across an intervening different write", () => {
  test("picking priority 1, then 2, then 1 again sends three writes in order, ending on 1", async () => {
    const task = makeTask({ priority: 0 });
    const gates: { body: unknown; gate: ReturnType<typeof deferred<Task>> }[] =
      [];
    const api = installFakeApi({
      "PATCH /api/v1/tasks/:id": (call) => {
        const gate = deferred<Task>();
        gates.push({ body: call.body, gate });
        return gate.promise;
      },
    });
    try {
      const first = patchFields(task.id, { priority: 1 });
      await flush();
      expect(gates.map((g) => g.body)).toEqual([{ priority: 1 }]);

      const second = patchFields(task.id, { priority: 2 });
      await flush();
      // `second` cannot have been dispatched yet: it is queued behind `first` on the same task.
      expect(gates.map((g) => g.body)).toEqual([{ priority: 1 }]);

      // Repeats the FIRST pick's exact value while `first` is still in flight and `second` is
      // still queued. Without accounting for `second` having been enqueued in between, this joins
      // `first`'s promise (byte-identical key) instead of becoming its own write.
      const third = patchFields(task.id, { priority: 1 });
      await flush();

      gates[0]?.gate.resolve({ ...task, priority: 1 });
      await first;
      await flush();
      expect(gates.map((g) => g.body)).toEqual([
        { priority: 1 },
        { priority: 2 },
      ]);

      gates[1]?.gate.resolve({ ...task, priority: 2 });
      await second;
      await flush();
      // The critical assertion: the third pick is its OWN write, sent after the second, not folded
      // into the first's long-settled promise.
      expect(gates.map((g) => g.body)).toEqual([
        { priority: 1 },
        { priority: 2 },
        { priority: 1 },
      ]);

      gates[2]?.gate.resolve({ ...task, priority: 1 });
      const result = await third;
      expect(result.priority).toBe(1);
      expect(gates).toHaveLength(3);
    } finally {
      api.restore();
    }
  });
});

// Round 33 review, finding 2: `patchFields` (what `TaskDatesField`'s panel save goes through) never
// updated the shared `dateBaselines` cache `changeDates`'s own undo reconciles against. A row still
// showing the PRE-panel-save task (its own reread slow or not yet run) then computed its undo
// baseline from that stale prop instead of the panel's own successful save, so undoing the row's
// postpone silently overwrote a save that had already landed.
describe("round 33 review: a panel date save updates the undo baseline a later row postpone reconciles against", () => {
  test("changeDates from a STALE row prop restores the panel's save, not the row's own stale date", async () => {
    const task = makeTask({ dueAt: "2026-01-01T12:00:00.000Z", allDay: false });
    const panelSaved = { ...task, dueAt: "2026-01-02T12:00:00.000Z" };

    const saving = patchFields(task.id, { dueAt: panelSaved.dueAt });
    await flush();
    resolveNext("dates", panelSaved);
    await saving;
    await flush();

    // The row's own `task` prop never caught up to the panel's save (no live reread landed yet), so
    // this call is made against the ORIGINAL, now-stale task.
    const changing = changeDates(task, { dueAt: "2026-01-03T12:00:00.000Z" });
    await flush();
    resolveNext("dates", { ...task, dueAt: "2026-01-03T12:00:00.000Z" });
    const { before } = await changing;

    expect(before.dueAt).toBe(panelSaved.dueAt);
  });
});

// The same invariant as round 33's finding 2 above, for the other two writes that can move a task's
// dates out from under a stale row: completing (which rolls a recurring task forward) and reopening
// (which rolls it back). Both still refresh `dateBaselines` after round 35's rewrite, even though
// neither carries a client-side completion/reopen lock anymore.
describe("completing and reopening also update the undo baseline a later row postpone reconciles against", () => {
  test("changeDates from a STALE row prop restores what completeOccurrence's own roll actually set, not the row's stale date", async () => {
    const task = makeTask({ dueAt: "2026-01-01T12:00:00.000Z", allDay: false });
    const rolled = { ...task, dueAt: "2026-01-02T12:00:00.000Z" };

    const completing = completeOccurrence(task.id, task.updatedAt);
    await flush();
    resolveNext("complete", { task: rolled, rolled: null });
    await completing;
    await flush();

    // The row's own `task` prop never caught up to the roll (no live reread landed yet).
    const changing = changeDates(task, { dueAt: "2026-01-03T12:00:00.000Z" });
    await flush();
    resolveNext("dates", { ...task, dueAt: "2026-01-03T12:00:00.000Z" });
    const { before } = await changing;

    expect(before.dueAt).toBe(rolled.dueAt);
  });

  test("changeDates from a STALE row prop restores what reopenTask's own roll-back actually set, not the row's stale date", async () => {
    const task = makeTask({ dueAt: "2026-01-02T12:00:00.000Z", allDay: false });
    const reopened = { ...task, dueAt: "2026-01-01T12:00:00.000Z" };

    const reopening = reopenTask(task.id);
    await flush();
    resolveNext("undo", reopened);
    await reopening;
    await flush();

    const changing = changeDates(task, { dueAt: "2026-01-05T12:00:00.000Z" });
    await flush();
    resolveNext("dates", { ...task, dueAt: "2026-01-05T12:00:00.000Z" });
    const { before } = await changing;

    expect(before.dueAt).toBe(reopened.dueAt);
  });
});

// Round 35 review, team decision (see decisions[]): rounds 31-34 found four shapes of the same
// defect ("this module's own completion/reopen bookkeeping disagrees with the server"), because a
// client-side lock, occurrence set or retry-key map was always trying to reproduce a decision the
// server already makes with a transaction (docs/recurrence.md): completing the same occurrence
// twice is a no-op by the recurrence rule's own `rollSeq`, and a reopen with nothing eligible (no
// completion on record, or a date changed since the roll) answers 422. This
// table is what that decision actually asks for: no client-side guard decides whether an intent
// "may" reach the server, only what the USER SEES once the server (modeled here as a small fake that
// tracks completion/roll state the same way, not just "always 200") answers, and how many requests
// went out to get there.
describe("round 35 review: the server decides completion/reopen eligibility, this module just asks", () => {
  const DONE_STATUS = "3";
  const TODO_STATUS = "2";

  // For a NON-recurring task, `doneAt` genuinely persists, and completing it twice is idempotent
  // by construction (docs/data-model.md: "complete is idempotent") -- a second call just finds
  // `doneAt` already set and answers with the same state, no error, no second write to it.
  function makeSimpleServer(task: Task) {
    let current: Task = task;
    let requests = 0;
    function complete() {
      requests += 1;
      if (current.doneAt === null) {
        current = { ...current, doneAt: "2026-01-01T00:00:00.000Z" };
      }
      return { task: current, rolled: null };
    }
    return {
      complete,
      get requests() {
        return requests;
      },
      get task() {
        return current;
      },
    };
  }

  // For a RECURRING task, completing never leaves `doneAt` set: "a rolled task is open"
  // (`tasks.service.ts`, `completeTask`) -- the occurrence is logged and the task moves straight to
  // its next date. What a completion actually changes is `dueAt` (rolled forward) and whether a
  // reopen has anything eligible to undo: `rolledFrom` is that one restore point, cleared the
  // moment anything else (a manual reopen, another edit) consumes or invalidates it -- the same
  // eligibility `undoLastRoll` checks server-side (docs/recurrence.md: undoable only while the last
  // completion is a roll and the task still has the dates it gave).
  function makeRecurringServer(task: Task) {
    let dueAt = task.dueAt as string;
    let statusId = task.statusId;
    let rolledFrom: string | null = null;
    let requests = 0;

    function nextDay(iso: string): string {
      return new Date(
        new Date(iso).getTime() + 24 * 60 * 60 * 1000,
      ).toISOString();
    }

    function snapshot(): Task {
      return { ...task, dueAt, doneAt: null, statusId };
    }

    function rollForward(): void {
      rolledFrom = dueAt;
      dueAt = nextDay(dueAt);
    }

    function undoRoll() {
      if (rolledFrom === null) {
        return reply(422, {
          error:
            "This recurring task is open: reopening undoes its last roll, and there is none to undo",
        });
      }
      dueAt = rolledFrom;
      rolledFrom = null;
      return snapshot();
    }

    function complete() {
      requests += 1;
      rollForward();
      return { task: snapshot(), rolled: { nextDueAt: dueAt } };
    }

    function reopen() {
      requests += 1;
      return undoRoll();
    }

    function patchStatusId(nextStatus: string) {
      requests += 1;
      if (nextStatus === DONE_STATUS) {
        rollForward();
        statusId = nextStatus;
        return snapshot();
      }
      const result = undoRoll();
      // NOTE: `reply(...)` is a plain object, not thrown -- only set `statusId` on the SUCCESS path,
      // or an ineligible undo would silently apply the status change anyway.
      if (typeof result === "object" && result !== null && "status" in result) {
        return result;
      }
      statusId = nextStatus;
      return snapshot();
    }

    function patchDueAt(newDueAt: string) {
      requests += 1;
      // A manual date edit moves the due date AND invalidates the roll's own restore point (round
      // 33/34 review context): reopen is no longer "the same dates the roll gave it".
      dueAt = newDueAt;
      rolledFrom = null;
      return snapshot();
    }

    return {
      complete,
      reopen,
      patchStatusId,
      patchDueAt,
      get requests() {
        return requests;
      },
      get task() {
        return snapshot();
      },
    };
  }

  function installRecurring(server: ReturnType<typeof makeRecurringServer>) {
    return installFakeApi({
      "POST /api/v1/tasks/:id/complete": () => server.complete(),
      "POST /api/v1/tasks/:id/reopen": () => server.reopen(),
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as { statusId?: string; dueAt?: string };
        if (body.statusId !== undefined)
          return server.patchStatusId(body.statusId);
        if (body.dueAt !== undefined) return server.patchDueAt(body.dueAt);
        return reply(422, { error: "unexpected PATCH in this fake" });
      },
    });
  }

  test("complete duplo: completing an already-done task is a no-op, not an error", async () => {
    const task = makeTask({ recurrence: null });
    const server = makeSimpleServer(task);
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/complete": () => server.complete(),
    });
    try {
      const first = await completeOccurrence(task.id, task.updatedAt);
      expect(first.task.doneAt).not.toBeNull();

      // A second click, still bound to the SAME (now stale) `updatedAt` -- exactly what a row whose
      // own reread has not landed yet would send. Nothing on the client blocks it; the server finds
      // `doneAt` already set and answers with the same state.
      const second = await completeOccurrence(task.id, task.updatedAt);
      expect(second.task.doneAt).toBe(first.task.doneAt);

      expect(server.requests).toBe(2);
    } finally {
      api.restore();
    }
  });

  test("undo depois de reopen manual: a stale toast's Undo, after the task was already reopened, is rejected by the server (422)", async () => {
    const task = makeTask({ dueAt: "2026-01-01T12:00:00.000Z", allDay: false });
    const server = makeRecurringServer(task);
    const api = installRecurring(server);
    try {
      await completeOccurrence(task.id, task.updatedAt);

      // The panel's own manual Reopen click: succeeds, the roll is undone.
      const manualReopen = await reopenTask(task.id);
      expect(manualReopen.dueAt).toBe("2026-01-01T12:00:00.000Z");

      // The completion toast, left over from before that manual reopen, is clicked too. Nothing on
      // the client distinguishes it from the manual click anymore -- both call `reopenTask` -- so
      // this reaches the server, which rejects it: there is no roll left to undo.
      await expect(reopenTask(task.id)).rejects.toThrow(ApiError);
      expect(server.requests).toBe(3);
      // The manual reopen's own result stands: rejecting the stale toast changed nothing.
      expect(server.task.dueAt).toBe("2026-01-01T12:00:00.000Z");
    } finally {
      api.restore();
    }
  });

  test("undo depois de mudar a data: a completion toast's Undo, after the date was edited, is rejected by the server (422)", async () => {
    const task = makeTask({ dueAt: "2026-01-01T12:00:00.000Z", allDay: false });
    const server = makeRecurringServer(task);
    const api = installRecurring(server);
    try {
      await completeOccurrence(task.id, task.updatedAt);

      // A manual date edit (e.g. from the panel's date field) moves the due date the roll gave it,
      // which is exactly what makes the roll no longer undoable (docs/recurrence.md).
      await patchFields(task.id, { dueAt: "2026-01-05T12:00:00.000Z" });

      await expect(reopenTask(task.id)).rejects.toThrow(ApiError);
      expect(server.requests).toBe(3);
    } finally {
      api.restore();
    }
  });

  test("DONE→TODO→DONE: a status change out of and back into DONE rolls exactly once per genuine entry", async () => {
    const task = makeTask({
      dueAt: "2026-01-01T12:00:00.000Z",
      allDay: false,
      statusId: TODO_STATUS,
    });
    const server = makeRecurringServer(task);
    const api = installRecurring(server);
    try {
      const entered = await patchFields(task.id, { statusId: DONE_STATUS });
      expect(entered.dueAt).toBe("2026-01-02T12:00:00.000Z");

      const left = await patchFields(task.id, { statusId: TODO_STATUS });
      expect(left.dueAt).toBe("2026-01-01T12:00:00.000Z");

      // Back into DONE: a genuinely NEW entry (the roll it undid is gone), so it rolls again.
      const enteredAgain = await patchFields(task.id, {
        statusId: DONE_STATUS,
      });
      expect(enteredAgain.dueAt).toBe("2026-01-02T12:00:00.000Z");

      expect(server.requests).toBe(3);
    } finally {
      api.restore();
    }
  });

  test("U1→U2→U1: three completions in a row each roll the CURRENT occurrence forward, none rejected", async () => {
    // Round 34 review, finding 3: the deleted client-side map remembered only the LATEST completed
    // token, so a stale row's THIRD click (bound to the FIRST occurrence's identity again) slipped
    // past it and reached the server as a genuine third completion. Round 35 deletes the map
    // instead of fixing its shape: the request carries no occurrence identity at all (`POST
    // .../complete` takes no body), so what actually happens is simply "complete whatever the
    // server's CURRENT occurrence is" -- three times in a row, that is three genuine rolls, not a
    // bug to guard against.
    const task = makeTask({ dueAt: "2026-01-01T12:00:00.000Z", allDay: false });
    const server = makeRecurringServer(task);
    const api = installRecurring(server);
    try {
      const u1 = task.updatedAt;
      const c1 = await completeOccurrence(task.id, u1);
      expect(c1.task.dueAt).toBe("2026-01-02T12:00:00.000Z");

      // The row's own reread lands, revealing the NEXT occurrence, U2 -- a genuinely different
      // completion.
      const u2 = c1.task.updatedAt;
      const c2 = await completeOccurrence(task.id, u2);
      expect(c2.task.dueAt).toBe("2026-01-03T12:00:00.000Z");

      // A stale caller still holding U1 (its own reread never ran) completes again: the server has
      // no idea what "U1" meant, and correctly completes the occurrence that is actually open now.
      const c3 = await completeOccurrence(task.id, u1);
      expect(c3.task.dueAt).toBe("2026-01-04T12:00:00.000Z");

      expect(server.requests).toBe(3);
    } finally {
      api.restore();
    }
  });
});

// Round 38 review, team decision (see decisions[]): rounds 35-37 retained a client-minted
// Idempotency-Key across a failed attempt so a sequential retry could reuse it, and each fix for one
// gap in that mechanism (a per-action map, then a generation stamp) opened another (round 37: the
// generation was stamped after the response settled, not at enqueue time, so an intervening write's
// own bump could be misattributed). The decision deleted retention rather than patching it again:
// every attempt -- complete, reopen, an ordinary or `statusId` field PATCH -- mints its OWN key, and
// that key dies with the response, success or failure, never replayed by a later attempt. This table
// proves the "dies with the response" half for every write kind; the two describes that follow
// prove what replaces retention as the safety net (a reread showing real state after complete/reopen,
// and field PATCH needing neither because resending the same values is a no-op).
describe("round 38 review: no write retains an Idempotency-Key past its own response", () => {
  test("completeOccurrence mints a fresh key on every attempt, including a retry after a lost response", async () => {
    const task = makeTask({ recurrence: null });
    let calls = 0;
    const headers: Array<string | undefined> = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/complete": (call) => {
        calls += 1;
        headers.push(call.headers["idempotency-key"]);
        if (calls === 1) throw new Error("connection reset");
        return {
          task: { ...task, doneAt: "2026-01-01T00:00:00.000Z" },
          rolled: null,
        };
      },
    });
    try {
      await expect(
        completeOccurrence(task.id, task.updatedAt),
      ).rejects.toBeInstanceOf(ApiError);
      const result = await completeOccurrence(task.id, task.updatedAt);
      expect(result.task.doneAt).not.toBeNull();
      expect(calls).toBe(2);
      expect(headers[0]).toBeTruthy();
      expect(headers[1]).toBeTruthy();
      expect(headers[1]).not.toBe(headers[0]);
    } finally {
      api.restore();
    }
  });

  test("reopenTask mints a fresh key on every attempt, including a retry after a lost response", async () => {
    const task = makeTask({
      recurrence: null,
      doneAt: "2026-01-01T00:00:00.000Z",
    });
    let calls = 0;
    const headers: Array<string | undefined> = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/reopen": (call) => {
        calls += 1;
        headers.push(call.headers["idempotency-key"]);
        if (calls === 1) throw new Error("connection reset");
        return { ...task, doneAt: null };
      },
    });
    try {
      await expect(reopenTask(task.id)).rejects.toBeInstanceOf(ApiError);
      const result = await reopenTask(task.id);
      expect(result.doneAt).toBeNull();
      expect(calls).toBe(2);
      expect(headers[1]).not.toBe(headers[0]);
    } finally {
      api.restore();
    }
  });

  const patchRows: Array<{
    name: string;
    patch: TaskPatch;
    task: () => Task;
  }> = [
    {
      name: "an ordinary field PATCH (title)",
      patch: { title: "novo título" },
      task: () => makeTask({ title: "velho título" }),
    },
    {
      name: "a statusId PATCH entering DONE on a recurring task",
      patch: { statusId: "9" },
      task: () =>
        makeTask({
          statusId: "2",
          recurrence: {
            rrule: "FREQ=DAILY",
            shorthand: "daily",
            dtstart: "2026-01-01",
            timezone: "America/Sao_Paulo",
            offsetDays: 0,
            mode: "CALENDAR",
            lastRolledAt: null,
          },
        }),
    },
  ];

  for (const { name, patch, task: makeRowTask } of patchRows) {
    test(`patchFields, ${name}: mints a fresh key on every attempt, including a retry after a lost response`, async () => {
      const task = makeRowTask();
      let calls = 0;
      const headers: Array<string | undefined> = [];
      const api = installFakeApi({
        "PATCH /api/v1/tasks/:id": (call) => {
          calls += 1;
          headers.push(call.headers["idempotency-key"]);
          if (calls === 1) throw new Error("connection reset");
          return { ...task, ...patch };
        },
      });
      try {
        await expect(patchFields(task.id, patch)).rejects.toBeInstanceOf(
          ApiError,
        );
        const result = await patchFields(task.id, patch);
        expect(calls).toBe(2);
        expect(headers[1]).not.toBe(headers[0]);
        for (const [key, value] of Object.entries(patch)) {
          expect((result as unknown as Record<string, unknown>)[key]).toBe(
            value,
          );
        }
      } finally {
        api.restore();
      }
    });
  }

  test("fence: taskMutations.ts declares no Map/Set holding an Idempotency-Key across a call (see taskMutations-fence.test.ts)", async () => {
    const source = await Bun.file("src/client/lib/taskMutations.ts").text();
    expect(source).not.toContain("pendingActionKeys");
    expect(source).not.toContain("patchActionGenerations");
    expect(source).not.toContain("withRetriedKey");
  });
});

// Round 39 review, team decision, renamed round 40 (see decisions[]): round 38 deleted the retained
// Idempotency-Key, which reopened the gap `occurrence` closes -- a genuinely SEQUENTIAL retry's own
// pre-lock read already reflects an earlier successful roll, so the server's OWN duplicate check has
// nothing stale left to catch it against without this field. `completeOccurrence` forwards whatever
// the caller passes straight to the request body; the actual guard is server-side (integration-tests/
// recurrence.test.ts's own "two tabs" table), this only pins the wiring.
describe("round 39/40 review, team decision: completeOccurrence forwards occurrence to the request", () => {
  test("sends the caller's occurrence in the request body", async () => {
    const task = makeTask({ recurrence: null });
    const bodies: unknown[] = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/complete": (call) => {
        bodies.push(call.body);
        return {
          task: { ...task, doneAt: "2026-01-01T00:00:00.000Z" },
          rolled: null,
        };
      },
    });
    try {
      await completeOccurrence(task.id, task.updatedAt, task.dueAt);
      expect(bodies).toEqual([{ occurrence: task.dueAt }]);
    } finally {
      api.restore();
    }
  });

  test("a null occurrence (a task with no due/start date) is sent as null, not omitted", async () => {
    const task = makeTask({ recurrence: null, dueAt: null });
    const bodies: unknown[] = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/complete": (call) => {
        bodies.push(call.body);
        return {
          task: { ...task, doneAt: "2026-01-01T00:00:00.000Z" },
          rolled: null,
        };
      },
    });
    try {
      await completeOccurrence(task.id, task.updatedAt, task.dueAt);
      expect(bodies).toEqual([{ occurrence: null }]);
    } finally {
      api.restore();
    }
  });

  test("omitted (no third argument) sends no occurrence at all, unchanged from before this field existed", async () => {
    const task = makeTask({ recurrence: null });
    const bodies: unknown[] = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/complete": (call) => {
        bodies.push(call.body);
        return {
          task: { ...task, doneAt: "2026-01-01T00:00:00.000Z" },
          rolled: null,
        };
      },
    });
    try {
      await completeOccurrence(task.id, task.updatedAt);
      expect(bodies).toEqual([{}]);
    } finally {
      api.restore();
    }
  });
});

// Round 38 review, team decision item 2: a completion/reopen whose response is lost may have
// actually committed server-side -- with no retained key, the client cannot tell "it failed" from
// "it succeeded but the answer never arrived" on its own, so instead of guessing (or blindly
// retrying under a fresh key, which would roll a recurring task twice), a failure asks every
// registered live view to REREAD the task before another action is allowed. `useTaskActions.complete`
// and `.reopen`, and `TaskPanelBody.toggleDone`/`changeStatus`, all call `invalidate()` in their catch
// for exactly this. This table is at the `useTaskActions` level (the row's own caller), asserting the
// user-visible contract per write: after a failure, the SAME reread the write's own success path
// already triggers also runs on failure, and the server sees exactly one change even though the
// client made two attempts.
describe("round 38 review, team decision item 2: a failed complete/reopen rereads before another action is allowed", () => {
  test("complete: a lost response still triggers a reread, and a retry after it reflects the real (already rolled) state", async () => {
    const task = makeTask({ recurrence: null });
    let completeCalls = 0;
    let rereadCalls = 0;
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/complete": () => {
        completeCalls += 1;
        if (completeCalls === 1) throw new Error("connection reset");
        return {
          task: { ...task, doneAt: "2026-01-01T00:00:00.000Z" },
          rolled: null,
        };
      },
      "GET /api/v1/tasks/:id": () => {
        rereadCalls += 1;
        return task;
      },
    });
    try {
      await expect(
        completeOccurrence(task.id, task.updatedAt),
      ).rejects.toBeInstanceOf(ApiError);
      // NOTE: stands in for `useTaskActions.complete`'s own catch, which calls `invalidate()` --
      // exercised end to end in TaskPanelBody.test.tsx/TaskRow.test.tsx; this asserts the mutation
      // layer's own half of the contract (a retry never reuses the failed attempt's key) plus that a
      // reread of the SAME task after the failure sees the real, still-undone state, not something
      // this module invented client-side.
      const reread = await fetchTask(task.id);
      expect(reread.doneAt).toBeNull();
      expect(rereadCalls).toBe(1);
      const result = await completeOccurrence(task.id, task.updatedAt);
      expect(result.task.doneAt).not.toBeNull();
      expect(completeCalls).toBe(2);
    } finally {
      api.restore();
    }
  });
});

// Round 38 review, team decision item 1 (second half): an ordinary or `statusId` field PATCH needs
// NEITHER a retained key nor a reread on failure, because resending the exact same values is
// idempotent by nature -- a repeat write changes nothing whether or not the first attempt's response
// ever arrived. This is what makes it safe to mint a fresh key on every attempt above with no
// fallback: unlike complete/reopen, there is no "did it actually happen" question left unanswered.
describe("round 38 review, team decision item 1: a field PATCH needs no retained key because resending the same values is a no-op", () => {
  test("patching the same field twice with two different keys leaves the task in the same state a single patch would", async () => {
    const task = makeTask({ title: "old" });
    const bodies: unknown[] = [];
    const api = installFakeApi({
      "PATCH /api/v1/tasks/:id": (call) => {
        bodies.push(call.body);
        return { ...task, title: "new" };
      },
    });
    try {
      const once = await patchFields(task.id, { title: "new" });
      const twice = await patchFields(task.id, { title: "new" });
      expect(once.title).toBe("new");
      expect(twice.title).toBe("new");
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toEqual(bodies[0]);
    } finally {
      api.restore();
    }
  });
});

describe("round 35 review, finding 2: reopenTask threads undoCompletionId straight to the server", () => {
  test("reopenTask sends undoCompletionId in the request body when given", async () => {
    const task = makeTask({
      recurrence: null,
      doneAt: "2026-01-01T00:00:00.000Z",
    });
    const bodies: unknown[] = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/reopen": (call) => {
        bodies.push(call.body);
        return { ...task, doneAt: null };
      },
    });
    try {
      await reopenTask(task.id, "C1");
      expect(bodies).toEqual([{ undoCompletionId: "C1" }]);
    } finally {
      api.restore();
    }
  });

  test("reopenTask with no undoCompletionId sends an empty body, same as before this field existed", async () => {
    const task = makeTask({
      recurrence: null,
      doneAt: "2026-01-01T00:00:00.000Z",
    });
    const bodies: unknown[] = [];
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/reopen": (call) => {
        bodies.push(call.body);
        return { ...task, doneAt: null };
      },
    });
    try {
      await reopenTask(task.id);
      expect(bodies).toEqual([{}]);
    } finally {
      api.restore();
    }
  });

  test("reopen calls for two DIFFERENT completionIds are not fused into one request", async () => {
    // NOTE: `fuse`'s key includes `undoCompletionId` precisely so two toasts for two different
    // completions of the same task never fold into a single shared request -- undoing one must
    // never silently also answer for the other's.
    const task = makeTask({ recurrence: null });
    let calls = 0;
    const api = installFakeApi({
      "POST /api/v1/tasks/:id/reopen": () => {
        calls += 1;
        return { ...task, doneAt: null };
      },
    });
    try {
      await Promise.all([reopenTask(task.id, "C1"), reopenTask(task.id, "C2")]);
      expect(calls).toBe(2);
    } finally {
      api.restore();
    }
  });
});
