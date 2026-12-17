import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import config from "@/config";

// NOTE: Every secret the authorization server hands out is 256 bits of randomness and is stored
// only as its SHA-256. A salt would add nothing at that entropy, and an unsalted hash is what lets
// the row be looked up by it.
export function newSecret(prefix = ""): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

// NOTE: fazer-ai/projects#1214. The refresh token that replaces `previous` at its rotation, derived
// rather than drawn, so presenting `previous` again can hand back the very same successor without
// the server keeping it in the clear. Keyed by the server's secret: a plain hash would let anyone
// holding an old token compute every token after it offline, with nothing at the token endpoint to
// notice. The key is a hash of the secret under its own label, never the secret itself.
const SUCCESSOR_KEY = createHmac("sha256", config.jwtSecret)
  .update("mcp-oauth-refresh-successor")
  .digest();

export function successorSecret(prefix: string, previous: string): string {
  const derived = createHmac("sha256", SUCCESSOR_KEY)
    .update(previous)
    .digest("base64url");
  return `${prefix}${derived}`;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function pkceS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
