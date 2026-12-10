import { AsyncLocalStorage } from "node:async_hooks";

// NOTE: The browser tab and request a write came from (#102). The app sends, per request, its tab's
// random prefix and a sequence number in `X-Live-Origin`, and every `tasks.changed` the write
// publishes carries it back as `origin`, so the tab that made the write can tell its own echo from
// someone else's change, and which write it echoes: it already rereads after its own write
// (`invalidate()`), and rereading again on the echo was a second round of every read. Carried in
// async context, like `actor-key.ts`, rather than through every service signature. Anything that is
// not a short token is ignored: the id is echoed to every socket on the topic.
export const LIVE_ORIGIN_HEADER = "x-live-origin";
const LIVE_ORIGIN_RE = /^[A-Za-z0-9-]{1,64}$/;

const liveOriginContext = new AsyncLocalStorage<{ origin: string | null }>();

export function enterLiveOrigin(header: string | null): void {
  liveOriginContext.enterWith({
    origin: header !== null && LIVE_ORIGIN_RE.test(header) ? header : null,
  });
}

export function currentLiveOrigin(): string | null {
  return liveOriginContext.getStore()?.origin ?? null;
}
