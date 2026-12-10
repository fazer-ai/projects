// The id this tab's requests carry in `X-Live-Origin` (see `src/api/lib/live-origin.ts`), one per
// request: the tab's own random prefix and a sequence number. A `tasks.changed` a write caused comes
// back with that write's id as its `origin`, so `TasksLiveProvider` knows which write it echoes and
// when that write's answer arrived: only a reread that started after that answer is proof the echo
// is covered (#103 r3). `getRandomValues`, not `randomUUID`, which a page served over plain http
// outside localhost does not have.
const TAB = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
  byte.toString(16).padStart(2, "0"),
).join("");

const HEADER = "X-Live-Origin";
// NOTE: how long a write's answer time is kept: well past any echo's wait for it.
const KEEP_MS = 60_000;

let sequence = 0;
const answered = new Map<string, number>();

export function nextLiveOrigin(): string {
  sequence += 1;
  return `${TAB}-${sequence}`;
}

export function isOwnOrigin(origin: string | undefined): origin is string {
  return origin?.startsWith(`${TAB}-`) ?? false;
}

// NOTE: when the HTTP answer to the request that sent `origin` arrived, on the `performance.now()`
// clock; undefined while it is still on its way, and for good when it never got one.
export function answeredAt(origin: string): number | undefined {
  return answered.get(origin);
}

function headerOf(init: RequestInit | undefined): string | null {
  const headers = init?.headers;
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(HEADER);
  // NOTE: Eden sends the names lowercased.
  const entries = Array.isArray(headers) ? headers : Object.entries(headers);
  return (
    entries.find(([name]) => name.toLowerCase() === "x-live-origin")?.[1] ??
    null
  );
}

// NOTE: the API client's fetch: notes when each request's answer arrived. `globalThis.fetch` is read
// on every call, so a test's stand-in is the one used.
export const liveFetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
) => {
  const origin = headerOf(init);
  // NOTE: only an HTTP answer counts. A request that fails in transit (the network dropped) may still
  // be running on the server, so a reread after the failure proves nothing, and that write's echo
  // always rereads (#103 r4).
  const response = await globalThis.fetch(input, init);
  if (origin !== null) {
    const now = performance.now();
    answered.set(origin, now);
    for (const [key, at] of answered)
      if (now - at > KEEP_MS) answered.delete(key);
      else break;
  }
  return response;
}) as typeof fetch;

export const LIVE_ORIGIN_HEADER = HEADER;
