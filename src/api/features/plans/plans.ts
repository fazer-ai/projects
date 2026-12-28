import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

// The plan module with no plans (fazer-ai/projects#694, docs/saas.md, section 2): the self-hosted
// editions' `plans.ts` (a variant pair, docs/editions.md 4.2: the derivation writes this file's content
// at `plans.ts` in Free and Pro), and what the master's `plans.ts` delegates to with `PLANS_ENABLED`
// off. Every limit is the installation's own configuration (`limits.settings.ts`).
//
// Import it only through `plans.ts`: this path does not exist in the derived trees.

export interface Entitlements {
  // NOTE: null: no plans (self-hosted, or the master with `PLANS_ENABLED` off).
  plan: "free" | "pro" | null;
  source: "none" | "stripe" | "community" | "override";
  // NOTE: owners, admins and members; null is unlimited.
  seats: number | null;
  // NOTE: the organization's attachments in the bucket; null is no ceiling.
  storageBytes: bigint | null;
  // NOTE: one file.
  fileBytes: bigint;
  agentsPerPerson: number;
  // NOTE: the organization's request budget (docs/saas.md, section 4); null is none.
  requestsPerMinutePerPerson: number | null;
  readOnly: boolean;
}

// NOTE: the client a caller already inside a transaction passes (the seat check, under the
// organization's lock), so the plan is read in that transaction.
export type EntitlementsClient = Pick<
  TransactionClient,
  "orgBilling" | "organizationMember"
>;

export async function selfHostedEntitlements(
  _orgId: bigint,
  _db?: EntitlementsClient,
): Promise<Entitlements> {
  return {
    plan: null,
    source: "none",
    seats: null,
    storageBytes: config.limits.orgStorageBytes,
    fileBytes: BigInt(config.attachments?.maxBytes ?? 0),
    agentsPerPerson: config.limits.agentsPerPerson,
    requestsPerMinutePerPerson: config.limits.agentRequestsPerMinPerPerson,
    readOnly: false,
  };
}

export const entitlementsOf = selfHostedEntitlements;

// NOTE: a membership change (a role changed, a member removed) that may end the organization's
// community grant (fazer-ai/projects#700). There are no grants without plans, so nothing to settle.
export async function afterMembershipChange(
  _tx: TransactionClient,
  _orgId: bigint,
  _userId: bigint,
): Promise<boolean> {
  return false;
}

// NOTE: an organization just created (fazer-ai/projects#855). There are no grants without plans.
export async function afterOrganizationCreated(
  _tx: TransactionClient,
  _orgId: bigint,
  _ownerId: bigint,
): Promise<boolean> {
  return false;
}

export async function afterOrganizationCommitted(
  _ownerId: bigint,
  _orgId: bigint,
): Promise<void> {}

// NOTE: nothing is cached without plans; shared code that changed what the plans read calls it all
// the same.
export function invalidateEntitlements(_orgId?: bigint): void {}

// NOTE: without plans only `AGENT_REQUESTS_PER_MIN_PER_PERSON` sets a request budget (#804).
export function requestBudgetConfigured(): boolean {
  return config.limits.agentRequestsPerMinPerPerson !== null;
}

// NOTE: without plans a person may own any number of organizations (fazer-ai/projects#859).
export function defaultOrganizationLimit(): number | null {
  return null;
}
