import { createHmac } from "node:crypto";
import config from "@/config";

// NOTE: binds a session (and a reset token) to the password it was issued under, the way Django's
// session auth hash does, ported from bunfire (fazer-ai/projects#632). The token carries an HMAC of
// the stored hash, so any write that changes the hash (a reset, a change) revokes every session
// signed before it, with no column to remember to stamp. Keyed with the JWT secret because the
// payload is readable: the raw hash must not leave the server.
// NOTE: an account without a password gets a fixed marker, never "nothing", so a token issued for
// it stops matching the moment a password is set.
const NO_PASSWORD_FINGERPRINT = createHmac("sha256", config.jwtSecret)
  .update("no-password")
  .digest("base64url")
  .slice(0, 22);

export function passwordFingerprint(passwordHash: string | null): string {
  if (!passwordHash) return NO_PASSWORD_FINGERPRINT;
  return createHmac("sha256", config.jwtSecret)
    .update(passwordHash)
    .digest("base64url")
    .slice(0, 22);
}

// NOTE: whether a session token's `pwd` claim still holds for the account's current hash. A token
// with no claim at all was signed before sessions carried one (every session in production when this
// shipped, all of them Google sign-ins, since #75 had dropped passwords): it is read as signed for an
// account without a password. So it stays valid while the account has none and dies the moment a
// password is set, which is when that session's assumption stops being true. bunfire refuses such a
// token outright because its signup once let anyone squat an address with a password (#276); here no
// password ever existed before signup was verified, so the cost (signing every person out on deploy)
// buys nothing.
export function sessionPasswordMatches(
  claim: unknown,
  passwordHash: string | null,
): boolean {
  const expected = passwordFingerprint(passwordHash);
  if (claim === undefined) return expected === NO_PASSWORD_FINGERPRINT;
  return claim === expected;
}
