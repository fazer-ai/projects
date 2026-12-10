import { describe, expect, test } from "bun:test";
import {
  FRESH_REREAD_ATTEMPTS,
  presentCommitted,
  REPLAY_REREAD_ATTEMPTS,
  REREAD_BUDGET_MS,
} from "@/api/lib/after-commit";

const startTimeout = () =>
  Object.assign(
    new Error(
      "Transaction API error: Unable to start a transaction in the given time.",
    ),
    { code: "P2028" },
  );
const noPause = async () => {};

function failing(error: () => Error, times = Number.POSITIVE_INFINITY) {
  let calls = 0;
  return {
    reread: async () => {
      calls += 1;
      if (calls <= times) throw error();
      return { title: "relida" };
    },
    calls: () => calls,
  };
}

// NOTE: fazer-ai/projects#770. The integration test (integration-tests/tasks.after-commit.test.ts)
// proves the fresh writes through the real routes; these pin each answer of the helper.
describe("presentCommitted", () => {
  test("the request that did the work keeps rereading past the replay's budget, and answers what it reads", async () => {
    const slow = failing(startTimeout, REPLAY_REREAD_ATTEMPTS + 2);
    const body = await presentCommitted({
      replayed: false,
      reread: slow.reread,
      pause: noPause,
    });
    expect(body).toEqual({ title: "relida" });
    expect(slow.calls()).toBe(REPLAY_REREAD_ATTEMPTS + 3);
  });

  test("the request that did the work still fails once its own attempts run out", async () => {
    const always = failing(startTimeout);
    await expect(
      presentCommitted({
        replayed: false,
        reread: always.reread,
        pause: noPause,
      }),
    ).rejects.toMatchObject({ code: "P2028" });
    expect(always.calls()).toBe(FRESH_REREAD_ATTEMPTS);
  });

  test("a replay gives up after its shorter budget: it wrote nothing and its key makes the retry safe", async () => {
    const always = failing(startTimeout);
    await expect(
      presentCommitted({
        replayed: true,
        reread: always.reread,
        pause: noPause,
      }),
    ).rejects.toMatchObject({ code: "P2028" });
    expect(always.calls()).toBe(REPLAY_REREAD_ATTEMPTS);
  });

  test("a refusal of the reread (not found) is answered at once and stays a refusal", async () => {
    const refusal = new Error("task not found");
    const refused = failing(() => refusal);
    await expect(
      presentCommitted({
        replayed: false,
        reread: refused.reread,
        pause: noPause,
      }),
    ).rejects.toBe(refusal);
    expect(refused.calls()).toBe(1);
  });

  test("no attempt starts once the budget from the first one has passed, even with attempts left", async () => {
    let clock = 0;
    const slow = failing(startTimeout);
    await expect(
      presentCommitted({
        replayed: false,
        reread: async () => {
          clock += REREAD_BUDGET_MS / 2;
          return slow.reread();
        },
        pause: noPause,
        now: () => clock,
      }),
    ).rejects.toMatchObject({ code: "P2028" });
    expect(slow.calls()).toBe(2);
  });

  test("an attempt still waiting when the budget runs out is answered 503 without waiting for it", async () => {
    let calls = 0;
    await expect(
      presentCommitted({
        replayed: false,
        reread: () => {
          calls += 1;
          return new Promise<never>(() => {});
        },
        pause: noPause,
        timer: async () => {},
        now: () => 0,
      }),
    ).rejects.toMatchObject({ name: "ServiceUnavailableError" });
    expect(calls).toBeGreaterThan(0);
  }, 2_000);
});
