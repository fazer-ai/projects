import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as realtimeService from "@/api/features/realtime/realtime.service";
import { taskWrite } from "@/api/features/tasks/tasks/tasks.http";
import {
  TaskNotFoundError,
  TaskRuleError,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import * as idempotencyLib from "@/api/lib/idempotency";

// NOTE: `taskWrite` is tested against fakes for the idempotency ledger and the realtime
// publisher, not the real database: the one behavior under test (publish happens even when
// `reauthorize` throws) is a call-ORDER invariant, and spying on the two collaborators is what makes that order observable and deterministic, with no need for a
// real race between requests, and with no risk to `idempotency.test.ts` or
// `realtime.service.test.ts`'s own tests of the real implementations.
let publishSpy: ReturnType<typeof spyOn>;
let idempotencySpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  publishSpy = spyOn(realtimeService, "publishTaskChange").mockImplementation(
    () => {},
  );
  idempotencySpy = spyOn(
    idempotencyLib,
    "withRequestIdempotency",
  ).mockImplementation(async (params) => {
    const { status, body } = await params.run({} as never);
    return { status, body, replayed: false };
  });
});

afterEach(() => {
  publishSpy.mockRestore();
  idempotencySpy.mockRestore();
});

function fakeCtx() {
  return {
    principal: {
      user: { id: 1n },
      orgId: 1n,
      scopes: ["read", "write"],
    } as unknown as Principal,
    request: new Request("http://localhost/api/v1/tasks/1"),
    headers: {},
    body: null,
    set: { status: 0, headers: {} as Record<string, string> },
  };
}

describe("taskWrite", () => {
  // NOTE: pins the ordering fixed in review round 8: `reauthorize` runs on the SAME committed
  // result the ledger already recorded, and it can throw (the task it re-fetches may no longer
  // be visible). Before this fix that throw was reached before `publishTaskChange` ran, so a
  // mutation that genuinely committed silently lost the notification every OTHER subscriber
  // should have gotten, with no way to retry it (a replay of the same key answers from the
  // ledger and never re-enters this function at all).
  test("publishes committed changes even when reauthorize throws afterward", async () => {
    const ctx = fakeCtx();
    const changes = [
      {
        taskId: 1n,
        projectId: 2n,
        action: "updated" as const,
        audience: { orgId: 1n, everyone: true as const },
      },
    ];

    const result = await taskWrite(
      ctx,
      200,
      () => ({}),
      async (_tx, _prepared, collected) => {
        collected.push(...changes);
        return { id: "1" };
      },
      async () => {
        throw new TaskNotFoundError("task");
      },
    );

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledWith(changes[0]);
    // NOTE: the client still gets refused (the reauthorized viewer cannot see the task), but
    // that refusal must never come at the cost of the notification above.
    expect(ctx.set.status).toBe(404);
    expect(result).toEqual({ error: "Task not found" });
  });

  test("a successful reauthorize replaces the body and keeps the publish", async () => {
    const ctx = fakeCtx();
    const changes = [
      {
        taskId: 1n,
        projectId: 2n,
        action: "created" as const,
        audience: { orgId: 1n, everyone: true as const },
      },
    ];

    const result = await taskWrite(
      ctx,
      201,
      () => ({}),
      async (_tx, _prepared, collected) => {
        collected.push(...changes);
        return { id: "1", title: "stale" };
      },
      async (_prepared, body) => ({ ...body, title: "fresh" }),
    );

    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ id: "1", title: "fresh" });
    expect(ctx.set.status).toBe(201);
  });

  // NOTE: fazer-ai/projects#1366. The queue makes a refused create anew only on this mark, so it must
  // never go out on a refusal that leaves an earlier attempt, or this one, possibly saved.
  describe("Idempotency-Key-Unused", () => {
    const refuse = () => {
      throw new TaskRuleError("unknown_status");
    };
    const marked = async (
      at: "prepare" | "run" | "reread",
      headers: Record<string, string> = { "idempotency-key": "k" },
      error: () => never = refuse,
    ) => {
      const ctx = { ...fakeCtx(), headers };
      await taskWrite(
        ctx,
        201,
        () => (at === "prepare" ? error() : {}),
        async () => (at === "run" ? error() : { id: "1" }),
        async (_prepared, body) => (at === "reread" ? error() : body),
      );
      return [ctx.set.status, ctx.set.headers["idempotency-key-unused"]];
    };

    test("marks a 422 of the work itself", async () => {
      expect(await marked("run")).toEqual([422, "true"]);
    });

    test("does not mark one from before the key is looked up", async () => {
      expect(await marked("prepare")).toEqual([422, undefined]);
    });

    test("does not mark one from after the write is saved", async () => {
      expect(await marked("reread")).toEqual([422, undefined]);
    });

    test("does not mark a call with no key, nor a refusal that is not a 422", async () => {
      expect(await marked("run", {})).toEqual([422, undefined]);
      expect(
        await marked("run", undefined, () => {
          throw new TaskNotFoundError("task");
        }),
      ).toEqual([404, undefined]);
    });
  });
});
