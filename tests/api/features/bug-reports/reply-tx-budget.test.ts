import { expect, test } from "bun:test";
import { REPLY_TX } from "@/api/features/bug-reports/bug-reports.service";
import { DESTINATION_LIMITS } from "@/api/features/bug-reports/destinations.service";

// NOTE: #524. A reply waits on the report's row lock, which a tracker issue holds across its request;
// the reply's transaction outlasts that request, or a reply sent meanwhile fails. The budget is a
// literal on the reply side (the two files import each other), so this keeps them together.
test("a reply's transaction outlasts the tracker request that can hold its report", () => {
  expect(REPLY_TX.timeout).toBeGreaterThan(DESTINATION_LIMITS.webhookTimeoutMs);
  expect(REPLY_TX.timeout).toBe(DESTINATION_LIMITS.webhookTimeoutMs + 10_000);
});
