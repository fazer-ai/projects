import { createHash } from "node:crypto";
import { jwtVerify } from "jose";
import { hasBearer } from "@/api/features/core/api-keys/api-keys.request";
import { isListedCrossOrigin } from "@/api/lib/public-api-cors";
import config from "@/config";

// NOTE: THE reading of a session token: whose session a cookie's value is, or null. The auth layer
// (`readSessionUser` in auth.ts, before it looks the user up) and the per-person rate limiter
// (session-request.ts) both call this, so the two cannot disagree on who a cookie signs in
// (Codex r2 on fazer-ai/projects#310: a mirrored copy read `%252E`-encoded dots and a numeric
// `userId` differently, and a caller over their person's budget could switch spelling and keep
// going on the IP's). It is the verification `@elysiajs/jwt` does (`jwtVerify` with the secret,
// signature and expiry), followed by the id read the session always made (`BigInt(userId)`).
const key = new TextEncoder().encode(config.jwtSecret);

export async function sessionUserIdOf(token: unknown): Promise<bigint | null> {
  return (await sessionClaimsOf(token))?.userId ?? null;
}

// NOTE: the same reading plus the `pwd` claim (fazer-ai/projects#632), which the auth layer holds to
// the account's current password (`sessionPasswordMatches`), and how and when the person signed in
// (`auth_method`, `auth_time`, fazer-ai/projects#633), which only the passkey screens read. The
// rate limiter needs only the id.
export interface SessionClaims {
  userId: bigint;
  pwd: unknown;
  authMethod: unknown;
  authTime: unknown;
  // NOTE: fazer-ai/projects#1548. What a sign-out records (`ended_sessions`) and what every extended
  // copy of the cookie keeps.
  sessionId: string;
  // NOTE: seconds; null for a token with no expiry, which the app never signs.
  expiresAt: number | null;
}

// NOTE: fazer-ai/projects#1548. A token from before sessions had an id is named by what it says: the
// signed text (header and payload), never the signature, whose last character has spellings that
// verify the same. So it can be signed out too, and two reads of it at once extend one session.
export function sessionIdOf(jti: unknown, token: string): string {
  if (typeof jti === "string" && jti) return jti;
  const signed = token.slice(0, token.lastIndexOf("."));
  return `token:${createHash("sha256").update(signed).digest("hex")}`;
}

export async function sessionClaimsOf(
  token: unknown,
): Promise<SessionClaims | null> {
  if (!token || typeof token !== "string") return null;
  let payload: Record<string, unknown>;
  try {
    payload = (await jwtVerify(token, key)).payload;
  } catch {
    return null;
  }
  try {
    return {
      userId: BigInt(payload.userId as string),
      pwd: payload.pwd,
      authMethod: payload.auth_method,
      authTime: payload.auth_time,
      sessionId: sessionIdOf(payload.jti, token),
      expiresAt: typeof payload.exp === "number" ? payload.exp : null,
    };
  } catch {
    // NOTE: a non-numeric subject is a forged or legacy token shape, not a session.
    return null;
  }
}

// NOTE: whose session a REQUEST is, which is not the same question as whose session its cookie is:
// a request that carries a Bearer header is an attempt at Bearer auth, and on no route does the
// cookie next to it sign anyone in (`resolvePrincipal` and the MCP transport authenticate the
// Bearer alone, and `readSessionUser` answers nobody). Both the auth layer and the limiter ask
// this, so the cookie-only routes (/auth/*, /admin/*, the realtime socket) and the per-person
// budget cannot disagree on a mixed request (Codex r4 on fazer-ai/projects#310: a valid cookie
// plus `Bearer invalid` moved to the IP's budget while those routes still signed the person in).
// Nor does a request a site listed in API_CORS_ORIGINS made from its own origin (fazer-ai/projects#987,
// `isListedCrossOrigin`): that page authenticates with a key, never with the session riding along.
// Nor does a request from an opaque origin (fazer-ai/projects#989): a sandboxed frame or a `data:`
// document of the same site can post a form with no preflight, and `SameSite=Lax` sends the cookie
// along, so a write that takes an empty body would run as the person. `Origin: null` alone does not say
// that, though: the app's document is served with `Referrer-Policy: no-referrer`, under which a browser
// may send `Origin: null` on the app's own POST (Codex r1 on #991). The browser's `Sec-Fetch-Site`, which
// no page can set, tells them apart: `same-origin` is the app itself, and an opaque document's request is
// `cross-site`. A browser too old to send it is read as the opaque case.
function opaqueOrigin(request: Request): boolean {
  return (
    request.headers.get("origin")?.trim() === "null" &&
    request.headers.get("sec-fetch-site")?.trim() !== "same-origin"
  );
}

function cookieCannotSignIn(request: Request): boolean {
  return (
    hasBearer(request) || isListedCrossOrigin(request) || opaqueOrigin(request)
  );
}

export function sessionUserIdOfRequest(
  request: Request,
  token: unknown,
): Promise<bigint | null> {
  if (cookieCannotSignIn(request)) return Promise.resolve(null);
  return sessionUserIdOf(token);
}

export function sessionClaimsOfRequest(
  request: Request,
  token: unknown,
): Promise<SessionClaims | null> {
  if (cookieCannotSignIn(request)) return Promise.resolve(null);
  return sessionClaimsOf(token);
}
