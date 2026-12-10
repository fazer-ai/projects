import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Principal } from "@/api/lib/auth";
import { resolveClientIp } from "@/api/lib/clientIp";
import logger from "@/api/lib/logger";
import {
  runInOrganization,
  runWithoutOrganization,
} from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import config from "@/config";

// NOTE: fazer-ai/projects#820 (docs/legal-records.md). The access records the Marco Civil da Internet
// requires an application provider to keep for 6 months (Lei 12.965/2014, art. 15): the date and time
// the application was used from an IP address (art. 5, VIII). Written at every sign-in and at the first
// use of an IP by a session or a credential in each clock hour, never on every request. Writing one
// never holds the request: it is not awaited, and a failure is logged and dropped.

export type AccessChannel = "web" | "api" | "mcp";

export interface AccessRecordInput {
  userId: bigint;
  principal: "HUMAN" | "AGENT";
  orgId: bigint | null;
  ip: string;
  port: number | null;
  channel: AccessChannel;
  // NOTE: what the hourly dedupe keys on (`credentialKey`); never written to the table.
  credential: string;
}

type PeerServer = {
  requestIP?: (
    request: Request,
  ) => { address?: string; port?: number } | null | undefined;
} | null;

// NOTE: the client's address as the rate limiters read it (`resolveClientIp`), plus its source port
// when that address IS the socket peer: then the port is the client's own. Behind a proxy the address
// comes from X-Forwarded-For and no header carries the client's source port reliably, so it is null.
export function accessAddress(
  request: Request,
  server: unknown,
): { ip: string; port: number | null } {
  const peer = (server as PeerServer)?.requestIP?.(request) ?? null;
  const ip = resolveClientIp({
    request,
    peer: peer?.address,
    trustProxy: config.trustProxy,
    hops: config.trustedProxyHops,
  });
  const port =
    peer?.address === ip && typeof peer.port === "number" ? peer.port : null;
  return { ip: unmapIPv4(ip), port };
}

// NOTE: Bun reports an IPv4 client on a dual-stack socket as `::ffff:203.0.113.5` (measured on the
// listening server of the integration test). The record keeps the IPv4 address itself, the form an
// order names and the export prints.
function unmapIPv4(ip: string): string {
  const lower = ip.toLowerCase();
  if (!lower.startsWith("::ffff:")) return ip;
  const inner = ip.slice(7);
  return isIP(inner) === 4 ? inner : ip;
}

// NOTE: a session is its token (hashed: the key lives in memory, but a token is a credential), an API
// key its id, an OAuth grant its client, agent, organization and resource. Two sessions of the same person are two credentials.
export function sessionCredential(token: string): string {
  return `session:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;
}

export function principalCredential(principal: Principal): string {
  if (principal.via === "WEB") return `web:${principal.user.id}`;
  if (principal.keyId != null) return `key:${principal.keyId}`;
  // NOTE: a client and an agent hold one grant per organization and per resource (REST or MCP,
  // `McpOAuthClientApproval`), so both are in the key: each grant is its own credential.
  return `oauth:${principal.oauthClientId ?? "?"}:${principal.user.id}:${principal.orgId}:${principal.via}`;
}

export function channelOf(principal: Principal): AccessChannel {
  if (principal.via === "WEB") return "web";
  return principal.via === "MCP" ? "mcp" : "api";
}

// NOTE: The dedupe is per process and per clock hour (UTC): a credential's first request from an IP
// in the hour writes, the rest of that hour do not. The set is emptied when the hour turns, so it
// holds at most one hour of (credential, IP) pairs. With more than one replica each may write the
// same pair once in the hour, which only adds a row.
const HOUR_MS = 3_600_000;
let seenHour = -1;
const seen = new Set<string>();

function hourOf(now: Date): number {
  return Math.floor(now.getTime() / HOUR_MS);
}

function credentialKey(input: AccessRecordInput): string {
  return `${input.credential}|${input.ip}`;
}

// NOTE: true the first time this (credential, IP) shows up in the clock hour of `now`, marking it.
export function firstUseInHour(input: AccessRecordInput, now: Date): boolean {
  const hour = hourOf(now);
  if (hour !== seenHour) {
    seen.clear();
    seenHour = hour;
  }
  const key = credentialKey(input);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

export function resetAccessDedupeForTests(): void {
  seen.clear();
  seenHour = -1;
}

// NOTE: the insert itself. The instant goes in as UTC whatever the session's time zone (the driver
// sends a Date with no offset, see `purgeExpiredAccessRecords`). No RETURNING: the app role has an INSERT policy and no SELECT policy on
// the table (the migration), so a RETURNING would be refused. It runs in the record's own
// organization, or in none for a sign-in, never in whatever the request's holder says by then.
export function writeAccessRecord(
  input: AccessRecordInput,
  now: Date,
): Promise<unknown> {
  const insert = () =>
    prisma.$executeRaw`INSERT INTO access_records (user_id, principal, org_id, ip, port, channel, occurred_at) VALUES (${input.userId}, ${input.principal}::"UserKind", ${input.orgId}, ${input.ip}::inet, ${input.port}, ${input.channel}::"AccessChannel", ${now}::timestamp AT TIME ZONE 'UTC')`;
  return Promise.resolve(
    input.orgId === null
      ? runWithoutOrganization(insert)
      : runInOrganization(input.orgId, input.userId, insert),
  );
}

// NOTE: records the access when it is the first of its (credential, IP) in the hour, or always with
// `always` (a sign-in, which marks the pair all the same). Returns the write so a test can wait for
// it; callers do not await it. A failed write unmarks the pair, so the next request of the hour tries
// again.
export function recordAccess(
  input: AccessRecordInput,
  options: { now?: Date; always?: boolean } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  if (!isIP(input.ip)) {
    logger.debug({ channel: input.channel }, "access record: no client IP");
    return Promise.resolve();
  }
  const first = firstUseInHour(input, now);
  if (!first && !options.always) return Promise.resolve();
  let write: Promise<unknown>;
  try {
    write = writeAccessRecord(input, now);
  } catch (error) {
    write = Promise.reject(error);
  }
  return write.then(
    () => undefined,
    (error) => {
      seen.delete(credentialKey(input));
      logger.warn(
        { error, channel: input.channel },
        "access record: write failed",
      );
    },
  );
}

// NOTE: the access of a request made with an API key or an OAuth grant (REST and MCP), in the
// organization the credential acts in.
export function recordPrincipalAccess(
  principal: Principal,
  request: Request,
  server: unknown,
): Promise<void> {
  const { ip, port } = accessAddress(request, server);
  return recordAccess({
    userId: principal.user.id,
    principal: principal.user.kind,
    orgId: principal.orgId,
    ip,
    port,
    channel: channelOf(principal),
    credential: principalCredential(principal),
  });
}

// NOTE: a session's input. No organization: a session is the person's across all of theirs, and the
// cookie-only routes act in none.
function sessionInput(
  userId: bigint,
  request: Request,
  server: unknown,
  sessionToken: string,
): AccessRecordInput {
  const { ip, port } = accessAddress(request, server);
  return {
    userId,
    principal: "HUMAN",
    orgId: null,
    ip,
    port,
    channel: "web",
    credential: sessionCredential(sessionToken),
  };
}

// NOTE: a request a session authenticates, on any route.
export function recordSessionAccess(
  userId: bigint,
  request: Request,
  server: unknown,
  sessionToken: string,
): Promise<void> {
  return recordAccess(sessionInput(userId, request, server, sessionToken));
}

// NOTE: a sign-in, written always: two sign-ins of one account by one method in the same second get
// the same token (the JWT claims have second precision), so the pair alone would drop the second. It
// marks the pair, so the new session's first request in the same hour writes no second row.
export function recordSignIn(
  userId: bigint,
  request: Request,
  server: unknown,
  sessionToken: string,
): Promise<void> {
  return recordAccess(sessionInput(userId, request, server, sessionToken), {
    always: true,
  });
}
