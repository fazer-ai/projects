import { afterEach, describe, expect, test } from "bun:test";
import config from "@/config";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#697 and #804 (docs/saas.md, section 4.6). The budget is fair use: a counter the
// database cannot write lets the request through instead of refusing work the same database may
// still do, and nothing is reported as counted.
let failing = true;
let plansFailing = false;
await stubModule("@/api/features/plans/plans", {
  entitlementsOf: async () => {
    if (plansFailing) throw new Error("lock timeout on org_billing");
    return {
      requestsPerMinutePerPerson: config.limits.agentRequestsPerMinPerPerson,
    };
  },
});
await stubModule("@/api/lib/system-prisma", {
  systemPool: {
    query: async () => {
      if (failing) throw new Error("connection terminated");
      return {
        rows: [{ count: 1, previous: 0, elapsed_ms: 0, refused_now: false }],
      };
    },
  },
});

const { chargePersonRequest } = await import(
  "@/api/features/usage/request-budget"
);

const original = config.limits.agentRequestsPerMinPerPerson;
afterEach(() => {
  config.limits.agentRequestsPerMinPerPerson = original;
  failing = true;
  plansFailing = false;
});

describe("chargePersonRequest when the counter cannot be written", () => {
  test("lets the request through, uncounted", async () => {
    config.limits.agentRequestsPerMinPerPerson = 5;
    expect(await chargePersonRequest(1n, 2n)).toEqual({ counted: false });
    failing = false;
    expect(await chargePersonRequest(1n, 2n)).toEqual({
      counted: true,
      refused: false,
      limit: 5,
    });
  });

  test("lets the request through, uncounted, when the plan cannot be read either", async () => {
    config.limits.agentRequestsPerMinPerPerson = 5;
    failing = false;
    plansFailing = true;
    expect(await chargePersonRequest(1n, 2n)).toEqual({ counted: false });
  });
});
