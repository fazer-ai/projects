import type { OrgRole, Prisma, UserRole } from "@/../generated/prisma/client";
import {
  cutUnprovenAccess,
  revokeBeforeProof,
} from "@/api/features/auth/unproven-access";
import {
  uniqueHandleFor,
  withDerivedHandle,
} from "@/api/features/core/principals/principals.service";
import { defaultOrganizationName } from "@/api/features/organizations/organization-input";
import {
  afterOrganizationCommitted,
  afterOrganizationCreated,
} from "@/api/features/plans/plans";
import { takeSeat } from "@/api/features/plans/seats";
import type { AuthUser } from "@/api/lib/auth";
import { runInOrganization } from "@/api/lib/org-context";
import {
  refuseSuspendedOrganization,
  refuseSuspendedOrganizationLocked,
} from "@/api/lib/organization-suspension";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import { createDefaultAgent } from "@/shared/default-agent";
import {
  createOwnedOrganization,
  DEFAULT_ORGANIZATION_ID,
  joinDefaultOrganization,
  type NewOrganizationInput,
  nameDefaultOrganization,
  reserveOrganizationId,
  withNewOrganizationAddress,
} from "@/shared/organizations";
import { dropUnprovenCredentials } from "@/shared/unproven-credentials";
import { normalizeEmail } from "@/shared/user-lookup";

function emailDomainMatches(email: string, domains: string[]): boolean {
  if (domains.length === 0) return false;
  const domain = email.trim().toLowerCase().split("@")[1];
  if (!domain) return false;
  // NOTE: Defensive normalization in case the configured list is mutated
  // outside of parseDomainList (e.g. tests).
  const normalized = new Set(
    domains
      .map((d) => d.trim().toLowerCase().replace(/^@+/, ""))
      .filter(Boolean),
  );
  return normalized.has(domain);
}

function emailInList(email: string, list: string[]): boolean {
  if (list.length === 0) return false;
  const normalized = email.trim().toLowerCase();
  // NOTE: defensive normalization in case the configured list is mutated
  // outside of parseEmailList (e.g. tests).
  const set = new Set(list.map((e) => e.trim().toLowerCase()).filter(Boolean));
  return set.has(normalized);
}

// NOTE: the sign-up allow gate, unioning the domain and the per-email
// allowlists. With BOTH empty (the default) sign-up is open; otherwise an email
// is admitted when its domain is in ALLOWED_SIGNUP_DOMAINS OR the address
// itself is in ALLOWED_SIGNUP_EMAILS. This gates account CREATION only
// (first-time Google sign-in): existing users always keep logging in, and so
// does account linking.
export function isEmailAllowedToSignup(email: string): boolean {
  if (
    config.allowedSignupDomains.length === 0 &&
    config.allowedSignupEmails.length === 0
  ) {
    return true;
  }
  return (
    emailDomainMatches(email, config.allowedSignupDomains) ||
    emailInList(email, config.allowedSignupEmails)
  );
}

// NOTE: `emailVerified` gates ADMIN promotion: an address that Google does not
// vouch for is never elevated, even when it matches an admin domain or the
// per-email list.
export function getSignupRoleForEmail(
  email: string,
  emailVerified: boolean,
): UserRole {
  if (!emailVerified) return "USER";
  const isAdmin =
    emailDomainMatches(email, config.adminSignupDomains) ||
    emailInList(email, config.adminSignupEmails);
  return isAdmin ? "ADMIN" : "USER";
}

export const AUTH_USER_SELECT = {
  id: true,
  handle: true,
  kind: true,
  email: true,
  name: true,
  role: true,
  timezone: true,
  ownerId: true,
  googleId: true,
  googlePictureUrl: true,
  photoId: true,
} as const;

// NOTE: `kind` and `deactivatedAt` ride along so the Google linking path can refuse an AGENT row
// (which can never log in) and a deactivated account with the same generic answer.
//
// The address is compared with plain equality against the canonical stored form, NOT with Prisma's
// `mode: "insensitive"`, which compiles to ILIKE with no escaping: `a_b@x.example` matched the stored
// `a-b@x.example` (measured). That is not a cosmetic difference here — `resolveAndLinkByEmail` LINKS a
// Google identity to whatever this returns, so a wildcard address the attacker controls would
// attach their Google account to someone else's row. `users_email_lowercase_check` is what makes
// the equality complete.
export async function getUserByEmail(email: string) {
  return prisma.user.findFirst({
    where: { email: normalizeEmail(email) },
    select: {
      ...AUTH_USER_SELECT,
      googleId: true,
      deactivatedAt: true,
      passwordHash: true,
      emailVerifiedAt: true,
      // NOTE: fazer-ai/projects#1053. A pending account's password, and whether an invite's password was
      // proven by a mailbox.
      pendingPasswordHash: true,
      passwordUnproven: true,
    },
  });
}

// NOTE: A row that may not hold a session, whichever credential it presents. Centralised so the
// Google sign-in and the Google linking cannot disagree about it.
export function isLoginBlocked(user: {
  kind: "HUMAN" | "AGENT";
  deactivatedAt: Date | null;
}): boolean {
  return user.kind === "AGENT" || user.deactivatedAt !== null;
}

export async function getUserByGoogleId(googleId: string) {
  return prisma.user.findUnique({
    where: { googleId },
    select: { ...AUTH_USER_SELECT, deactivatedAt: true },
  });
}

export class SetupAlreadyCompleteError extends Error {
  constructor() {
    super("Initial setup has already been completed");
    this.name = "SetupAlreadyCompleteError";
  }
}

// NOTE: Arbitrary fixed key for the transaction-scoped advisory lock that
// serializes first-run setup. Any concurrent bootstrap waits on the lock,
// then sees a non-empty users table and aborts, so exactly one admin is created
// even with the setup token disabled. xact-scoped lock auto-releases on
// commit/rollback, which is safe with the connection pool.
export const SETUP_ADVISORY_LOCK_KEY = 727274;

// NOTE: First-run bootstrap of the initial ADMIN via Google, the only way the
// first account is created. The advisory lock + re-check make sure exactly one
// admin is created, even across replicas; ALLOWED_SIGNUP_* is bypassed because
// the setup token is the operator gate, checked by the caller.
// NOTE: fazer-ai/projects#648. Where a person is created or signs up: organization 1, the one every
// account joins while `ORGANIZATIONS_MODE` is single (docs/organizations.md, section 8.1).
export function inDefaultOrganization<T>(fn: () => T): T {
  return runInOrganization(DEFAULT_ORGANIZATION_ID, null, fn);
}

// NOTE: the membership a new account is born with, written by the transaction that creates the
// person, after the person's row and default agent.
export type JoinNewAccount = (
  tx: Prisma.TransactionClient,
  person: { id: bigint; handle: string; name: string | null },
  // NOTE: `takeSeat`, passed by the sign-ups (fazer-ai/projects#695): the seat rule, run before the
  // membership is written. The first-run setup and the operator's CLI pass none.
  options: { admin: boolean; takeSeat?: (orgId: bigint) => Promise<void> },
) => Promise<OrgRole | null>;

// NOTE: fazer-ai/projects#651, slice S8 (docs/organizations.md, section 8.1). Where a new account
// lands, for every path that creates a person: in `single`, organization 1 (`joinDefaultOrganization`,
// the owner when it has no members yet). In `multi`, an organization of the person's own with them as
// owner, whatever `admin` says: being the instance's operator (`users.role`) grants nothing inside an
// organization. The creation runs in the new organization, whose id is reserved first, so the
// policies admit its row, its default workflow and the owner's membership under row-level security.
//
// NOTE: fazer-ai/projects#851. The sign-ups ask for nothing: the organization is born with the neutral
// name (`defaultOrganizationName`) at a friendly code (`lince-azul-42`), and with the suggestion to
// name it pending, shown once after the sign-up. `/setup` passes `organization` (the name and address
// the setup screen asked for, both optional): a name names it, at the address typed or derived from
// it, and no suggestion follows; and with `nameDefault`, in `single`, the same goes to organization 1,
// which an empty name leaves as it is. A slug another organization has (the advisory-locked
// `assert_slug_free`) runs the whole of it again with the next candidate (`withNewOrganizationAddress`).
//
// NOTE: fazer-ai/projects#650. In `multi`, an account created through an invite (`inviteOrgId`, the
// organization of an open invite for its address) lands in that organization and creates none of its
// own: the creation runs there, the address with no slug opens it, and the person becomes a member
// when they accept on the invite's page, with the invite's role and its seat. In `single` every new
// account joins organization 1 as before, invite or not.
export async function inNewAccountOrganization<T>(
  work: (join: JoinNewAccount) => Promise<T>,
  options: {
    inviteOrgId?: bigint | null;
    organization?: NewOrganizationInput | null;
    nameDefault?: boolean;
    // NOTE: fazer-ai/projects#1053. For a `work` that runs in a transaction its caller commits (the MCP's
    // idempotency ledger): the work owed after the commit is handed over instead of run here.
    afterCommit?: (work: () => Promise<void>) => void;
  } = {},
): Promise<T> {
  if (config.organizationsMode === "single") {
    // NOTE: fazer-ai/projects#887. In `single` the account joins organization 1, not the invite's, but
    // an invite of a suspended organization admits no account either (a closed sign-up would otherwise
    // let it in). Read here, after the caller verified the mailed code or Google's address (Codex r7
    // on #895).
    if (options.inviteOrgId != null)
      await refuseSuspendedOrganization(options.inviteOrgId);
    const typedName = (options.organization?.name ?? "").trim();
    if (!options.nameDefault || typedName === "") {
      return inDefaultOrganization(() =>
        work((tx, person, options) =>
          joinDefaultOrganization(tx, person.id, options),
        ),
      );
    }
    return withNewOrganizationAddress(
      options.organization,
      defaultOrganizationName(),
      (organization) =>
        inDefaultOrganization(() =>
          work(async (tx, person, options) => {
            await nameDefaultOrganization(tx, organization);
            return joinDefaultOrganization(tx, person.id, options);
          }),
        ),
    );
  }
  const inviteOrgId = options.inviteOrgId;
  if (inviteOrgId != null) {
    return runInOrganization(inviteOrgId, null, () =>
      work(async (tx, person) => {
        // NOTE: fazer-ai/projects#887. The suspension is read here, in the transaction that creates the
        // account, under the organization's row, which a suspension locks too: after the mailed code is
        // verified (no address is confirmed to match an invite before that, Codex r7 on #895), and a
        // suspension that commits meanwhile rolls the account and the code back (Codex r5).
        await refuseSuspendedOrganizationLocked(tx, inviteOrgId);
        await tx.user.update({
          where: { id: person.id },
          data: { lastOrgId: inviteOrgId },
          select: { id: true },
        });
        return null;
      }),
    );
  }
  return withNewOrganizationAddress(
    options.organization,
    defaultOrganizationName(),
    async ({ name, slug, named }) => {
      const orgId = await reserveOrganizationId(prisma);
      let ownerId: bigint | null = null;
      const result = await runInOrganization(orgId, null, () =>
        work(async (tx, person, options) => {
          await createOwnedOrganization(tx, {
            orgId,
            ownerId: person.id,
            slug,
            name,
            takeSeat: options.takeSeat,
            namingOfferPending: !named,
          });
          await afterOrganizationCreated(tx, orgId, person.id);
          ownerId = person.id;
          // NOTE: where the person's first address with no slug lands.
          await tx.user.update({
            where: { id: person.id },
            data: { lastOrgId: orgId },
            select: { id: true },
          });
          return "owner";
        }),
      );
      // NOTE: fazer-ai/projects#855, after the commit, only for the attempt that committed.
      if (ownerId !== null) {
        const owner = ownerId;
        if (options.afterCommit)
          options.afterCommit(() => afterOrganizationCommitted(owner, orgId));
        else await afterOrganizationCommitted(owner, orgId);
      }
      return result;
    },
  );
}

export async function createInitialAdminFromGoogle(params: {
  googleId: string;
  email: string;
  name: string | null;
  // NOTE: fazer-ai/projects#851. The organization the setup screen asked for, optional: organization 1
  // in `single`, renamed to it, and the admin's own in `multi`.
  organization?: NewOrganizationInput | null;
}): Promise<AuthUser> {
  return createInitialAdmin(params);
}

// NOTE: fazer-ai/projects#1021. The same bootstrap with a password instead of a Google identity, for an
// instance with neither Google nor mail: the setup token is the proof of control, as for Google, and
// the password signs the person in afterwards through the ordinary login.
export async function createInitialAdminWithPassword(params: {
  email: string;
  passwordHash: string;
  organization?: NewOrganizationInput | null;
}): Promise<AuthUser> {
  return createInitialAdmin({ ...params, name: null });
}

async function createInitialAdmin(params: {
  email: string;
  name: string | null;
  googleId?: string;
  passwordHash?: string;
  organization?: NewOrganizationInput | null;
}): Promise<AuthUser> {
  // NOTE: fazer-ai/projects#648 and #651. The creation runs in the organization the new person gets
  // (organization 1 in `single`, their own in `multi`), so the membership and the organization's rows
  // are under row-level security.
  return inNewAccountOrganization(
    (join) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SETUP_ADVISORY_LOCK_KEY}::bigint)`;
        // NOTE: humans only: an agent minted before setup must not count as the first account.
        if ((await tx.user.count({ where: { kind: "HUMAN" } })) > 0) {
          throw new SetupAlreadyCompleteError();
        }
        const admin = await tx.user.create({
          data: {
            email: normalizeEmail(params.email),
            // NOTE: Not retried, unlike the signup paths: this insert runs inside the advisory-locked
            // transaction, where a retry would execute in an aborted transaction anyway, and a handle
            // collision here implies another user exists, which the count re-check above already
            // reports as SetupAlreadyCompleteError.
            handle: await uniqueHandleFor(params.email, tx),
            googleId: params.googleId ?? null,
            passwordHash: params.passwordHash ?? null,
            name: params.name,
            role: "ADMIN",
            lastLoginAt: new Date(),
          },
          select: AUTH_USER_SELECT,
        });
        // NOTE: Same transaction as the person (fazer-ai/projects#80): nobody exists without their
        // default agent, not even for the instant between two commits. Nor without their membership of
        // organization 1 (fazer-ai/projects#644), which the setup admin owns, being its first person.
        await createDefaultAgent(tx, admin);
        await join(tx, admin, { admin: true });
        return admin;
      }),
    { organization: params.organization, nameDefault: true },
  );
}

export async function createGoogleUser(params: {
  googleId: string;
  email: string;
  name: string | null;
  inviteOrgId?: bigint | null;
}): Promise<AuthUser> {
  // NOTE: The person, their default agent (fazer-ai/projects#80) and their membership of
  // organization 1 (#644) in one transaction. A handle collision on either user row rolls all of it
  // back and `withDerivedHandle` tries again from scratch.
  return withDerivedHandle(params.email, (handle) =>
    inNewAccountOrganization(
      (join) =>
        prisma.$transaction(async (tx) => {
          const user = await tx.user.create({
            data: {
              email: normalizeEmail(params.email),
              handle,
              googleId: params.googleId,
              name: params.name,
              role: getSignupRoleForEmail(params.email, true),
            },
            select: AUTH_USER_SELECT,
          });
          await createDefaultAgent(tx, user);
          await join(tx, user, {
            admin: user.role === "ADMIN",
            takeSeat: (orgId) => takeSeat(tx, orgId),
          });
          return user;
        }),
      { inviteOrgId: params.inviteOrgId },
    ),
  );
}

// NOTE: Conditional update on `googleId: null` closes a TOCTOU race where two
// parallel sign-ins for the same email but different Google identities both
// observe googleId as null and the second write would silently overwrite the
// first. The loser refetches and either fast-paths an idempotent retry of the
// same googleId, or surfaces a mismatch.
export async function linkGoogleIdToUser(
  userId: bigint,
  googleId: string,
  // NOTE: fazer-ai/projects#1053. The row the caller read had a password an invite's link set with no
  // code: Google's verified address is the mailbox's proof, so that password goes in the same
  // transaction as the link (`dropUnprovenCredentials` checks the row again).
  options: { dropUnproven?: boolean } = {},
): Promise<AuthUser | null> {
  const link = (client: Prisma.TransactionClient | typeof prisma) =>
    client.user.updateMany({
      where: { id: userId, googleId: null },
      data: { googleId },
    });
  let dropped = false;
  if (options.dropUnproven) await revokeBeforeProof(userId);
  const result = options.dropUnproven
    ? await prisma.$transaction(async (tx) => {
        const linked = await link(tx);
        if (linked.count === 1)
          dropped = await dropUnprovenCredentials(tx, userId);
        return linked;
      })
    : await link(prisma);
  if (dropped) await cutUnprovenAccess(userId);
  if (result.count === 0) {
    const refetched = await prisma.user.findUnique({
      where: { id: userId },
      select: AUTH_USER_SELECT,
    });
    if (refetched?.googleId === googleId) {
      return refetched;
    }
    return null;
  }
  const linked = await getUserByGoogleId(googleId);
  if (!linked) return null;
  const { deactivatedAt: _ignored, ...user } = linked;
  return user;
}

export async function setGooglePicture(
  userId: bigint,
  googlePictureUrl: string | null,
) {
  await prisma.user.update({
    where: { id: userId },
    data: { googlePictureUrl },
    select: { id: true },
  });
}

export async function updateLastLogin(userId: bigint) {
  return prisma.user.update({
    where: { id: userId },
    data: { lastLoginAt: new Date() },
  });
}

// NOTE: bcrypt through Bun's own implementation, cost 10, as bunfire. bcrypt reads at most 72 bytes,
// which is why every new-password body caps the length (MAX_PASSWORD_LENGTH) rather than trusting it.
export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "bcrypt", cost: 10 });
}

export async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

// NOTE: a bcrypt of a value nobody knows, verified against when the address has no password (or no
// account), so a refused login takes about as long whichever way it was refused and the timing does
// not say which addresses have accounts.
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword(crypto.randomUUID());
  await verifyPassword(password, await dummyHash);
}

// NOTE: the account a password sign-up creates (fazer-ai/projects#632), only once a mailed code was
// spent, so the address is the caller's. Always USER: ADMIN_SIGNUP_* promotes only on a Google
// identity, and an administrator is named with `bun set-admin`. The person, their default agent and
// their membership (fazer-ai/projects#644, `join` from `inNewAccountOrganization`, #651) in one
// transaction, the caller's, which also spends the code.
// `handle` comes from `withDerivedHandle`, which runs the whole transaction again on a collision.
export async function createPasswordUser(
  tx: Prisma.TransactionClient,
  join: JoinNewAccount,
  email: string,
  handle: string,
  // NOTE: fazer-ai/projects#1032. Null for an account created by the code by e-mail, which has no password.
  passwordHash: string | null,
  // NOTE: fazer-ai/projects#1053. True for an invite's sign-up with no code: its password proved no mailbox.
  passwordUnproven = false,
): Promise<AuthUser> {
  const user = await tx.user.create({
    data: {
      email: normalizeEmail(email),
      handle,
      passwordHash,
      passwordUnproven,
      role: "USER",
      // NOTE: the signup signs the person in, so it is their first login (Codex r6 on #642), as a
      // Google sign-up stamps it.
      lastLoginAt: new Date(),
    },
    select: AUTH_USER_SELECT,
  });
  await createDefaultAgent(tx, user);
  await join(tx, user, {
    admin: false,
    takeSeat: (orgId) => takeSeat(tx, orgId),
  });
  return user;
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The password sign-up with
// ACCOUNT_VERIFICATION=admin: the person's row alone, pending (`email_verified_at` null), with no default
// agent, no membership and no organization, and no session. Nothing else in the app sees it until it is
// verified (`activatePendingAccount`). The password waits in `pending_password_hash`, never in
// `password_hash`, which a release that knows nothing of pending accounts (v1.24.0 and earlier) would
// let in (fazer-ai/projects#1053).
export async function createPendingPasswordUser(
  tx: Prisma.TransactionClient,
  email: string,
  handle: string,
  passwordHash: string,
): Promise<{ id: bigint; email: string | null }> {
  return tx.user.create({
    data: {
      email: normalizeEmail(email),
      handle,
      pendingPasswordHash: passwordHash,
      emailVerifiedAt: null,
      role: "USER",
    },
    select: { id: true, email: true },
  });
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account becomes a verified
// one: an administrator verified it (Admin > Users, or `bun set-admin`), or someone proved its address (a
// Google sign-in whose verified address it is, a code mailed to it, a reset by code), or an invite's link
// for it was used (fazer-ai/projects#1053). The account is born then, as a sign-up makes one: its default
// agent and its membership (`inNewAccountOrganization`, in the invite's organization when it came through
// one). A pending account holds nothing else, so the proof needs to replace only the password:
// `passwordHash` is the one it gets, `"pending"` for the one chosen at sign-up (an administrator's
// verification), and a Google identity links with it. Compare-and-swap on the row still being pending, on
// both hashes the caller read (`expectedHash`, the live one, null on a pending row written since #1053)
// and, for Google, on no identity being linked yet, so two verifications racing on the same row cannot
// both land: the loser gets null.
export type ActivationClient = {
  // NOTE: fazer-ai/projects#1053. The transaction to run in, for a caller that commits a record with it
  // (the MCP's idempotency ledger), and where the work owed after its commit goes.
  tx: Prisma.TransactionClient;
  afterCommit: (work: () => Promise<void>) => void;
};

export async function activatePendingAccount(
  params: {
    userId: bigint;
    expectedHash: string | null;
    passwordHash: string | null | "pending";
    // NOTE: fazer-ai/projects#1053. True when the password comes from an invite's link with no code.
    passwordUnproven?: boolean;
    googleId?: string | null;
    // NOTE: true when the activation is itself a sign-in (Google, the code), which stamps the first login.
    signIn?: boolean;
    role?: UserRole;
    // NOTE: fazer-ai/projects#1053. The organization of the invite the proof came through, where the
    // account lands in `multi` instead of creating its own, as a sign-up through it does.
    inviteOrgId?: bigint | null;
  },
  client?: ActivationClient,
): Promise<AuthUser | null> {
  const { userId, expectedHash } = params;
  const googleId = params.googleId ?? null;
  // NOTE: Codex r1 on #1077. In the caller's transaction, each attempt runs under a savepoint: an
  // organization address another one took fails a statement, which aborts the whole transaction, and
  // `withNewOrganizationAddress` tries the next address only after this attempt is rolled back alone.
  const run = async <T>(
    work: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> => {
    if (!client) return prisma.$transaction(work);
    const { tx } = client;
    await tx.$executeRaw`SAVEPOINT pending_activation`;
    try {
      const result = await work(tx);
      await tx.$executeRaw`RELEASE SAVEPOINT pending_activation`;
      return result;
    } catch (error) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT pending_activation`;
      throw error;
    }
  };
  return inNewAccountOrganization(
    (join) =>
      run(async (tx) => {
        const now = new Date();
        const row = await tx.user.findFirst({
          where: { id: userId, kind: "HUMAN", emailVerifiedAt: null },
          select: { pendingPasswordHash: true, passwordHash: true },
        });
        if (!row) return null;
        // NOTE: a pending row a build before the column wrote (`password_hash` only, during a rolling update
        // the migration ran in the middle of) keeps its password there.
        const passwordHash =
          params.passwordHash === "pending"
            ? (row.pendingPasswordHash ?? row.passwordHash)
            : params.passwordHash;
        const { count } = await tx.user.updateMany({
          where: {
            id: userId,
            kind: "HUMAN",
            emailVerifiedAt: null,
            deactivatedAt: null,
            passwordHash: expectedHash,
            pendingPasswordHash: row.pendingPasswordHash,
            ...(googleId === null ? {} : { googleId: null }),
          },
          data: {
            emailVerifiedAt: now,
            passwordHash,
            pendingPasswordHash: null,
            passwordUnproven:
              passwordHash !== null && params.passwordUnproven === true,
            ...(googleId === null ? {} : { googleId }),
            ...(params.role ? { role: params.role } : {}),
            ...(params.signIn ? { lastLoginAt: now } : {}),
          },
        });
        if (count !== 1) return null;
        const user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: AUTH_USER_SELECT,
        });
        // NOTE: a code mailed while the account was pending (a reset, a sign-in) would sign in under
        // the new state, as after a password change.
        await tx.passwordResetCode.updateMany({
          where: { userId, consumedAt: null },
          data: { consumedAt: now },
        });
        if (user.email) {
          await tx.signupCode.updateMany({
            where: { email: normalizeEmail(user.email), consumedAt: null },
            data: { consumedAt: now },
          });
        }
        await createDefaultAgent(tx, user);
        await join(tx, user, {
          admin: params.role === "ADMIN",
          takeSeat: (orgId) => takeSeat(tx, orgId),
        });
        return user;
      }),
    {
      inviteOrgId: params.inviteOrgId ?? null,
      afterCommit: client?.afterCommit,
    },
  );
}

// NOTE: fazer-ai/projects#1053. In `src/shared/`, for `bun set-admin` too.
export { dropUnprovenCredentials };

// NOTE: compare-and-swap on the hash the caller checked (`null` for an account that had none, which
// a reset by code may give its first password), so two writes racing on the same check cannot both
// land. Also spends every reset code still out, in the same transaction: a code verified afterwards
// would mint a reset token bound to the NEW password, and a second statement left a window where a
// concurrent verify saw the new hash next to a live code. Every write of a password hash goes
// through here.
export async function updatePasswordHash(
  userId: bigint,
  expectedHash: string | null,
  passwordHash: string,
): Promise<boolean> {
  let dropped = false;
  await revokeBeforeProof(userId);
  const updated = await prisma.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({
      where: { id: userId, passwordHash: expectedHash, kind: "HUMAN" },
      data: { passwordHash },
    });
    if (count !== 1) return false;
    // NOTE: fazer-ai/projects#1053. The reset's code proved the mailbox, so a password an invite's link
    // set with no code is replaced for good, and what was added under it goes.
    dropped = await dropUnprovenCredentials(tx, userId, passwordHash);
    const now = new Date();
    await tx.passwordResetCode.updateMany({
      where: { userId, consumedAt: null },
      data: { consumedAt: now },
    });
    // NOTE: Codex r3 on #1036. A sign-in code mailed before the change (EMAIL_CODE_LOGIN_ENABLED) would
    // sign in under the new password's fingerprint, so whoever held it would outlive the change that
    // ends every session.
    const row = await tx.user.findUnique({
      where: { id: userId },
      select: { email: true },
    });
    if (row?.email) {
      await tx.signupCode.updateMany({
        where: { email: normalizeEmail(row.email), consumedAt: null },
        data: { consumedAt: now },
      });
    }
    return true;
  });
  if (dropped) await cutUnprovenAccess(userId);
  return updated;
}

// NOTE: fazer-ai/projects#633. Everything two-step verification leaves on a row, in the caller's
// transaction: used by turning it off and by `bun reset-2fa`. The recovery codes go with it, so a
// later enrollment starts from a fresh set.
export async function clearTwoFactor(
  tx: Prisma.TransactionClient,
  userId: bigint,
): Promise<void> {
  await tx.user.update({
    where: { id: userId },
    data: {
      totpSecret: null,
      totpPendingSecret: null,
      totpEnabledAt: null,
      totpLastStep: null,
    },
  });
  await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
}
