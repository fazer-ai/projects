// NOTE: The pure half of the project rules: ordering, membership arithmetic and the admin test.
// Nothing here touches the database, so each rule is testable on its own and the service reads as
// "lock, look up, apply these, write".

import type { Scope } from "@/api/lib/auth";

// NOTE: Manual order among siblings moves in steps of 1024, so a later "put this between those
// two" has room without touching anyone else; a move reindexes the new siblings with the same step.
export const SORT_STEP = 1024;

export const COLOR_PATTERN = "^#[0-9a-fA-F]{6}$";

export function nextSortOrder(lastSibling: number | null): number {
  return (lastSibling ?? 0) + SORT_STEP;
}

export function sortOrderAt(index: number): number {
  return (index + 1) * SORT_STEP;
}

// NOTE: The tie-break order every sibling listing uses: `sortOrder`, then `title`, then `id`. This
// USED to be a JS comparator applied to a set of rows locked by `id` (Postgres computes an
// `ORDER BY ... FOR UPDATE`'s ordering from the snapshot BEFORE waiting on any row lock, so a
// concurrent writer that changes a waited-on row's `sortOrder` mid-wait leaves the returned VALUES
// current but the ROW ORDER stale). That comparator used `String.prototype.localeCompare`, which is
// NOT the database's own title collation and measurably disagrees with it (on this project's own
// `en_US.utf8` database, PostgreSQL orders "Zebra" before "apple", `localeCompare` the other way),
// so a reindex sorted in JS could permanently reverse two titles a listing had shown in agreement.
// The service now locks by `id` and then re-reads the same, now-locked rows with a second, UNLOCKED
// query ordered by PostgreSQL itself (`ORDER BY "sort_order" ASC, "title" ASC, "id" ASC`, no
// `FOR UPDATE`), which is safe because nothing else can still be writing them, and agrees with
// every listing by construction instead of by a JS reimplementation of the database's collation.

// NOTE: The new order of the target parent's children with `movedId` placed before `beforeId`, or
// last when there is none. `null` when `beforeId` is not one of the siblings (or is the project
// itself): the caller asked for a position that does not exist, which is a 422, not "the end".
export function planSiblingOrder(
  siblingIds: readonly bigint[],
  movedId: bigint,
  beforeId: bigint | null,
): bigint[] | null {
  const others = siblingIds.filter((id) => id !== movedId);
  if (beforeId === null) return [...others, movedId];
  const at = others.indexOf(beforeId);
  if (at === -1) return null;
  return [...others.slice(0, at), movedId, ...others.slice(at)];
}

export class MembersConflictError extends Error {
  constructor() {
    super(
      "memberIds replaces the list and cannot be combined with addMemberIds or removeMemberIds, and one user cannot be both added and removed",
    );
    this.name = "MembersConflictError";
  }
}

export interface MemberChange {
  next: bigint[];
  added: bigint[];
  removed: bigint[];
}

// NOTE: `memberIds` replaces the set; `addMemberIds`/`removeMemberIds` edit it. Mixing the two
// forms has no single reading, so it is refused rather than guessed. `enroll` is the author of a
// change to private, who is always a member afterwards, whatever else the patch says.
export function resolveMembers(input: {
  current: readonly bigint[];
  memberIds?: readonly bigint[];
  addMemberIds?: readonly bigint[];
  removeMemberIds?: readonly bigint[];
  enroll?: bigint | null;
}): MemberChange {
  const adding = input.addMemberIds ?? [];
  const removing = input.removeMemberIds ?? [];
  if (input.memberIds && (adding.length > 0 || removing.length > 0)) {
    throw new MembersConflictError();
  }
  if (adding.some((id) => removing.includes(id))) {
    throw new MembersConflictError();
  }
  const current = new Set(input.current);
  const next = new Set(input.memberIds ?? input.current);
  for (const id of adding) next.add(id);
  for (const id of removing) next.delete(id);
  if (input.enroll !== undefined && input.enroll !== null) {
    next.add(input.enroll);
  }
  const sorted = [...next].sort(compareIds);
  return {
    next: sorted,
    added: sorted.filter((id) => !current.has(id)),
    removed: [...current].filter((id) => !next.has(id)).sort(compareIds),
  };
}

function compareIds(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeColor(value: string): string {
  return value.toLowerCase();
}

// NOTE: "admin" for projects is the admin SCOPE of the credential, not the role of the person. A
// browser session of an ADMIN holds it; an ADMIN's key holds it only if it declares it. Someone who
// mints a narrower key for an agent session gets a narrower view, which is the point of minting it.
export function isProjectAdmin(scopes: readonly Scope[]): boolean {
  return scopes.includes("admin");
}
