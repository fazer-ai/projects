// Handle, display name and timezone rules, with no dependency on the application: no Prisma singleton, no
// `@/config`. `scripts/set-admin.ts` and `scripts/mint-agent-key.ts` are maintenance CLIs that run
// with DATABASE_URL and nothing else, and importing the app's config from them would make them
// fail at boot in production on a missing JWT_SECRET, before reaching the database. Anything here
// is pure, or takes the Prisma client it should use as an argument.

import {
  findUserIdByHandle,
  type UserLookupClient,
} from "@/shared/user-lookup";

// NOTE: The canonical handle format. The API accepts any case on input and lowercases before
// validating (so `Gabriel` is the same handle as `gabriel`, and collides with it), which is why
// the schema pattern below is case-insensitive while this one is not.
export const HANDLE_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const HANDLE_SCHEMA_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$";
export const HANDLE_MAX_LENGTH = 32;
export const DEFAULT_TIMEZONE = "America/Sao_Paulo";

// NOTE: The display name has two writers, `PATCH /api/v1/me` and the template's `PATCH
// /api/auth/me`, and both go through `updateOwnProfile`, so they cannot disagree: trimmed, blank
// means no name (the UI falls back to the email), and at most this many characters as sent. 200 and
// not the template's 100 because the v1 contract already promised 200 to agents and the SPA, and a
// name saved under it must stay resubmittable.
export const NAME_MAX_LENGTH = 200;

export function normalizeDisplayName(raw: string | null): string | null {
  return raw?.trim() || null;
}

export function normalizeHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidHandle(handle: string): boolean {
  return HANDLE_RE.test(handle);
}

// NOTE: The TypeScript twin of the backfill in migration `principals_api_keys`: same steps, same
// order, so an account created after the migration gets the handle the backfill would have given
// it. Collision suffixes are `uniqueHandleFor`'s job, because they need the database.
export function handleFromEmail(email: string): string {
  let base = (email.split("@")[0] ?? "").toLowerCase();
  base = base.replace(/[^a-z0-9._-]+/g, "-");
  base = base.replace(/^[^a-z0-9]+/, "");
  base = base.slice(0, HANDLE_MAX_LENGTH);
  if (base === "") base = "user";
  if (base.length < 2) base = `${base}0`;
  return base;
}

// NOTE: Same suffix rule as the migration: "-2", "-3", ... with the base trimmed so the result
// stays within 32 characters. The lookup is case-insensitive like the unique index; a race between
// two sign-ups with the same base is caught by that index (P2002) and surfaces as a conflict. The
// client is a required argument: a default of the app singleton is exactly what would drag config
// into the CLIs.
export async function uniqueHandleFor(
  email: string,
  db: UserLookupClient,
): Promise<string> {
  const base = handleFromEmail(email);
  let candidate = base;
  let n = 1;
  while (await findUserIdByHandle(db, candidate)) {
    n += 1;
    const suffix = `-${n}`;
    candidate = `${base.slice(0, HANDLE_MAX_LENGTH - suffix.length)}${suffix}`;
  }
  return candidate;
}

export function isValidTimezone(timezone: string): boolean {
  if (!timezone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

// NOTE: `en-CA` formats as YYYY-MM-DD, which is the ISO calendar date without dragging in a date
// library. The recurrence work brings `Temporal` later; this is the only date arithmetic here.
export function todayIn(timezone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

// NOTE: fazer-ai/projects#943. The handle a deleted account's tombstone takes (`excluida-<id>`, with a
// suffix when a live account held it first, docs/deletion.md section 8). A screen that writes a
// person as `@handle` writes the tombstone's name instead.
export const ERASED_HANDLE_RE = /^excluida-\d+(-\d+)?$/;

export function isErasedHandle(handle: string): boolean {
  return ERASED_HANDLE_RE.test(handle);
}
