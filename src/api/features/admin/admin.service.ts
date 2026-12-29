import { Prisma } from "@/../generated/prisma/client";
import {
  type ActivationClient,
  activatePendingAccount,
} from "@/api/features/auth/auth.service";
import {
  AVATAR_SELECT,
  avatarUrlOf,
} from "@/api/features/core/principals/avatar";
import { anotherOperatorStays } from "@/api/features/deletion/account-deletion.service";
import { setOrganizationLimit } from "@/api/features/plans/organization-limit";
import { defaultOrganizationLimit } from "@/api/features/plans/plans";
import { takeSeat } from "@/api/features/plans/seats";
import { instanceTransaction } from "@/api/lib/cross-org";
import { offsetPage, readPageSize } from "@/api/lib/offset-page";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import {
  changeMemberRole,
  DEFAULT_ORGANIZATION_ID,
  organizationRoleOf,
  promoteInDefaultOrganization,
} from "@/shared/organizations";
import { ADMIN_USERS_PAGE_SIZE } from "@/shared/page-limits";
import { escapeLikePattern } from "@/shared/user-lookup";

// NOTE: This surface manages HUMAN accounts (roles, the users table of the admin page). Agents
// have no email, cannot log in and are managed under /api/v1/admin/agents, so they are filtered
// out of every query here; promoting one through `updateUserRole` would hand its keys the `admin`
// scope by a side door.
const HUMANS = { kind: "HUMAN" as const };

const ADMIN_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  createdAt: true,
  lastLoginAt: true,
  // NOTE: fazer-ai/projects#274. A deactivated person is listed like anyone else; the row says so.
  deactivatedAt: true,
  // NOTE: fazer-ai/projects#1032. Read only to say `pending` (docs/auth.md, "Account verification").
  emailVerifiedAt: true,
  // NOTE: fazer-ai/projects#859. The operator's exception; null is the default (`getAdminStats`).
  organizationLimit: true,
  ...AVATAR_SELECT,
} as const;

// NOTE: `kind` and the picture column are read only to derive `avatarUrl`; the rows keep the shape
// the admin page already consumed. The list is humans only, so `owner` (an agent's) is dropped.
function serializeAdminUser({
  kind,
  googlePictureUrl,
  photoId,
  owner: _owner,
  emailVerifiedAt,
  ...user
}: Prisma.UserGetPayload<{ select: typeof ADMIN_USER_SELECT }>) {
  return {
    ...user,
    pending: emailVerifiedAt === null,
    avatarUrl: avatarUrlOf({ kind, googlePictureUrl, photoId }),
  };
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account: a password
// sign-up with ACCOUNT_VERIFICATION=admin, the row alone, which signs in nowhere until it is verified.
const PENDING = { ...HUMANS, emailVerifiedAt: null };

// NOTE: the people of the instance, newest first, by page number (`page` and `pageSize` in, `total`,
// `page`, `pageSize` and `totalPages` out, docs/pagination.md), `search` matching the e-mail in any case.
export async function getUsers(
  options: {
    page?: number;
    pageSize?: number;
    search?: string;
    // NOTE: fazer-ai/projects#1032. Only the pending accounts, the ones waiting for verification.
    pending?: boolean;
  } = {},
) {
  // NOTE: `contains` is ILIKE with no ESCAPE clause, so the search term's `%` and `_` would be
  // wildcards; see `escapeLikePattern`.
  const term = options.search?.trim();
  const where: Prisma.UserWhereInput = {
    ...(options.pending ? PENDING : HUMANS),
    ...(term
      ? {
          email: {
            contains: escapeLikePattern(term),
            mode: "insensitive" as const,
          },
        }
      : {}),
  };
  const pageSize = readPageSize(options.pageSize, ADMIN_USERS_PAGE_SIZE);
  // NOTE: fazer-ai/projects#957 (docs/pagination.md). The count and the page from one snapshot, so the
  // page chosen from the count is the one read.
  const page = await prisma.$transaction(
    (tx) =>
      offsetPage({
        page: options.page,
        pageSize,
        count: () => tx.user.count({ where }),
        read: (window) =>
          tx.user.findMany({
            where,
            select: ADMIN_USER_SELECT,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            ...window,
          }),
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );

  return {
    users: page.items.map(serializeAdminUser),
    total: page.total,
    page: page.page,
    pageSize: page.pageSize,
    totalPages: page.totalPages,
  };
}

// NOTE: fazer-ai/projects#1032. The count behind the mark on the Admin's Users link and the sidebar's
// Admin item: the accounts waiting for an administrator.
export async function countPendingUsers(): Promise<number> {
  return prisma.user.count({ where: PENDING });
}

export class PendingAccountError extends Error {
  constructor(readonly reason: "not-found" | "not-pending") {
    super(reason);
    this.name = "PendingAccountError";
  }
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). An administrator verifies a pending
// account: it is born now, with its default agent and membership, and signs in with the password chosen
// at its sign-up. A seat rule that refuses the membership (#695) is the same 409 as a promotion's.
// NOTE: fazer-ai/projects#1053. `client` is the MCP's idempotency ledger, whose transaction (of the system
// client) the verification commits in, with the answer a replay gives.
export async function verifyPendingUser(
  userId: bigint,
  client?: ActivationClient,
) {
  const db = client?.tx ?? prisma;
  const row = await db.user.findFirst({
    where: { id: userId, ...HUMANS },
    select: { passwordHash: true },
  });
  if (!row) throw new PendingAccountError("not-found");
  // NOTE: a verified row (or one verified meanwhile) fails the compare-and-swap: not pending.
  const activated = await activatePendingAccount(
    {
      userId,
      expectedHash: row.passwordHash,
      passwordHash: "pending",
    },
    client,
  );
  if (!activated) throw new PendingAccountError("not-pending");
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: ADMIN_USER_SELECT,
  });
  return serializeAdminUser(user);
}

// NOTE: fazer-ai/projects#1032. An administrator refuses a pending account: its row goes, and nothing else
// existed. Only while it is pending, so a verification landing first wins and this is a 409.
export async function rejectPendingUser(
  userId: bigint,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const db = tx ?? prisma;
  const { count } = await db.user.deleteMany({
    where: { id: userId, ...PENDING },
  });
  if (count === 1) return;
  const exists = await db.user.count({ where: { id: userId, ...HUMANS } });
  throw new PendingAccountError(exists ? "not-pending" : "not-found");
}

export async function getAdminStats() {
  const [totalUsers, adminCount] = await Promise.all([
    prisma.user.count({ where: HUMANS }),
    prisma.user.count({ where: { ...HUMANS, role: "ADMIN" } }),
  ]);

  // NOTE: fazer-ai/projects#859. How many organizations a person with no exception may own; null when there
  // is no limit, and then the screen offers no exception.
  return {
    totalUsers,
    adminCount,
    organizationLimit: defaultOrganizationLimit(),
  };
}

// NOTE: `ORGANIZATIONS_MODE=single` (fazer-ai/projects#646): the instance role and the role in
// organization 1 move together, since `admin` inside the organization now comes from the latter
// and this screen is the only way to change it until Settings → Organization (S6). Promoting makes
// an admin of the organization, as `bun set-admin` does; demoting makes a member, refused with
// `LastOwnerError` for its last active owner. Both in one transaction, so a refusal changes neither.
// NOTE: fazer-ai/projects#1032. A pending account (docs/auth.md, "Account verification") has no membership
// to promote: it is verified first, here or by `bun set-admin`, which makes it an administrator at once.
// NOTE: `pending` is an account waiting for verification (it has a Verify action). `unproven-password` is a
// verified account whose password an invite's link set with no code (fazer-ai/projects#1053): there is
// nothing to verify, its owner proves the address, so the two are told apart in the refusal.
export class UnprovenAddressError extends Error {
  constructor(readonly reason: "pending" | "unproven-password") {
    super("the account's address was never proven");
    this.name = "UnprovenAddressError";
  }
}

// NOTE: fazer-ai/projects#1588. Nobody would be left to run the instance: every other administrator is
// deactivated or has the deletion of their account scheduled.
export class LastOperatorError extends Error {
  constructor() {
    super("no administrator would be left to run the instance");
    this.name = "LastOperatorError";
  }
}

export async function updateUserRole(userId: bigint, role: "USER" | "ADMIN") {
  // NOTE: the instance's transaction, since only it sees whose account deletion is scheduled.
  const user = await instanceTransaction(async (tx) => {
    if (role === "ADMIN") {
      // NOTE: under the row's lock, which a verification's update waits for. A password an invite's link
      // set with no code proves no mailbox either (fazer-ai/projects#1053): the role waits for the owner's
      // proof (Google, a mailed code, a reset), or for `bun set-admin`.
      const [row] = await tx.$queryRaw<
        { pending: boolean; unproven: boolean }[]
      >`
        SELECT email_verified_at IS NULL AS pending, password_unproven AS unproven
        FROM users WHERE id = ${userId} FOR UPDATE`;
      if (row?.pending) throw new UnprovenAddressError("pending");
      if (row?.unproven) throw new UnprovenAddressError("unproven-password");
    }
    // NOTE: under the row's lock, so a role given meanwhile is not taken away unjudged.
    const endsAnOperator =
      role === "USER" &&
      (
        await tx.$queryRaw<{ role: string }[]>`
          SELECT role FROM users WHERE id = ${userId} FOR NO KEY UPDATE`
      )[0]?.role === "ADMIN";
    // NOTE: fazer-ai/projects#651. In `multi` the instance role is the operator's alone and moves no
    // role in any organization (docs/organizations.md, section 2.3): each organization's own screen
    // does that.
    const multi = config.organizationsMode === "multi";
    const updated = await tx.user.update({
      where: { id: userId, ...HUMANS },
      data: { role },
      select: ADMIN_USER_SELECT,
    });
    if (!multi) await moveDefaultOrganizationRole(tx, userId, role);
    // NOTE: after every row lock above, the order the scheduling of an account's deletion takes them in.
    if (endsAnOperator && !(await anotherOperatorStays(tx, userId)))
      throw new LastOperatorError();
    return updated;
  });
  return serializeAdminUser(user);
}

async function moveDefaultOrganizationRole(
  tx: TransactionClient,
  userId: bigint,
  role: "USER" | "ADMIN",
) {
  if (role === "ADMIN") {
    // NOTE: a promotion that adds the person takes a seat (fazer-ai/projects#695); `bun set-admin`
    // is the operator's way past a full plan.
    await promoteInDefaultOrganization(tx, userId, {
      takeSeat: (orgId) => takeSeat(tx, orgId),
    });
  } else {
    const current = await organizationRoleOf(
      tx,
      DEFAULT_ORGANIZATION_ID,
      userId,
    );
    if (current !== null && current !== "member") {
      await changeMemberRole(tx, DEFAULT_ORGANIZATION_ID, userId, "member");
    }
  }
}

// NOTE: fazer-ai/projects#694. The instance's limits as the operator reads them on the Admin page:
// the ceiling of an organization's storage and the agents a person may own, with the variable that
// sets each one, and the bytes the whole instance holds in the bucket. Read only: both limits are set
// by the environment, like DATABASE_POOL_MAX.
// NOTE: fazer-ai/projects#818. No list per organization: it grew with every organization of a `multi`
// instance, an organization's usage belongs to its own settings, and an operator's view per
// organization is the console's (#703). In `single` the total is organization 1's usage. It is one
// aggregate through the instance's own client (`instanceTransaction`), since the operator's session
// acts in one organization and row-level security would sum only that one.
export async function getInstanceLimits() {
  const stored = await instanceTransaction((tx) =>
    // NOTE: every organization, a deleted one too: its files stay in the bucket for the 30 days of
    // export (docs/organizations.md), and the total is what the bucket holds.
    tx.organization.aggregate({ _sum: { storageBytes: true } }),
  );
  return {
    attachmentsConfigured: config.attachments !== null,
    // NOTE: fazer-ai/projects#861. The terms of use and privacy policy links, read only.
    legal: {
      terms: { variable: "TERMS_URL" as const, url: config.legal.termsUrl },
      privacy: {
        variable: "PRIVACY_URL" as const,
        url: config.legal.privacyUrl,
      },
    },
    agentsPerPerson: {
      variable: "AGENTS_PER_PERSON_MAX" as const,
      value: config.limits.agentsPerPerson,
    },
    // NOTE: fazer-ai/projects#804. Requests per minute the keys and OAuth tokens of one person's
    // agents may make in one organization; null is no budget.
    requestBudget: {
      variable: "AGENT_REQUESTS_PER_MIN_PER_PERSON" as const,
      perMinute: config.limits.agentRequestsPerMinPerPerson,
    },
    storage: {
      variable: "ATTACHMENTS_ORG_MAX_BYTES" as const,
      // NOTE: bytes as a number: exact up to 8 PiB, past any ceiling a deployment sets.
      allowedBytes:
        config.limits.orgStorageBytes === null
          ? null
          : Number(config.limits.orgStorageBytes),
      storedBytes: Number(stored._sum.storageBytes ?? 0n),
    },
  };
}

// NOTE: fazer-ai/projects#859. `tx` is the MCP's idempotency ledger, as in `verifyPendingUser`.
export async function updateOrganizationLimit(
  userId: bigint,
  limit: number | null,
  tx?: Prisma.TransactionClient,
) {
  if (tx) return setOrganizationLimit(tx, userId, limit);
  return prisma.$transaction((own) => setOrganizationLimit(own, userId, limit));
}
