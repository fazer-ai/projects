import { generateId } from "@/client/lib/utils";

// NOTE: Shared by every screen that submits a write guarded by `withRequestIdempotency` (personal
// and admin-for-agent key creation, agent creation, the project modals, the board's inline create):
// on a retry the caller resends the SAME Idempotency-Key and body, and this predicate is the only
// thing deciding whether that retry is worth attempting with that same key. A network failure
// (status 0) or a 5xx may have gone unanswered; if the write ran, it is safe to find again under
// the same key. A 429 means the rate limiter refused the request before it ever reached the ledger,
// which is the same "no decision was made" case from a different layer, so the key is free to try
// again. A 409 on any of these routes is `errors.idempotencyKeyInFlight` (a concurrent or earlier
// attempt under the same key is still running) or, on `/admin/agents`, a domain refusal (the handle
// is taken) that rolled its own reservation back; retrying with the same key is correct either way:
// an in-flight conflict resolves once the original request finishes, and a domain refusal is
// deterministic on the body, so a fresh key would not change its answer, it would only discard the
// chance to recover the original response if that request turns out to have succeeded. A 422 or a
// 403/404 depends on the CONTENT of the request (the same body fails again for the same reason), so
// it is final: the next attempt is a fresh request under a new key.
export function isRetryableIdempotentWriteStatus(status: number): boolean {
  return status === 0 || status === 409 || status === 429 || status >= 500;
}

// NOTE: `withRetriedKey`, the retained-across-a-failure retry policy this predicate used to back for
// every task write, was deleted (round 38 review, team decision, see `taskMutations.ts`'s own note
// and decisions[] in validation.json): rounds 35-37 kept finding a new shape of the same defect in a
// key kept alive past a failed attempt, and each fix opened another gap. `isRetryableIdempotentWriteStatus`
// itself is unaffected and still shared by the personal/admin-for-agent key screens above, which keep
// their own (correct, narrower) retained-key policy for a route the server itself dedupes on
// `Idempotency-Key` a task write does not: those routes retry the literal same request, task writes
// mint a fresh key per attempt and recover a lost response by rereading the task instead.

// One submission of a modal form and the Idempotency-Key it goes out under (#128). `finish` is told
// how the write ended: the key is kept only for an attempt worth repeating as is (no answer, a lost
// answer, a 5xx, a 409 or a 429, see `isRetryableIdempotentWriteStatus`), so a retry of the SAME
// submission finds the write the server already did instead of doing it again.
export interface SubmissionAttempt {
  key: string;
  finish: (retryable: boolean) => void;
}

// NOTE: The key follows the submission, not the dialog: `for(signature)` hands back the kept key when
// the submission is the same one (same target, same body) and mints a new one otherwise, so an edit
// after a failure is a new request and never a 422 for reusing a key with a different body. A success
// or a final refusal (a 4xx that depends on the content) retires it, so submitting the same values
// again later is a new write. The owner resets it on every open (`useOnModalOpen`), like the agent
// form: a retry is a retry within one dialog, not a guess across two. The board's ghost-row draft
// (#67) has no dialog to open: it keeps one for the board, and its signature (the title and the
// column's fields) is what tells a retry from a new task.
export class SubmissionKeys {
  private current: { signature: string; key: string } | null = null;

  for(signature: string): SubmissionAttempt {
    if (this.current?.signature !== signature) {
      this.current = { signature, key: generateId() };
    }
    const mine = this.current;
    return {
      key: mine.key,
      finish: (retryable) => {
        if (!retryable && this.current === mine) this.current = null;
      },
    };
  }

  reset(): void {
    this.current = null;
  }
}
