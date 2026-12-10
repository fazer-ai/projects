import { AsyncLocalStorage } from "node:async_hooks";

// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.3). The organization and the person
// a unit of work acts for, which the Prisma client sets transaction-local before every statement
// (`app.org_id`, `app.user_id`) so the row-level security policies admit that organization's rows
// and nothing else.
//
// A request gets a holder of its own at its very start (`beginRequestContext`, an `onRequest` hook)
// and the principal's resolution fills it in; everything that request awaits sees the same holder,
// and a concurrent request has its own. A job or the dispatcher runs its work for one row inside
// `runInOrganization`. With no organization set, nothing is set on the connection, and the policies
// return nothing: a path that forgot its organization fails loudly instead of reading everything.
export type OrgContext = { orgId: bigint | null; userId: bigint | null };

const storage = new AsyncLocalStorage<OrgContext>();

export function currentOrgContext(): OrgContext | undefined {
  return storage.getStore();
}

export function beginRequestContext(): void {
  storage.enterWith({ orgId: null, userId: null });
}

// NOTE: names the organization (and the person, when there is one) for the rest of the current unit
// of work. Inside a request, it fills the request's holder, so whatever the request does after the
// principal resolves acts in its organization.
export function setOrganization(orgId: bigint, userId: bigint | null): void {
  const holder = storage.getStore();
  if (holder) {
    holder.orgId = orgId;
    holder.userId = userId;
    return;
  }
  storage.enterWith({ orgId, userId });
}

export function runInOrganization<T>(
  orgId: bigint,
  userId: bigint | null,
  fn: () => T,
): T {
  return storage.run({ orgId, userId }, fn);
}

// NOTE: work that must see no organization even when the caller had one (a sweep started from a
// request), so its reads go through the system client deliberately or fail closed.
export function runWithoutOrganization<T>(fn: () => T): T {
  return storage.run({ orgId: null, userId: null }, fn);
}
