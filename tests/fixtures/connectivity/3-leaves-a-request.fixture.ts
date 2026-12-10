import { test } from "bun:test";
import {
  onReconnect,
  reportingFetch,
  reportNetworkFailure,
} from "@/client/lib/connectivity";

// NOTE: Run by tests/client/lib/connectivity.test.ts, before 4-gets-a-leftover.fixture.ts in the
// same process (fazer-ai/projects#606). A test that ends with requests still out: the leftovers
// answer, or fail, while the next test runs, as a provider's counters read did once the test had
// unmounted it. And a health probe the failing connection sent, still out when the reset stopped
// the probing.
type Leftovers = {
  fail: () => void;
  answer: () => void;
  failed: Promise<unknown>;
  answered: Promise<unknown>;
  answerProbe: () => void;
  probed: Promise<unknown>;
};

test("a test ends with a request that will fail, one that will answer and a probe still out", () => {
  onReconnect(() => console.log("RECONNECTED_BY_A_LEFTOVER"));
  let fail = () => {};
  let answer = () => {};
  let answerProbe = () => {};
  let probed: Promise<unknown> = Promise.resolve();
  const realFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL) => {
      const out = new Promise<Response>((resolve, reject) => {
        if (String(input).endsWith("/fails")) {
          fail = () => reject(new TypeError("Failed to fetch"));
        } else if (String(input).endsWith("/api/health")) {
          answerProbe = () => resolve(new Response("{}"));
        } else {
          answer = () => resolve(new Response("{}"));
        }
      });
      if (String(input).endsWith("/api/health")) probed = out;
      return out;
    },
    { preconnect: realFetch.preconnect },
  );
  const failed = reportingFetch("/api/v1/views/fails").catch(() => {});
  const answered = reportingFetch("/api/v1/views/answers");
  // NOTE: failing, the connection probes /api/health at once when the tab shows.
  reportNetworkFailure();
  document.dispatchEvent(new Event("visibilitychange"));
  globalThis.fetch = realFetch;
  (globalThis as { leftovers?: Leftovers }).leftovers = {
    fail: () => fail(),
    answer: () => answer(),
    failed,
    answered,
    answerProbe: () => answerProbe(),
    get probed() {
      return probed;
    },
  };
});
