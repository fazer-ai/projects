import { describe, expect, test } from "bun:test";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";

describe("isRetryableIdempotentWriteStatus", () => {
  // NOTE: none of these represent a decision made about THIS request under THIS key: a network
  // failure never reached the server, a 5xx may have run the write without the caller ever seeing
  // it, a 429 was refused by the rate limiter before the route (and the ledger) ever ran, and a 409
  // on a route guarded by `withRequestIdempotency` means either a concurrent attempt under the same
  // key is still completing, or (on `POST /agents`) a domain refusal that rolled its own
  // reservation back, both of which are safe to retry under the same key.
  test("a network failure, an in-flight/domain 409, a rate-limited 429 and a 5xx are all retryable", () => {
    expect(isRetryableIdempotentWriteStatus(0)).toBe(true);
    expect(isRetryableIdempotentWriteStatus(409)).toBe(true);
    expect(isRetryableIdempotentWriteStatus(429)).toBe(true);
    expect(isRetryableIdempotentWriteStatus(500)).toBe(true);
    expect(isRetryableIdempotentWriteStatus(503)).toBe(true);
  });

  test("a refusal that depends on the request's own content (403, 404, 422) is final", () => {
    expect(isRetryableIdempotentWriteStatus(403)).toBe(false);
    expect(isRetryableIdempotentWriteStatus(404)).toBe(false);
    expect(isRetryableIdempotentWriteStatus(422)).toBe(false);
  });
});

// NOTE: fazer-ai/projects#128. The project modals' Idempotency-Key: one per submission, kept for a
// retry of that same submission only while the attempt is worth repeating as is.
describe("SubmissionKeys", () => {
  test("a retry of the same submission after a retryable failure reuses the key", () => {
    const keys = new SubmissionKeys();
    const first = keys.for("a");
    first.finish(true);
    expect(keys.for("a").key).toBe(first.key);
  });

  test("a different submission, a success or a final refusal gets a new key", () => {
    const keys = new SubmissionKeys();
    const first = keys.for("a");
    first.finish(true);
    expect(keys.for("b").key).not.toBe(first.key);

    const second = keys.for("c");
    second.finish(false);
    expect(keys.for("c").key).not.toBe(second.key);
  });

  test("reset forgets the kept key, and an older attempt finishing late does not retire a newer one", () => {
    const keys = new SubmissionKeys();
    const first = keys.for("a");
    first.finish(true);
    keys.reset();
    const fresh = keys.for("a");
    expect(fresh.key).not.toBe(first.key);
    first.finish(false);
    expect(keys.for("a").key).toBe(fresh.key);
  });
});
