import { randomBytes } from "node:crypto";

// NOTE: /authorize matches a redirect_uri EXACTLY against the client's list, so what is accepted
// here is what an attacker could aim a code at. Allowed: an https URL, or an http URL on a loopback
// host for native clients (RFC 8252 §7.3). No wildcard, no fragment. Loopback ports are matched
// exactly too, unlike what RFC 8252 suggests; that is why Codex, whose callback port is random, can
// only connect through self-registration.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function validateRedirectUris(uris: string[]): string | null {
  if (uris.length === 0) return "at least one redirect_uri is required";
  for (const raw of uris) {
    if (raw.includes("*")) return `redirect_uri has a wildcard: ${raw}`;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return `invalid redirect_uri: ${raw}`;
    }
    if (url.hash || raw.includes("#")) {
      return `redirect_uri has a fragment: ${raw}`;
    }
    if (url.protocol === "https:") continue;
    if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) continue;
    return `redirect_uri must be https, or http on a loopback host: ${raw}`;
  }
  return null;
}

export function newClientId(): string {
  return randomBytes(16).toString("hex");
}

// NOTE: A self-registered client picks its own name, so "Claude" on the consent screen proves
// nothing; the redirect host shown next to it, and the "unverified" badge, are what the person has
// to go on.
export function isUnverified(client: {
  dynamicallyRegistered: boolean;
  firstParty: boolean;
}): boolean {
  return client.dynamicallyRegistered && !client.firstParty;
}
