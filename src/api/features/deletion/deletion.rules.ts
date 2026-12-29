// NOTE: fazer-ai/projects#885 (docs/deletion.md). The terms of a scheduled deletion, shared by the
// organization's and (fazer-ai/projects#886) the account's: the grace period an owner has to change
// their mind, and when the owners are reminded before it ends.

import type { DeletionVia } from "@/../generated/prisma/client";
import type { PrincipalVia } from "@/api/lib/auth";

export const DELETION_GRACE_DAYS = 30;
export const DELETION_WARNING_DAYS = 7;

// NOTE: how many organizations a confirmation may name: a bound on the request, far above what one
// person is alone in.
export const GOES_WITH_MAX = 1000;

const DAY_MS = 24 * 60 * 60_000;

export function deletionDueAt(requestedAt: Date): Date {
  return new Date(requestedAt.getTime() + DELETION_GRACE_DAYS * DAY_MS);
}

export function deletionWarningAt(dueAt: Date): Date {
  return new Date(dueAt.getTime() - DELETION_WARNING_DAYS * DAY_MS);
}

// NOTE: the date a warning sent at `warnedAt` still gives its whole week to.
export function dueAtAfterWarning(warnedAt: Date): Date {
  return new Date(warnedAt.getTime() + DELETION_WARNING_DAYS * DAY_MS);
}

export function deletionViaOf(via: PrincipalVia): DeletionVia {
  if (via === "API_KEY") return "api";
  if (via === "MCP") return "mcp";
  return "web";
}

// NOTE: the bucket a request's keys are in, as the configuration names it: the endpoint's scheme,
// host, port and path (the S3 client puts the path in every object's URL), and the bucket. A request is bound to the one it was hidden under (or the first pass
// ran against), and a pass against another stops (docs/deletion.md, section 4). Null with attachments
// off. The identifier is kept on the request, logged and shown on the Admin list, so it never carries
// what an endpoint URL may hold besides the address (a user and password, a token in the query): both
// the stored and the current one are built here, so they compare without it.
export function bucketOf(
  attachments: { endpoint: string; bucket: string } | null,
): string | null {
  if (!attachments) return null;
  let origin: string;
  try {
    const url = new URL(attachments.endpoint);
    origin = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    // NOTE: the configuration refuses an endpoint that is not a URL at boot; this only keeps a
    // malformed one from being stored as it was typed.
    origin = "invalid-endpoint";
  }
  return `${origin}/${attachments.bucket}`;
}

// NOTE: the due date as an e-mail writes it, on the recipient's calendar.
export function formatDeletionDate(
  date: Date,
  locale: string,
  timeZone: string,
): string {
  try {
    return date.toLocaleDateString(locale, { dateStyle: "long", timeZone });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

export { DELETION_REASON_MAX_LENGTH } from "@/shared/text-limits";
