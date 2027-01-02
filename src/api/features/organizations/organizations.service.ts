// NOTE: fazer-ai/projects#649 (docs/organizations.md, sections 8.2 and 8.4). The current organization
// as its members see and manage it: its name and slug, its members and their roles, and the removal
// of a member. One service for REST and MCP. Every read and write runs in the request's organization
// (the principal's), which the row-level policies hold it to; the membership rules themselves
// (the organization's row taken first, the last active owner kept) are `src/shared/organizations.ts`.

import type { OrgRole } from "@/../generated/prisma/client";
import { activitiesLast } from "@/api/features/core/activity/activity.service";
import {
  AVATAR_SELECT,
  avatarUrlOf,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import { defaultOrganizationName } from "@/api/features/organizations/organization-input";
import { takeOwnership } from "@/api/features/plans/organization-limit";
import {
  afterMembershipChange,
  afterOrganizationCommitted,
  afterOrganizationCreated,
  invalidateEntitlements,
} from "@/api/features/plans/plans";
import { takeSeat } from "@/api/features/plans/seats";
import {
  closeUserSocketsIn,
  publishTaskChange,
} from "@/api/features/realtime/realtime.service";
import { cancelReminderJobs } from "@/api/features/tasks/reminders/reminders.schedule";
import { openReviewWhere } from "@/api/features/tasks/reviews/reviews.rules";
import { settleReviews } from "@/api/features/tasks/reviews/reviews.service";
import { withAudiences } from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import { lockPerson } from "@/api/lib/lock-person";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import {
  organizationOfSlugFor,
  organizationsOf,
} from "@/api/lib/request-organization";
import config from "@/config";
import {
  normalizeOrganizationSlug,
  organizationSlugProblem,
} from "@/shared/organization-slugs";
import {
  changeMemberRole,
  createOwnedOrganization,
  InvalidNameError,
  InvalidSlugError,
  isOrganizationAdmin,
  LastOwnerError,
  lockOrganization,
  NotAMemberError,
  organizationRoleOf,
  removeMember,
  reserveOrganizationId,
  withNewOrganizationAddress,
} from "@/shared/organizations";
import { revokeAgentsAccess } from "@/shared/unproven-credentials";

export { ORGANIZATION_NAME_MAX_LENGTH } from "@/shared/text-limits";

export class OrganizationForbiddenError extends Error {
  constructor(readonly reason: "not_admin" | "not_owner") {
    super(reason);
    this.name = "OrganizationForbiddenError";
  }
}

export class MemberNotFoundError extends Error {
  constructor() {
    super("member not found");
    this.name = "MemberNotFoundError";
  }
}

export class OrganizationCreationDisabledError extends Error {
  constructor() {
    super("organization creation is off");
    this.name = "OrganizationCreationDisabledError";
  }
}

export { InvalidNameError, InvalidSlugError, LastOwnerError };

// NOTE: the person behind the credential: an agent acts with its owner's role, as it sees as its owner.
function personOf(principal: Principal): bigint {
  return principal.user.ownerId ?? principal.user.id;
}

async function roleOf(principal: Principal): Promise<OrgRole | null> {
  return organizationRoleOf(prisma, principal.orgId, personOf(principal));
}

export async function getOrganization(principal: Principal) {
  const [organization, role] = await Promise.all([
    prisma.organization.findUniqueOrThrow({
      where: { id: principal.orgId },
      select: { id: true, slug: true, name: true },
    }),
    roleOf(principal),
  ]);
  return {
    id: organization.id.toString(),
    slug: organization.slug,
    name: organization.name,
    role,
  };
}

async function requireAdmin(principal: Principal): Promise<OrgRole> {
  const role = await roleOf(principal);
  if (!isOrganizationAdmin(role))
    throw new OrganizationForbiddenError("not_admin");
  return role as OrgRole;
}

// NOTE: fazer-ai/projects#872 (section 8.2), the Slack model: the old slug is left behind with no
// alias, so it names nothing at once and any organization may take it at once, this one included
// when it moves back. `assert_slug_free` refuses only another organization's current slug, under a
// lock on the slug.
export async function updateOrganization(
  principal: Principal,
  input: { name?: string; slug?: string },
) {
  await requireAdmin(principal);
  const orgId = principal.orgId;
  const slug =
    input.slug === undefined
      ? undefined
      : normalizeOrganizationSlug(input.slug);
  // NOTE: the slug the organization already has is no change, so one stored before the format of
  // #854 can be sent back as it is (a client that sends the whole form); any other is checked here and
  // again against the current one below.
  const slugProblem = slug === undefined ? null : organizationSlugProblem(slug);
  // NOTE: the name as it is stored, trimmed: one of only spaces is no name (Codex r4 on #771).
  if (input.name !== undefined && input.name.trim() === "")
    throw new InvalidNameError();
  try {
    await prisma.$transaction(async (tx) => {
      // NOTE: the role again under the organization's lock, so an admin demoted meanwhile renames
      // nothing.
      await lockOrganization(tx, orgId);
      if (
        !isOrganizationAdmin(
          await organizationRoleOf(tx, orgId, personOf(principal)),
        )
      )
        throw new OrganizationForbiddenError("not_admin");
      const current = await tx.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { slug: true },
      });
      if (slug !== undefined && slug !== current.slug) {
        if (slugProblem) throw new InvalidSlugError(slugProblem);
      }
      await tx.organization.update({
        where: { id: orgId },
        data: {
          ...(input.name === undefined ? {} : { name: input.name.trim() }),
          ...(slug === undefined || slug === current.slug ? {} : { slug }),
        },
      });
    });
  } catch (error) {
    if (isSlugTaken(error)) throw new InvalidSlugError("taken");
    throw error;
  }
  return getOrganization(principal);
}

function isSlugTaken(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) return false;
  const text = String((error as { message?: unknown }).message ?? "");
  const code = (error as { code?: unknown }).code;
  if (text.includes("organization_slug_taken") || text.includes("is taken"))
    return true;
  if (code === "P2002" || code === "23505") return true;
  return isSlugTaken((error as { cause?: unknown }).cause, depth + 1);
}

const MEMBER_USER_SELECT = {
  id: true,
  handle: true,
  name: true,
  email: true,
  deactivatedAt: true,
  ...AVATAR_SELECT,
} as const;

// NOTE: every member with their role and their agents; the e-mail only for an owner or admin, who
// manages the list. Everyone in the organization reads it (section 10).
export async function listMembers(principal: Principal) {
  const role = await roleOf(principal);
  const showEmail = isOrganizationAdmin(role);
  const rows = await prisma.organizationMember.findMany({
    where: { orgId: principal.orgId },
    select: {
      role: true,
      createdAt: true,
      user: {
        select: {
          ...MEMBER_USER_SELECT,
          agents: {
            where: { deactivatedAt: null },
            select: { id: true, handle: true, name: true },
            orderBy: { id: "asc" },
          },
        },
      },
    },
  });
  const order: Record<OrgRole, number> = { owner: 0, admin: 1, member: 2 };
  return rows
    .map((row) => ({
      id: row.user.id.toString(),
      handle: row.user.handle,
      name: row.user.name,
      email: showEmail ? row.user.email : null,
      avatarUrl: avatarUrlOf(row.user),
      owner: ownerOf(row.user),
      deactivated: row.user.deactivatedAt !== null,
      role: row.role,
      joinedAt: row.createdAt.toISOString(),
      agents: row.user.agents.map((agent) => ({
        id: agent.id.toString(),
        handle: agent.handle,
        name: agent.name,
      })),
    }))
    .sort(
      (a, b) =>
        order[a.role] - order[b.role] ||
        (a.name ?? a.handle).localeCompare(b.name ?? b.handle, "pt-BR"),
    );
}

// NOTE: an owner or admin changes roles below owner; making or unmaking an owner is an owner's
// (section 8.2). The last active owner stays one (`changeMemberRole`, under the organization's lock).
// NOTE: both roles are read after the organization's row is locked, which every membership change
// takes first, so a promotion committed meanwhile is the one judged (an admin cannot demote someone
// an owner made an owner a moment before).
export async function updateMemberRole(
  principal: Principal,
  userId: bigint,
  role: OrgRole,
) {
  const planChanged = await prisma.$transaction(async (tx) => {
    await lockOrganization(tx, principal.orgId);
    const actorRole = await organizationRoleOf(
      tx,
      principal.orgId,
      personOf(principal),
    );
    if (!isOrganizationAdmin(actorRole))
      throw new OrganizationForbiddenError("not_admin");
    const current = await organizationRoleOf(tx, principal.orgId, userId);
    if (!current) throw new MemberNotFoundError();
    if ((current === "owner" || role === "owner") && actorRole !== "owner")
      throw new OrganizationForbiddenError("not_owner");
    if (role === "owner" && current !== "owner")
      await takeOwnership(tx, userId, { self: false });
    try {
      await changeMemberRole(tx, principal.orgId, userId, role);
    } catch (error) {
      if (error instanceof NotAMemberError) throw new MemberNotFoundError();
      throw error;
    }
    // NOTE: an owner of the community grant who stops being an owner ends it (fazer-ai/projects#700).
    return afterMembershipChange(tx, principal.orgId, userId);
  });
  if (planChanged) invalidateEntitlements(principal.orgId);
  return (await listMembers(principal)).find((m) => m.id === userId.toString());
}

// NOTE: section 8.4, in one transaction: the membership goes, every key and OAuth grant of the
// person's agents in this organization is revoked, the open review requests they are a party to are
// settled (`ACCESS_LOST`, through `settleReviews`), and their subscriptions and reminders here are
// deleted. Authorship, assignments and comments stay. After the commit, their sockets in this
// organization close. Anyone may leave; removing someone else is an owner's or admin's, and removing
// an owner an owner's; the last active owner can neither leave nor be removed.
export async function removeOrganizationMember(
  principal: Principal,
  userId: bigint,
) {
  const orgId = principal.orgId;
  const self = personOf(principal) === userId;
  // NOTE: the activities the settled reviews record go last in the transaction (`activitiesLast`),
  // and the task changes they make are published once it commits, to the audience they had in it, as
  // `sweepReviews` does (Codex r1 on #771).
  let planChanged = false;
  const changes = await prisma.$transaction((tx) =>
    activitiesLast(tx, async () => {
      // NOTE: the person and their agents first, in id order, the way deactivating an agent holds its
      // row: every credential issuance holds its agent's row `FOR SHARE` (`lockGrant`, `createApiKey`),
      // so one already running commits before the sweep below reads the credentials, and one that
      // starts later waits and then finds the owner gone (Codex r23 and r25 on #771). The person's own
      // row too, which an operator's role change updates before it takes the organization's lock
      // (`updateUserRole`), and which this removal updates (`last_org_id`) after taking it (r25).
      // `NO KEY UPDATE`, so inserts that only reference them are not held.
      await tx.$queryRaw`
        SELECT "id" FROM "users" WHERE "id" = ${userId} OR "owner_id" = ${userId}
        ORDER BY "id" FOR NO KEY UPDATE`;
      await lockOrganization(tx, orgId);
      const actorRole = await organizationRoleOf(
        tx,
        orgId,
        personOf(principal),
      );
      if (!self && !isOrganizationAdmin(actorRole))
        throw new OrganizationForbiddenError("not_admin");
      const current = await organizationRoleOf(tx, orgId, userId);
      if (!current) throw new MemberNotFoundError();
      if (!self && current === "owner" && actorRole !== "owner")
        throw new OrganizationForbiddenError("not_owner");
      try {
        await removeMember(tx, orgId, userId);
      } catch (error) {
        if (error instanceof NotAMemberError) throw new MemberNotFoundError();
        throw error;
      }
      const agentIds = (
        await tx.user.findMany({
          where: { ownerId: userId },
          select: { id: true },
        })
      ).map((a) => a.id);
      await revokeAgentsAccess(tx, agentIds, orgId);
      const parties = [userId, ...agentIds];
      const waits = await tx.taskWait.findMany({
        where: {
          orgId,
          ...openReviewWhere(),
          OR: [
            { approverId: { in: parties } },
            { requestedById: { in: parties } },
          ],
        },
        select: { taskId: true },
      });
      const settled = await withAudiences(
        tx,
        await settleReviews(tx, [...new Set(waits.map((w) => w.taskId))], null),
      );
      await tx.entitySubscription.deleteMany({
        where: { orgId, userId: { in: parties } },
      });
      // NOTE: fazer-ai/projects#684. Theirs and their agents', so none wakes up if they come back.
      await tx.webhook.deleteMany({ where: { orgId, ownerId: userId } });
      const reminders = await tx.reminder.findMany({
        where: { orgId, userId: { in: parties } },
        select: { id: true },
      });
      for (const reminder of reminders)
        await cancelReminderJobs(tx, reminder.id);
      await tx.reminder.deleteMany({
        where: { id: { in: reminders.map((r) => r.id) } },
      });
      // NOTE: where the person's next address with no slug lands, if it was here.
      await tx.user.updateMany({
        where: { id: userId, lastOrgId: orgId },
        data: { lastOrgId: null },
      });
      // NOTE: the grantor of the community grant leaving ends it (fazer-ai/projects#700).
      planChanged = await afterMembershipChange(tx, orgId, userId);
      return settled;
    }),
  );
  if (planChanged) invalidateEntitlements(orgId);
  closeUserSocketsIn(orgId, userId);
  for (const change of changes) publishTaskChange(change);
}

// NOTE: the switcher's list and where an address with no slug lands (section 10). The person's own,
// whatever organization the request names.
export async function myOrganizations(userId: bigint) {
  const [data, user] = await Promise.all([
    organizationsOf(userId),
    prisma.user.findUnique({
      where: { id: userId },
      select: { lastOrgId: true },
    }),
  ]);
  const last = user?.lastOrgId?.toString() ?? null;
  return {
    data,
    lastOrganizationId: data.some((o) => o.id === last) ? last : null,
  };
}

// NOTE: false for an organization the person is not in, which they are told as a 404.
export async function setLastOrganization(
  userId: bigint,
  slug: string,
): Promise<boolean> {
  const organization = await organizationOfSlugFor(
    normalizeOrganizationSlug(slug),
    userId,
  );
  if (!organization) return false;
  await prisma.user.update({
    where: { id: userId },
    data: { lastOrgId: organization.orgId },
  });
  return true;
}

// NOTE: fazer-ai/projects#651, slice S8 (docs/organizations.md, sections 8.1 and 8.2). "New
// organization", from the switcher: in `multi` only, by a signed-in person, who owns it. The address
// is the one they typed, refused when out of format, reserved or held by another organization, or,
// left out, derived from the name with a number after it until one is free. Created in the new
// organization, whose id is reserved first, like the organization a sign-up creates: its row, its
// default workflow and the owner's membership are written under row-level security.
export async function createOrganizationFor(
  userId: bigint,
  input: { name?: string; slug?: string },
) {
  if (config.organizationsMode !== "multi")
    throw new OrganizationCreationDisabledError();
  return withNewOrganizationAddress(
    input,
    defaultOrganizationName(),
    async ({ name, slug }) => {
      const orgId = await reserveOrganizationId(prisma);
      const created = await runInOrganization(orgId, userId, () =>
        prisma.$transaction(async (tx) => {
          await lockPerson(tx, userId);
          await takeOwnership(tx, userId, { self: true });
          const organization = await createOwnedOrganization(tx, {
            orgId,
            ownerId: userId,
            slug,
            name,
            takeSeat: (id) => takeSeat(tx, id),
          });
          await afterOrganizationCreated(tx, orgId, userId);
          return organization;
        }),
      );
      await afterOrganizationCommitted(userId, orgId);
      return {
        id: created.id.toString(),
        slug: created.slug,
        name: created.name,
        role: "owner" as const,
      };
    },
  );
}

// NOTE: fazer-ai/projects#851 (docs/organizations.md, section 8.1). The suggestion after a Cloud sign-up
// (name the organization, change its generated address) is shown once, to its owner, on whichever
// device the page loads first: this spends it, so a second tab, a reload or another browser does not
// show it again. True only for the call that spent it.
export async function claimNamingOffer(principal: Principal): Promise<boolean> {
  const orgId = principal.orgId;
  return prisma.$transaction(async (tx) => {
    const role = await organizationRoleOf(tx, orgId, personOf(principal));
    if (role !== "owner") return false;
    const { count } = await tx.organization.updateMany({
      where: { id: orgId, namingOfferPending: true },
      data: { namingOfferPending: false },
    });
    return count === 1;
  });
}
