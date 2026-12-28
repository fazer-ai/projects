import type { Context } from "elysia";
import { parseCookie } from "elysia/cookies";
import { sessionTokenOf } from "@/api/lib/auth";
import { sessionUserIdOfRequest } from "@/api/lib/session-token";

// NOTE: fazer-ai/projects#300. Which signed-in person a request is, for the RATE LIMITERS only:
// a browser session is counted per person, not per client IP, so the people behind one office NAT
// or carrier IP no longer share one budget. A request counts as a person's exactly when the auth
// layer would sign it in, and that is by construction, not by imitation (Codex r2 on #310): the
// cookie header goes through Elysia's own `parseCookie`, the function that fills `cookie` for
// every handler (the app sets no cookie secrets or signing, so it is called with the same
// options), and its value through `sessionUserIdOfRequest`, the reading `readSessionUser` uses. A
// forged, expired or malformed cookie is no session there and none here, and the request stays on
// the per-IP budget. A Bearer header wins on every route, the cookie-only ones included (Codex r4):
// such a request is the API key's, or the IP's when the key is bad, never the cookie's, and no
// route signs the cookie in either.
//
// The user row is not read here: a lookup per request on the hot path, before any budget is
// consulted, is what the pre-verification limiter exists to avoid for keys. What this leaves out is
// a person deactivated, or a session signed out, while the cookie is still valid (at most 30 days): their
// requests are counted against their own budget and every one of them answers 401.
//
// Memoized per Request, like the API key's verification: `elysia-rate-limit` calls `skip` and
// `generator` on the same Request object, from two limiters.
const verified = new WeakMap<Request, Promise<string | null>>();

async function verify(request: Request): Promise<string | null> {
  const jar = await parseCookie(
    {} as Context["set"],
    request.headers.get("cookie"),
  );
  const userId = await sessionUserIdOfRequest(
    request,
    sessionTokenOf(jar).token,
  );
  return userId === null ? null : userId.toString();
}

// NOTE: never rejects: the limiters call this from the plugin's `onError` too, where a rejection
// would escape Elysia (see `verifiedApiKeyForLimiter`).
export function verifiedSessionUserIdForLimiter(
  request: Request,
): Promise<string | null> {
  let pending = verified.get(request);
  if (!pending) {
    pending = verify(request).catch(() => null);
    verified.set(request, pending);
  }
  return pending;
}
