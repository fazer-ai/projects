import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import app from "@/api/lib/prisma";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: fazer-ai/projects#770. A write commits in the ledger's transaction and then rereads what it
// wrote for the credential asking (`reauthorize` on REST, `present` on MCP). With the pool busy, that
// reread could fail to start (P2028) and answer 503, or `unavailable`, for a task that was already
// committed, and a client retrying without an Idempotency-Key created it twice. The reread is the
// last interactive transaction of the write, so it is made to fail, more times than a replay would
// try (`REPLAY_REREAD_ATTEMPTS`), by counting the transactions an identical write opens first.
type Entry = (...args: unknown[]) => Promise<unknown>;
const client = app as unknown as { $transaction: Entry };

function startTimeout() {
  return Object.assign(
    new Error(
      "Transaction API error: Unable to start a transaction in the given time.",
    ),
    { name: "PrismaClientKnownRequestError", code: "P2028" },
  );
}

function counting() {
  const original = client.$transaction;
  let calls = 0;
  client.$transaction = (...args) => {
    calls += 1;
    return original(...args);
  };
  return {
    calls: () => calls,
    restore: () => {
      client.$transaction = original;
    },
  };
}

// NOTE: from the `nth` transaction (1-based) on, the next `times` transactions fail to start before
// they run anything, and the ones after go through: the reread after the commit and its retries.
const REREAD_FAILURES = 5;

function failingFromThe(nth: number, times = REREAD_FAILURES) {
  const original = client.$transaction;
  let calls = 0;
  let failures = 0;
  client.$transaction = (...args) => {
    calls += 1;
    if (calls >= nth && failures < times) {
      failures += 1;
      return Promise.reject(startTimeout());
    }
    return original(...args);
  };
  return {
    failed: () => failures,
    restore: () => {
      client.$transaction = original;
    },
  };
}

async function token() {
  const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
  const cookie = await sessionCookieFor(ana);
  return (
    await createKeyByCookie(cookie, {
      name: "agente",
      scopes: ["read", "write"],
    })
  ).token;
}

const rowsTitled = (title: string) => prisma.task.count({ where: { title } });

describeIntegration(
  "a write whose reread after the commit cannot start",
  () => {
    let restore: (() => void) | null = null;
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterEach(() => {
      restore?.();
      restore = null;
    });
    afterAll(() => restore?.());

    test("a REST create answers 201 with the task it committed, not 503", async () => {
      const key = await token();
      const create = (title: string) =>
        api("/api/v1/tasks", {
          method: "POST",
          headers: { ...withBearer(key), "content-type": "application/json" },
          body: JSON.stringify({ title }),
        });
      expect((await create("aquece")).status).toBe(201);
      const probe = counting();
      restore = probe.restore;
      expect((await create("sonda")).status).toBe(201);
      probe.restore();
      const reread = failingFromThe(probe.calls());
      restore = reread.restore;
      const res = await create("alvo");
      expect(reread.failed()).toBe(REREAD_FAILURES);
      expect(await rowsTitled("alvo")).toBe(1);
      expect(res.status).toBe(201);
      expect(((await res.json()) as { title: string }).title).toBe("alvo");
    });

    test("an MCP task_create answers the task it committed, not unavailable", async () => {
      const key = await token();
      const create = (title: string) => callTool(key, "task_create", { title });
      expect((await create("aquece")).isError).toBeFalsy();
      const probe = counting();
      restore = probe.restore;
      expect((await create("sonda")).isError).toBeFalsy();
      probe.restore();
      const reread = failingFromThe(probe.calls());
      restore = reread.restore;
      const result = await create("alvo");
      expect(reread.failed()).toBe(REREAD_FAILURES);
      expect(await rowsTitled("alvo")).toBe(1);
      expect(result.isError).toBeFalsy();
      expect(
        (result.structuredContent as { created: { title: string } }).created
          .title,
      ).toBe("alvo");
    });

    test("a REST edit answers 200 with the task it committed, not 503", async () => {
      const key = await token();
      const headers = {
        ...withBearer(key),
        "content-type": "application/json",
      };
      const created = await api("/api/v1/tasks", {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "original" }),
      });
      const { id } = (await created.json()) as { id: string };
      const edit = (title: string) =>
        api(`/api/v1/tasks/${id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title }),
        });
      expect((await edit("aquece")).status).toBe(200);
      const probe = counting();
      restore = probe.restore;
      expect((await edit("sonda")).status).toBe(200);
      probe.restore();
      const reread = failingFromThe(probe.calls());
      restore = reread.restore;
      const res = await edit("alvo");
      expect(reread.failed()).toBe(REREAD_FAILURES);
      expect(await rowsTitled("alvo")).toBe(1);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { title: string }).title).toBe("alvo");
    });
  },
);
