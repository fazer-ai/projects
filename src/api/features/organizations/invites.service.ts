// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). Invites by e-mail: an owner or
// admin sends, lists and revokes them in the organization of the request (web session only); the
// person invited opens the link, signs in or creates their account with the invite's address, and
// accepts. The link names an invite, not an organization, so the token is looked up first
// (`organization_invite_of_token`, the one read before the organization is known) and everything
// after runs in the invite's organization, under its row-level security.

import { createHash, randomBytes } from "node:crypto";
import type { OrgRole, Prisma } from "@/../generated/prisma/client";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import { organizationInviteEmail } from "@/api/features/organizations/invites.emails";
import { takeSeat } from "@/api/features/plans/seats";
import {
  ensureInbox,
  recordInboxCreated,
} from "@/api/features/tasks/projects/projects.service";
import type { Principal } from "@/api/lib/auth";
import { reportError } from "@/api/lib/error-reporting";
import {
  InviteClosedError,
  InviteNotFoundError,
  RequestOrganizationError,
} from "@/api/lib/errors";

export { InviteClosedError, InviteNotFoundError };

import { lockPerson } from "@/api/lib/lock-person";
import logger from "@/api/lib/logger";
import { sendMail } from "@/api/lib/mail";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import {
  INVITE_TOKEN_PATTERN,
  INVITE_TTL_DAYS,
  invitePath,
  maskEmail,
} from "@/shared/invites";
import {
  isOrganizationAdmin,
  lockOrganization,
  organizationRoleOf,
} from "@/shared/organizations";
import { normalizeEmail } from "@/shared/user-lookup";

const DAY_MS = 24 * 60 * 60 * 1000;

export type InviteRole = Exclude<OrgRole, "owner">;
export type InviteState = "open" | "expired" | "revoked" | "accepted";

export class InviteForbiddenError extends Error {
  constructor() {
    super("not_admin");
    this.name = "InviteForbiddenError";
  }
}

// NOTE: the person signed in is not the address the invite is for; `email` is that address, masked.
export class InviteEmailMismatchError extends Error {
  constructor(readonly email: string) {
    super("invite is for another address");
    this.name = "InviteEmailMismatchError";
  }
}

export class AlreadyMemberError extends Error {
  constructor() {
    super("already a member");
    this.name = "AlreadyMemberError";
  }
}

export function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newInviteToken(): string {
  return randomBytes(32).toString("base64url");
}

export function inviteUrl(token: string): string {
  return `${config.publicUrl.replace(/\/$/, "")}${invitePath(token)}`;
}

// NOTE: fazer-ai/projects#1685 (docs/organizations.md, section 8.3). What a sign-up carries of the
// invite it came through, so its transaction reads the same row again (`requireOpenInvite`): the hash
// too, since an invite sent again has a new token.
export type SignupInvite = { id: bigint; orgId: bigint; tokenHash: string };

// NOTE: fazer-ai/projects#1685. The sign-up read the invite before its transaction, and an admin may have
// revoked it since. Read again in the transaction that creates or activates the account, holding the
// invite's row, which a revoke, a renewal and an acceptance update: one already running commits first
// and refuses here, and one that starts later waits for the account. Called after the organization's row
// is taken, the order every write of an invite locks in. `boundTo` is the organization the transaction
// is bound to, which in `single` may be another than the invite's.
export async function requireOpenInvite(
  tx: Prisma.TransactionClient,
  invite: SignupInvite,
  boundTo: bigint,
): Promise<void> {
  const bind = (orgId: bigint) =>
    tx.$executeRaw`SELECT set_config('app.org_id', ${orgId.toString()}, true)`;
  if (invite.orgId !== boundTo) await bind(invite.orgId);
  await tx.$queryRaw`
    SELECT "id" FROM "organization_invites" WHERE "id" = ${invite.id} FOR SHARE`;
  const row = await tx.organizationInvite.findFirst({
    where: { id: invite.id, tokenHash: invite.tokenHash },
    select: { expiresAt: true, acceptedAt: true, revokedAt: true },
  });
  if (invite.orgId !== boundTo) await bind(boundTo);
  if (!row) throw new InviteNotFoundError();
  const state = stateOf(row, new Date());
  if (state !== "open") throw new InviteClosedError(state);
}

function stateOf(
  invite: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date },
  now: Date,
): InviteState {
  if (invite.acceptedAt) return "accepted";
  if (invite.revokedAt) return "revoked";
  if (invite.expiresAt <= now) return "expired";
  return "open";
}

// NOTE: the person behind the credential. Invites are managed on the web session only, so this is
// the person themselves; an agent is never the inviter.
function personOf(principal: Principal): bigint {
  return principal.user.ownerId ?? principal.user.id;
}

async function assertAdmin(
  db: Parameters<typeof organizationRoleOf>[0],
  orgId: bigint,
  userId: bigint,
) {
  if (!isOrganizationAdmin(await organizationRoleOf(db, orgId, userId)))
    throw new InviteForbiddenError();
}

// NOTE: the invite a token names and its organization, or null. A token out of shape is null before
// any query.
// NOTE: the hash rides along so every later read names the row by its id AND this hash: an invite sent
// again between the lookup and the read has a new token, and the old one must not reach the renewed
// row (Codex r1 on #798).
async function inviteOfToken(
  token: string,
): Promise<{ id: bigint; orgId: bigint; tokenHash: string } | null> {
  if (!INVITE_TOKEN_PATTERN.test(token)) return null;
  const tokenHash = hashInviteToken(token);
  const rows = await prisma.$queryRaw<{ id: bigint; org_id: bigint }[]>`
    SELECT "id", "org_id" FROM "organization_invite_of_token"(${tokenHash})`;
  const row = rows[0];
  return row ? { id: row.id, orgId: row.org_id, tokenHash } : null;
}

const INVITE_VIEW_SELECT = {
  id: true,
  email: true,
  role: true,
  expiresAt: true,
  createdAt: true,
  invitedBy: { select: { id: true, handle: true, name: true } },
} as const;

type InviteRow = {
  id: bigint;
  email: string;
  role: OrgRole;
  expiresAt: Date;
  createdAt: Date;
  invitedBy: { id: bigint; handle: string; name: string | null };
};

function inviteView(row: InviteRow, now: Date) {
  return {
    id: row.id.toString(),
    email: row.email,
    role: row.role as InviteRole,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    expired: row.expiresAt <= now,
    invitedBy: {
      id: row.invitedBy.id.toString(),
      handle: row.invitedBy.handle,
      name: row.invitedBy.name,
    },
  };
}

// NOTE: the open invites (neither accepted nor revoked), the last sent first. An expired one is listed
// too, marked, so it can be sent again or revoked.
export async function listInvites(principal: Principal, now = new Date()) {
  await assertAdmin(prisma, principal.orgId, personOf(principal));
  const rows = await prisma.organizationInvite.findMany({
    where: { orgId: principal.orgId, acceptedAt: null, revokedAt: null },
    orderBy: [{ expiresAt: "desc" }, { id: "desc" }],
    select: INVITE_VIEW_SELECT,
  });
  return rows.map((row) => inviteView(row, now));
}

export type InviteDelivery = "sent" | "failed" | "disabled";

// NOTE: sends an invite, or sends again the open one the address already has, with a new token, the
// role asked for now and seven days from now; the old link stops working. An editing invite holds a
// seat from the moment it is sent (docs/saas.md, section 3.2): a new one, or an expired one sent
// again, takes it through `takeSeat`, and one still holding its seat takes none. The message goes out
// after the commit; when it cannot (no mail configured, or the provider refused it) the answer
// carries the link, once, for the admin to pass on, and the screen says so.
export async function createInvite(
  principal: Principal,
  input: { email: string; role: InviteRole },
  clock?: Date,
) {
  const orgId = principal.orgId;
  const actorId = personOf(principal);
  const email = normalizeEmail(input.email);
  await assertAdmin(prisma, orgId, actorId);
  const token = newInviteToken();

  const { row, now } = await prisma.$transaction(async (tx) => {
    // NOTE: every invite of the organization takes its row first, so two sends to the same address
    // run one after the other and the second finds the first's row to send again.
    await lockOrganization(tx, orgId);
    // NOTE: the instant is read under the lock (Codex r13 on #786 for fazer-ai/projects#695): an
    // invite that expired while this send waited, its seat taken meanwhile, takes a seat again.
    const now = clock ?? new Date();
    const expiresAt = new Date(now.getTime() + INVITE_TTL_DAYS * DAY_MS);
    await assertAdmin(tx, orgId, actorId);
    const person = await tx.user.findFirst({
      where: { email },
      select: { id: true },
    });
    if (person && (await organizationRoleOf(tx, orgId, person.id)))
      throw new AlreadyMemberError();
    const current = await tx.organizationInvite.findFirst({
      where: { orgId, email, acceptedAt: null, revokedAt: null },
      select: { id: true, expiresAt: true },
    });
    if (!current || current.expiresAt <= now)
      await takeSeat(tx, orgId, { now });
    const data = {
      role: input.role,
      tokenHash: hashInviteToken(token),
      invitedById: actorId,
      expiresAt,
    };
    const written = current
      ? await tx.organizationInvite.update({
          where: { id: current.id },
          data,
          select: INVITE_VIEW_SELECT,
        })
      : await tx.organizationInvite.create({
          data: { ...data, orgId, email, createdAt: now },
          select: INVITE_VIEW_SELECT,
        });
    return { row: written, now };
  });

  const url = inviteUrl(token);
  let delivery: InviteDelivery = "disabled";
  if (config.mail.enabled) {
    const organization = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { name: true },
    });
    try {
      await sendMail({
        to: email,
        ...organizationInviteEmail({
          email,
          organizationName: organization.name,
          invitedBy: row.invitedBy.name || `@${row.invitedBy.handle}`,
          url,
          days: INVITE_TTL_DAYS,
        }),
      });
      delivery = "sent";
    } catch (error) {
      logger.error(
        { error, inviteId: row.id.toString() },
        "Failed to send the organization invite",
      );
      reportError(error, { route: "organization invites", lost: true });
      delivery = "failed";
    }
  }
  return {
    invite: inviteView(row, now),
    delivery,
    link: delivery === "sent" ? null : url,
  };
}

// NOTE: an open invite stops admitting anyone, and gives its seat back. A 404 for one already
// accepted or revoked, or of another organization.
export async function revokeInvite(
  principal: Principal,
  inviteId: bigint,
  now = new Date(),
) {
  const orgId = principal.orgId;
  const actorId = personOf(principal);
  await assertAdmin(prisma, orgId, actorId);
  await prisma.$transaction(async (tx) => {
    await lockOrganization(tx, orgId);
    await assertAdmin(tx, orgId, actorId);
    const { count } = await tx.organizationInvite.updateMany({
      where: { id: inviteId, orgId, acceptedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
    if (count === 0) throw new InviteNotFoundError();
  });
}

// NOTE: what the invite's page shows to whoever holds the link, signed in or not: the organization,
// who invited, the role, the address masked, and whether it still admits anyone.
export async function previewInvite(token: string, now = new Date()) {
  const found = await inviteOfToken(token);
  if (!found) throw new InviteNotFoundError();
  return runInOrganization(found.orgId, null, async () => {
    const invite = await prisma.organizationInvite.findFirst({
      where: { id: found.id, tokenHash: found.tokenHash },
      select: {
        email: true,
        role: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
        organization: { select: { name: true, slug: true } },
        invitedBy: { select: { handle: true, name: true } },
      },
    });
    if (!invite) throw new InviteNotFoundError();
    return {
      organization: invite.organization,
      invitedBy: invite.invitedBy,
      role: invite.role as InviteRole,
      email: maskEmail(invite.email),
      expiresAt: invite.expiresAt.toISOString(),
      state: stateOf(invite, now),
    };
  });
}

// NOTE: an invite is an allowlist of one address for account creation (section 8.3): the sign-up of
// that address, with the invite's token, goes through while the invite is open even with
// SIGNUP_ENABLED=false. The caller still applies ALLOWED_SIGNUP_*, which an organization's admin
// does not get to widen.
export async function inviteAdmitsSignup(
  token: string | undefined,
  email: string,
  now = new Date(),
): Promise<boolean> {
  return (await inviteForSignup(token, email, now)) !== null;
}

// NOTE: the open invite the token names for this address, with its organization, or null. In `multi` an
// account created through an invite lands there instead of creating an organization of its own
// (section 8.3 and S8's `inNewAccountOrganization`); it becomes a member when it accepts.
export async function inviteForSignup(
  token: string | undefined,
  email: string,
  now = new Date(),
): Promise<SignupInvite | null> {
  if (!token) return null;
  const found = await inviteOfToken(token);
  if (!found) return null;
  return runInOrganization(found.orgId, null, async () => {
    const invite = await prisma.organizationInvite.findFirst({
      where: { id: found.id, tokenHash: found.tokenHash },
      select: {
        email: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
      },
    });
    if (
      !invite ||
      stateOf(invite, now) !== "open" ||
      invite.email !== normalizeEmail(email)
    )
      return null;
    // NOTE: fazer-ai/projects#887. An open invite into a suspended organization still names it, so the
    // account creation lands there and is refused with the suspension's 403 in its own transaction
    // (`inNewAccountOrganization`), after the mailed code is verified: refused here, the 403 would tell
    // anyone that an address matches the invite before they prove the mailbox (Codex r7 on #895). An
    // open sign-up therefore never gives that person an organization of their own instead (Codex r4).
    return found;
  });
}

const ROLE_RANK: Record<OrgRole, number> = { member: 0, admin: 1, owner: 2 };

// NOTE: in one transaction, in the invite's organization: the invite is spent, the person becomes a
// member with its role (its seat converted, `takeSeat` with `converting`), their Pessoal there is
// created, and the activity is recorded. Only the person the invite is for accepts it: the
// signed-in account's address, which every way of signing in has verified (Google's
// `email_verified`, the password sign-up's mailed code), must be the invite's. Someone who is already
// a member keeps the higher of the two roles and spends the invite. The token is single-use.
export async function acceptInvite(
  token: string,
  person: { id: bigint; email: string | null },
  now = new Date(),
) {
  const found = await inviteOfToken(token);
  if (!found) throw new InviteNotFoundError();
  const orgId = found.orgId;
  return runInOrganization(orgId, person.id, () =>
    prisma.$transaction(async (tx) => {
      await lockPerson(tx, person.id);
      // NOTE: the person's Pessoal there comes next, before any other lock of the acceptance's own. Its
      // insert takes, in `assign_project_number` (migration `org_numbers`), the Pessoal's lock, the
      // default workflow's and last the organization's counter, which is the organization's row: the
      // order every create of a project or a task takes, so the counter's lock is held after every
      // other. Created after the organization's row, it waited for those while holding the counter,
      // and a first read of the tree (Codex r3 on #798) or a task create beside a status edit (Codex
      // r9) closed a cycle with it. A refusal below rolls it back; its activity is recorded last.
      // NOTE: one Pessoal per person in each organization, so a person who has one elsewhere gets
      // theirs here too (fazer-ai/projects#725); null only for an agent, which never accepts.
      const inbox = await ensureInbox(person.id, orgId, tx);
      if (!inbox) throw new Error("an invite is accepted by a person");
      // NOTE: then the organization's row and the invite's, the order every write of an invite takes
      // (a send and a revoke lock the organization first), so an acceptance racing either waits
      // instead of deadlocking (Codex r1 on #798). Two acceptances of one token run one after the
      // other and the second finds it spent.
      await lockOrganization(tx, orgId);
      // NOTE: an organization deleted since the lookup is as invisible here as there (Codex r4 on
      // #798); its row, locked, cannot be deleted under the acceptance.
      const live = await tx.organization.findFirst({
        where: { id: orgId, deletedAt: null },
        select: { id: true, suspendedAt: true },
      });
      if (!live) throw new InviteNotFoundError();
      await tx.$queryRaw`
        SELECT "id" FROM "organization_invites" WHERE "id" = ${found.id} FOR UPDATE`;
      // NOTE: by the id and the token's hash, read under the lock: an invite sent again meanwhile has a
      // new token, and the old one is a 404.
      const invite = await tx.organizationInvite.findFirst({
        where: { id: found.id, tokenHash: found.tokenHash },
        select: {
          id: true,
          email: true,
          role: true,
          invitedById: true,
          expiresAt: true,
          acceptedAt: true,
          revokedAt: true,
        },
      });
      if (!invite) throw new InviteNotFoundError();
      const state = stateOf(invite, now);
      if (state !== "open") throw new InviteClosedError(state);
      if (!person.email || normalizeEmail(person.email) !== invite.email)
        throw new InviteEmailMismatchError(maskEmail(invite.email));
      // NOTE: fazer-ai/projects#887. Read under the organization's lock, which a suspension waits for
      // too: an invite sent before the suspension adds nobody while it lasts, and the refusal rolls
      // back the Pessoal above and leaves the invite unspent (Codex r1 on #895). After the invite's own
      // refusals, so a closed invite or another address keeps its answer (Codex r5).
      if (live.suspendedAt)
        throw new RequestOrganizationError(
          403,
          "organization_suspended",
          orgId,
        );
      const current = await organizationRoleOf(tx, orgId, person.id);
      let role: OrgRole = invite.role;
      if (current) {
        role = ROLE_RANK[current] >= ROLE_RANK[invite.role] ? current : role;
        if (role !== current)
          await tx.organizationMember.update({
            where: { orgId_userId: { orgId, userId: person.id } },
            data: { role },
          });
      } else {
        await takeSeat(tx, orgId, { converting: true, now });
        await tx.organizationMember.create({
          data: { orgId, userId: person.id, role },
        });
      }
      await tx.organizationInvite.update({
        where: { id: invite.id },
        data: { acceptedAt: now, acceptedById: person.id },
      });
      if (inbox.created)
        await recordInboxCreated(tx, inbox.id, person.id, orgId);
      await recordActivity(tx, {
        entityType: "USER",
        entityId: person.id,
        orgId,
        actorId: person.id,
        actorVia: "WEB",
        action: "member.joined",
        after: { role },
        meta: {
          inviteId: invite.id.toString(),
          invitedById: invite.invitedById.toString(),
          previousRole: current,
        },
      });
      const organization = await tx.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { id: true, slug: true, name: true },
      });
      return {
        organization: {
          id: organization.id.toString(),
          slug: organization.slug,
          name: organization.name,
        },
        role,
      };
    }),
  );
}
