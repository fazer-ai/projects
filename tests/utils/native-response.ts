// NOTE: runs `run` with Bun's native Response installed as the global one. happy-dom's (preloaded)
// strips Set-Cookie as a forbidden header, so a test that proves a sign-in by the session it issues
// needs Bun's for the duration of the request. The swap is counted: calls that overlap (a
// Promise.all of requests) install it once and restore once, when the last one ends. A per-call
// capture-and-restore took the already-swapped value in the second call, restored it last, and
// left Bun's Response installed for every later file in the process (bunfire#334). Ported with
// the passkey and two-step tests (fazer-ai/projects#633).
let depth = 0;
let saved: typeof Response | undefined;

export async function withNativeResponse<T>(run: () => Promise<T>): Promise<T> {
  const g = globalThis as { Response: typeof Response };
  if (depth++ === 0) {
    saved = g.Response;
    g.Response = BunResponse;
  }
  try {
    return await run();
  } finally {
    if (--depth === 0) g.Response = saved as typeof Response;
  }
}
