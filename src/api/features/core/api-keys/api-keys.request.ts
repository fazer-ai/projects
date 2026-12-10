import {
  type VerifiedApiKey,
  verifyApiKeyToken,
} from "@/api/features/core/api-keys/api-keys.service";
import { ServiceUnavailableError } from "@/api/lib/errors";
import logger from "@/api/lib/logger";

// NOTE: The Bearer token as sent, or null when the header is absent or is not a Bearer scheme.
// A present-but-malformed token, and a bare `Bearer` with nothing after it, are returned as-is
// (possibly empty) so the caller answers 401: the header was an attempt at Bearer auth, and an
// attempt must never fall back to the cookie.
export function bearerTokenOf(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer(?:\s+(.*))?$/i.exec(header.trim());
  if (!match) return null;
  return (match[1] ?? "").trim();
}

export function hasBearer(request: Request): boolean {
  return bearerTokenOf(request) !== null;
}

// NOTE: The rate limiters (root app, `onBeforeHandle`) and the route's principal resolution both
// need to know whether the request carries a VALID key, and the answer costs a database lookup.
// Memoized per Request object so it is paid once: `elysia-rate-limit` hands its hooks the same
// Request instance Elysia later gives the handler (it mutates it to attach cookies rather than
// copying it), which is what makes a WeakMap keyed on it work.
const verified = new WeakMap<Request, Promise<VerifiedApiKey | null>>();

// NOTE: For the RATE LIMITERS only. `elysia-rate-limit` calls `skip`/`generator` from its `onError`
// hook as well as from `onBeforeHandle` (that is how a 404 or a malformed body gets charged), and a
// rejection thrown from inside an error hook escapes Elysia's handling entirely: measured against
// the real app, a Bearer request with a malformed JSON body during a database outage made
// `app.handle()` REJECT instead of answering. So the limiters get a version that never rejects and
// treats an unreadable key as "not a key": the request stays on the per-IP bucket, which is the
// conservative side, and the 503 still reaches the client from `resolvePrincipal()` awaiting the
// same memoized promise (or, on the error path, the client gets the 400/422 it had coming, which
// is the right answer whatever the database is doing).
export function verifiedApiKeyForLimiter(
  request: Request,
): Promise<VerifiedApiKey | null> {
  return verifiedApiKeyFor(request).catch(() => null);
}

export function verifiedApiKeyFor(
  request: Request,
): Promise<VerifiedApiKey | null> {
  const token = bearerTokenOf(request);
  if (token === null) return Promise.resolve(null);
  let pending = verified.get(request);
  if (!pending) {
    // NOTE: A lookup that fails is a transient infrastructure problem, not an invalid credential,
    // and it is normalized HERE because the first consumer is the rate limiter (root app,
    // `onBeforeHandle`), which runs before `resolvePrincipal()` ever gets a chance to: whatever
    // this rejects with is what the client sees, and it has to be the retryable 503.
    pending = verifyApiKeyToken(token).catch((error) => {
      logger.warn({ error }, "API key lookup failed; treating as transient");
      throw new ServiceUnavailableError();
    });
    // NOTE: The rejection is delivered to whoever awaits it; when the limiter throws first the
    // handler never runs, so the cached promise would otherwise report an unhandled rejection.
    pending.catch(() => {});
    verified.set(request, pending);
  }
  return pending;
}
