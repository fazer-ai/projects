import { expect, test } from "bun:test";
import {
  isNetworkFailing,
  reportNetworkFailure,
} from "@/client/lib/connectivity";

// NOTE: Run by tests/client/lib/connectivity.test.ts, after 3-leaves-a-request.fixture.ts in the
// same process (fazer-ai/projects#606).
type Leftovers = {
  fail: () => void;
  answer: () => void;
  failed: Promise<unknown>;
  answered: Promise<unknown>;
  answerProbe: () => void;
  probed: Promise<unknown>;
};

test("a leftover failing or answering during a later test changes nothing of it", async () => {
  const leftovers = (globalThis as { leftovers?: Leftovers }).leftovers;
  expect(leftovers).toBeDefined();
  leftovers?.fail();
  await leftovers?.failed;
  expect(isNetworkFailing()).toBe(false);
  // NOTE: this test's own failure stands, and the leftover's answer does not clear it.
  reportNetworkFailure();
  leftovers?.answer();
  await leftovers?.answered;
  expect(isNetworkFailing()).toBe(true);
  // NOTE: nor does the earlier test's probe answering: this test's own probe has to.
  leftovers?.answerProbe();
  await leftovers?.probed;
  await Promise.resolve();
  expect(isNetworkFailing()).toBe(true);
});
