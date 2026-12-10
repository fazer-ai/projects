import type { OrgRole } from "@/../generated/prisma/client";
import type { Scope } from "@/api/lib/auth";
import { isOrganizationAdmin } from "@/shared/organizations";

// NOTE: An OAuth grant carries the same three scopes an API key does (docs/principals.md), under
// the same names, so a tool's `scope` means one thing whichever credential reached it.
export const OAUTH_SCOPES = [
  "read",
  "write",
  "admin",
] as const satisfies readonly Scope[];

export function isOAuthScope(value: string): value is Scope {
  return (OAUTH_SCOPES as readonly string[]).includes(value);
}

// NOTE: The most the person behind the agent can grant: `admin` only for an owner or admin of the
// grant's organization (fazer-ai/projects#646), exactly as for a key. A client asks for scopes, the
// person approves them, and this caps both.
export function grantableScopesFor(ownerOrgRole: OrgRole | null): Scope[] {
  return isOrganizationAdmin(ownerOrgRole)
    ? ["read", "write", "admin"]
    : ["read", "write"];
}

// NOTE: An empty request means "whatever I may have", which is what clients that send no `scope`
// expect (Claude Code reads `scopes_supported` and may still send none).
export function grantableScopes(
  requested: string[],
  ownerOrgRole: OrgRole | null,
): Scope[] {
  const allowed = grantableScopesFor(ownerOrgRole);
  if (requested.length === 0) return allowed;
  return allowed.filter((scope) => requested.includes(scope));
}

// NOTE: Scopes the person has to tick on the consent screen to grant, even when the client asked for
// them (fazer-ai/projects#192, ported from fazer-ai/bunfire#266). Claude Code sends no `scope` and
// has no option to send one, which asks for everything the role allows, so without this every
// ADMIN who connected it for day-to-day work would hand it `admin` with no way to decline, and get
// a grant that ends after seven days.
export const OPT_IN_SCOPES: readonly Scope[] = ["admin"];

export function isOptInScope(scope: string): boolean {
  return (OPT_IN_SCOPES as readonly string[]).includes(scope);
}

// NOTE: What an approval grants out of a parked request: everything that is not opt-in, plus the
// opt-in scopes the person ticked. Filtered from the STORED request, so the consent body can drop an
// opt-in scope but never add one the client did not ask for (or the role cannot have).
export function consentedScopes(
  requested: readonly Scope[],
  optIn: readonly string[],
): Scope[] {
  return requested.filter(
    (scope) => !isOptInScope(scope) || optIn.includes(scope),
  );
}

// NOTE: What a remembered approval has to cover for /authorize to skip the consent screen (a trusted
// client only, see the controller), and what the code then carries. An EXPLICIT request (`scope`
// sent) is covered only when every scope it asks for was approved, so asking for `admin` by name
// after declining it shows the screen again. An IMPLICIT one (no `scope`, "whatever I may have")
// does not need the opt-in scopes covered and gets the ones that were approved: the person already
// answered "admin or not" for this client, and a declined `admin` would otherwise put the screen
// back in front of every login of a client that cannot ask for less. Null when not covered.
export function coveredByApproval(
  approved: readonly Scope[],
  scopes: Scope[],
  implicit: boolean,
): Scope[] | null {
  const required = implicit
    ? scopes.filter((scope) => !isOptInScope(scope))
    : scopes;
  if (!required.every((scope) => approved.includes(scope))) return null;
  return implicit ? scopes.filter((scope) => approved.includes(scope)) : scopes;
}

export function parseScopeParam(raw: string | undefined): string[] {
  return (raw ?? "").split(/\s+/).filter(Boolean);
}
