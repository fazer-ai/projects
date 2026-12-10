import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// NOTE: Every secret the authorization server hands out is 256 bits of randomness and is stored
// only as its SHA-256. A salt would add nothing at that entropy, and an unsalted hash is what lets
// the row be looked up by it.
export function newSecret(prefix = ""): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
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
