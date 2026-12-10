import type { OrgRole } from "@/../generated/prisma/client";
import { RequestOrganizationError } from "@/api/lib/errors";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import { parseId } from "@/shared/ids";
import { normalizeOrganizationSlug } from "@/shared/organization-slugs";
import {
  DEFAULT_ORGANIZATION_ID,
  organizationRoleOf,
} from "@/shared/organizations";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 2.4). The organization a browser session
// acts in: the `X-Organization` header the page sends on every call, or the `org` parameter of what
// the browser loads by itself (an image, a download, the socket). A key and an OAuth token carry
// their own and never read either.
export const ORGANIZATION_HEADER = "x-organization";
export const ORGANIZATION_PARAM = "org";
// NOTE: fazer-ai/projects#851 (docs/organizations.md, section 2.4). A slug an organization leaves is
// free for another at once, so a page mounted in one organization could find its slug naming another
// by its next request. The page sends which organization it holds with the slug it sends
// (`<slug>:<id>`, the header, or `org_id` beside `org`), and a slug that names another organization by
// now is refused as moved instead of acting there (Codex r1 on #864). Paired with the slug, so a call
// that names another organization on purpose (`X-Organization` set by its caller) is not refused.
export const ORGANIZATION_ID_HEADER = "x-organization-id";
export const ORGANIZATION_ID_PARAM = "org_id";

export type RequestOrganization = {
  orgId: bigint;
  slug: string;
  role: OrgRole;
};

// NOTE: the names the request gives its organization, header and parameter, normalized, without
// repeats: none, one, or two, which `requestedOrganization` settles.
export function requestedOrganizationSlugs(request: Request): string[] {
  const header = request.headers.get(ORGANIZATION_HEADER);
  const param = new URL(request.url).searchParams.get(ORGANIZATION_PARAM);
  const names = [
    header ? normalizeOrganizationSlug(header) : "",
    param ? normalizeOrganizationSlug(param) : "",
  ].filter((name) => name !== "");
  return [...new Set(names)];
}

export type RequestedOrganization =
  | { kind: "none" }
  | { kind: "found"; organization: RequestOrganization }
  | { kind: "not_found" }
  | { kind: "mismatch" }
  | { kind: "moved" }
  | { kind: "outdated" };

function organizationIdOf(value: string | null): bigint | null {
  return value ? parseId(value) : null;
}

// NOTE: the organization the page holds for each slug it sends: the header's `<slug>:<id>` and
// `org_id` for `org`. Keyed by the slug, so a call whose `X-Organization` names another organization
// on purpose finds no pin for it.
export function expectedOrganizationIds(request: Request): Map<string, bigint> {
  const expected = new Map<string, bigint>();
  const pinned = request.headers.get(ORGANIZATION_ID_HEADER);
  const at = pinned ? pinned.lastIndexOf(":") : -1;
  if (pinned && at !== -1) {
    const id = organizationIdOf(pinned.slice(at + 1));
    const slug = normalizeOrganizationSlug(pinned.slice(0, at));
    if (id !== null && slug !== "") expected.set(slug, id);
  }
  const params = new URL(request.url).searchParams;
  const param = params.get(ORGANIZATION_PARAM);
  const paramId = organizationIdOf(params.get(ORGANIZATION_ID_PARAM));
  if (param && paramId !== null) {
    const slug = normalizeOrganizationSlug(param);
    if (slug !== "" && !expected.has(slug)) expected.set(slug, paramId);
  }
  return expected;
}

// NOTE: the organization the request names, read as the person. Two names that are not one
// organization the person is in are a mismatch.
export async function requestedOrganization(
  request: Request,
  userId: bigint,
): Promise<RequestedOrganization> {
  const names = requestedOrganizationSlugs(request);
  if (names.length === 0) return { kind: "none" };
  const resolved = await Promise.all(
    names.map((name) => organizationOfSlugFor(name, userId)),
  );
  const expected = expectedOrganizationIds(request);
  // NOTE: a page from before the pin sends `X-Organization` alone, and its slug may name another
  // organization by now with nothing to tell it: it is refused, and reloads into a release that pins
  // (Codex r2 and r3 on #864). This release sends the header always, `<slug>:` before it knows.
  if (
    request.headers.get(ORGANIZATION_HEADER) !== null &&
    request.headers.get(ORGANIZATION_ID_HEADER) === null
  )
    return { kind: "outdated" };
  // NOTE: a slug that names another organization than the one the page holds, or none, is that one's
  // old address (fazer-ai/projects#872: it left it, and another organization may have taken it):
  // moved while the person is still in the held organization, so the page keeps its offline copy
  // (Codex r2 on #864), and lost once they are not, so the page drops it (Codex r9 on #864).
  const verdicts = await Promise.all(
    names.map(async (name, i): Promise<"held" | "moved" | "lost"> => {
      const id = expected.get(name);
      const organization = resolved[i];
      if (id === undefined || organization?.orgId === id) return "held";
      return (await holdsOrganization(userId, id)) ? "moved" : "lost";
    }),
  );
  if (verdicts.includes("lost")) return { kind: "not_found" };
  if (verdicts.includes("moved")) return { kind: "moved" };
  const [first, second] = resolved;
  if (names.length === 1)
    return first
      ? { kind: "found", organization: first }
      : { kind: "not_found" };
  if (first && second && first.orgId === second.orgId)
    return { kind: "found", organization: first };
  if (!first && !second) return { kind: "not_found" };
  return { kind: "mismatch" };
}

// NOTE: an organization by its current slug, read as the person: their own memberships
// and the organizations they are in are what the row-level policies admit before the request has an
// organization (the context names organization 1 and the person, section 7.2). Null when no such
// organization, a deleted one, or one the person is not a member of. A slug the organization left
// names nothing (fazer-ai/projects#872, docs/organizations.md, section 8.2): no alias is read.
export async function organizationOfSlugFor(
  slug: string,
  userId: bigint,
): Promise<RequestOrganization | null> {
  return runInOrganization(DEFAULT_ORGANIZATION_ID, userId, async () => {
    const organization = await prisma.organization.findFirst({
      where: { deletedAt: null, slug },
      select: { id: true, slug: true },
    });
    if (!organization) return null;
    const role = await organizationRoleOf(prisma, organization.id, userId);
    return role
      ? { orgId: organization.id, slug: organization.slug, role }
      : null;
  });
}

// NOTE: fazer-ai/projects#851. Whether the person is still a member of an organization that was not
// deleted, read as the person like `organizationOfSlugFor`.
export async function holdsOrganization(
  userId: bigint,
  orgId: bigint,
): Promise<boolean> {
  return runInOrganization(DEFAULT_ORGANIZATION_ID, userId, async () => {
    const organization = await prisma.organization.findFirst({
      where: { id: orgId, deletedAt: null },
      select: { id: true },
    });
    return (
      organization !== null &&
      (await organizationRoleOf(prisma, orgId, userId)) !== null
    );
  });
}

// NOTE: the default organization as the person sees it: the fallback for a request that names none,
// which is a tab from before the slug routes and could only have been showing organization 1.
export async function defaultOrganizationFor(
  userId: bigint,
): Promise<RequestOrganization | null> {
  return runInOrganization(DEFAULT_ORGANIZATION_ID, userId, async () => {
    const role = await organizationRoleOf(
      prisma,
      DEFAULT_ORGANIZATION_ID,
      userId,
    );
    if (!role) return null;
    const organization = await prisma.organization.findUnique({
      where: { id: DEFAULT_ORGANIZATION_ID },
      select: { slug: true, deletedAt: true },
    });
    if (!organization || organization.deletedAt) return null;
    return { orgId: DEFAULT_ORGANIZATION_ID, slug: organization.slug, role };
  });
}

// NOTE: the session's organization for this request, or the refusal (section 2.4): the one it names
// when the person is a member, organization 1 when it names none and the person is in it.
export async function resolveSessionOrganization(
  request: Request,
  userId: bigint,
): Promise<RequestOrganization> {
  const named = await requestedOrganization(request, userId);
  if (named.kind === "mismatch")
    throw new RequestOrganizationError(400, "organization_mismatch");
  if (named.kind === "moved")
    throw new RequestOrganizationError(409, "organization_moved");
  if (named.kind === "outdated")
    throw new RequestOrganizationError(409, "page_outdated");
  if (named.kind === "not_found")
    throw new RequestOrganizationError(404, "organization_not_found");
  if (named.kind === "found") return named.organization;
  const fallback = await defaultOrganizationFor(userId);
  if (!fallback)
    throw new RequestOrganizationError(409, "organization_required");
  return fallback;
}

export type OrganizationSummary = {
  id: string;
  slug: string;
  name: string;
  role: OrgRole;
  // NOTE: fazer-ai/projects#887. Suspended by the instance operator: the switcher marks it, and its
  // pages show the suspension notice. Never the reason, which is the operator's.
  suspended: boolean;
};

// NOTE: every organization the person is in, with their role there: the switcher, and how the page
// maps an organization's id (what its offline data is kept under) to its current slug. Read as the
// person, whose own memberships the policies admit in any organization.
export async function organizationsOf(
  userId: bigint,
): Promise<OrganizationSummary[]> {
  return runInOrganization(DEFAULT_ORGANIZATION_ID, userId, async () => {
    const rows = await prisma.organizationMember.findMany({
      where: { userId, organization: { deletedAt: null } },
      select: {
        role: true,
        organization: {
          select: { id: true, slug: true, name: true, suspendedAt: true },
        },
      },
      orderBy: [{ organization: { name: "asc" } }, { orgId: "asc" }],
    });
    return rows.map((row) => ({
      id: row.organization.id.toString(),
      slug: row.organization.slug,
      name: row.organization.name,
      role: row.role,
      suspended: row.organization.suspendedAt !== null,
    }));
  });
}
