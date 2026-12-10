import type { StatusCategory } from "@/../generated/prisma/client";

// NOTE: The categories that close a task. DONE is "completed" (it carries `doneAt`); CANCELED
// closes it without completing it. A task in either is not open (see `openTaskWhere`). Neither can
// be the default, which is where a new task lands and where a reopened one goes back to.
export const CLOSING: readonly StatusCategory[] = ["DONE", "CANCELED"];

export interface StatusEntry {
  id?: bigint;
  name: string;
  category: StatusCategory;
  color?: string | null;
  isDefault?: boolean;
  externalId?: string | null;
}

export type StatusListProblem =
  | "duplicate_id"
  | "duplicate_external_id"
  | "no_default"
  | "multiple_defaults"
  | "default_closed"
  | "no_done";

// NOTE: The rules a replacement list must satisfy on its own, before it is compared with what is
// in the database: exactly one default, an open one, and at least one DONE status for `complete`.
export function statusListProblem(
  entries: readonly StatusEntry[],
): StatusListProblem | null {
  const seen = new Set<bigint>();
  for (const entry of entries) {
    if (entry.id === undefined) continue;
    if (seen.has(entry.id)) return "duplicate_id";
    seen.add(entry.id);
  }
  // NOTE: `externalId` is a plain unique index in the database (see the two-phase clear in
  // `replaceStatuses`), so two entries naming the same non-null value would never both survive the
  // write: refused here, before anything is touched, instead of surfacing as a raw P2002 500.
  const seenExternalIds = new Set<string>();
  for (const entry of entries) {
    if (entry.externalId === undefined || entry.externalId === null) continue;
    if (seenExternalIds.has(entry.externalId)) return "duplicate_external_id";
    seenExternalIds.add(entry.externalId);
  }
  const defaults = entries.filter((entry) => entry.isDefault === true);
  if (defaults.length === 0) return "no_default";
  if (defaults.length > 1) return "multiple_defaults";
  if (CLOSING.includes((defaults[0] as StatusEntry).category)) {
    return "default_closed";
  }
  if (!entries.some((entry) => entry.category === "DONE")) return "no_done";
  return null;
}
