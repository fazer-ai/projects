// NOTE: The auth boot's retry loop, out of AuthContext so it can be tested: the context itself is
// replaced by mock.module in most client test files, and that mock leaks across the process
// (docs/testing.md). "unreachable" is what AuthProvider turns into the connection screen instead
// of the old redirect to /login.
export const BOOT_BACKOFF_MS = [300, 600, 1200, 2400];

export type BootOutcome = "resolved" | "unreachable" | "cancelled";

export async function resolveWithRetries({
  attempt,
  isCancelled,
  backoffMs = BOOT_BACKOFF_MS,
  sleep = (ms) => new Promise((settle) => setTimeout(settle, ms)),
}: {
  // NOTE: true for a definitive answer (signed in, signed out, a 4xx), false for a transient one.
  attempt: () => Promise<boolean>;
  isCancelled: () => boolean;
  backoffMs?: number[];
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<BootOutcome> {
  for (let tries = 0; ; tries++) {
    const resolved = await attempt();
    if (isCancelled()) return "cancelled";
    if (resolved) return "resolved";
    const delay = backoffMs[tries];
    if (delay === undefined) return "unreachable";
    await sleep(delay);
    if (isCancelled()) return "cancelled";
  }
}
