// NOTE: One deadline for every hand-rolled poll in the suite. A file that waits for a row or a mail
// by reading it in a loop shares this number instead of guessing how long the work takes on the
// machine at hand: a tight guess lapses under load with a failure naming neither the wait nor the
// file. Waiting longer is free when the test passes, since the loop returns the moment its
// condition holds (the same reasoning as the library deadlines raised in tests/setup.ts).
export const POLL_DEADLINE_MS = 15_000;

/**
 * Resolves with the first truthy value `check` returns, asking again every `everyMs` until the
 * deadline lapses, and then throws naming `what`. A test waits for a condition with this instead of
 * sleeping for a guessed duration: a passing run pays only the time the work took.
 */
export async function until<T>(
  what: string,
  check: () => T | Promise<T>,
  { everyMs = 10, deadlineMs = POLL_DEADLINE_MS } = {},
): Promise<NonNullable<T>> {
  const stopAt = Date.now() + deadlineMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() >= stopAt)
      throw new Error(`gave up waiting for ${what} after ${deadlineMs}ms`);
    await Bun.sleep(everyMs);
  }
}
