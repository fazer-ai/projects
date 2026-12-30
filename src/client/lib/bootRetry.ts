// NOTE: The auth boot's retry loop, out of AuthContext so it can be tested: the context itself is
// replaced by mock.module in most client test files, and that mock leaks across the process
// (docs/testing.md). "unreachable" is what AuthProvider turns into the connection screen instead
// of the old redirect to /login.
export const BOOT_BACKOFF_MS = [300, 600, 1200, 2400];

// NOTE: fazer-ai/projects#1635. true is a definitive answer (signed in, signed out, a 4xx), false a transient
// failure, and "throttled" a 429: the server asked for a wait, so the short steps below do not apply.
export type BootAnswer = boolean | "throttled";

// NOTE: whether a 200 is the app's own answer about the session, and not a page a proxy sent in its place,
// which says nothing about who is signed in.
export function isAuthState(data: unknown): boolean {
  if (typeof data !== "object" || data === null || !("user" in data))
    return false;
  return data.user === null || typeof data.user === "object";
}

// NOTE: how long a 429 asks to wait, in seconds or as a date; zero when it does not say.
export function retryAfterMs(headers: Headers | undefined): number {
  const raw = headers?.get("Retry-After")?.trim();
  if (!raw) return 0;
  const seconds = Number(raw);
  const ms = Number.isNaN(seconds)
    ? Date.parse(raw) - Date.now()
    : seconds * 1000;
  return Number.isFinite(ms) ? Math.max(ms, 0) : 0;
}

export type BootOutcome = "resolved" | "unreachable" | "cancelled";

export async function resolveWithRetries({
  attempt,
  isCancelled,
  backoffMs = BOOT_BACKOFF_MS,
  sleep = (ms) => new Promise((settle) => setTimeout(settle, ms)),
}: {
  attempt: () => Promise<BootAnswer>;
  isCancelled: () => boolean;
  backoffMs?: number[];
  sleep?: (ms: number) => Promise<unknown>;
}): Promise<BootOutcome> {
  for (let tries = 0; ; tries++) {
    const answer = await attempt();
    if (isCancelled()) return "cancelled";
    if (answer === "throttled") return "unreachable";
    if (answer) return "resolved";
    const delay = backoffMs[tries];
    if (delay === undefined) return "unreachable";
    await sleep(delay);
    if (isCancelled()) return "cancelled";
  }
}
