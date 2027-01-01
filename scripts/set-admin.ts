#!/usr/bin/env bun
// NOTE: A maintenance CLI: it runs with DATABASE_URL and nothing else, often on a production box.
// Everything it imports must therefore stay clear of `@/config` and the app's Prisma singleton
// (which loads it), or the command dies at import time on a missing JWT_SECRET before it can touch
// the database. That is why the shared helpers live in `src/shared/` and take this client.

import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "../generated/prisma/client";
import { createDefaultAgent } from "../src/shared/default-agent";
import { uniqueHandleFor } from "../src/shared/handles";
import {
  createOwnedOrganization,
  isOrganizationSlugTaken,
  ORGANIZATION_SLUG_ATTEMPTS,
  organizationSlugCandidate,
  parseOrganizationsMode,
  personalOrganizationName,
  promoteInDefaultOrganization,
  reserveOrganizationId,
} from "../src/shared/organizations";
import { findUserIdByEmail, normalizeEmail } from "../src/shared/user-lookup";

// NOTE: fazer-ai/projects#648. An operator's tool acts across organizations, so it connects as the
// owner role (MIGRATION_DATABASE_URL, which bypasses row-level security) when the install has split
// the two, and as DATABASE_URL otherwise.
const databaseUrl =
  process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL environment variable is required");
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: databaseUrl }),
});

// NOTE: fazer-ai/projects#651 (docs/organizations.md, sections 2.3 and 8.1). With
// ORGANIZATIONS_MODE=multi the operator role is the instance's alone: a person this creates gets an
// organization of their own, as anyone signing up does, and a person who exists keeps every
// membership and role they have.
let organizationsMode: ReturnType<typeof parseOrganizationsMode>;
try {
  organizationsMode = parseOrganizationsMode(process.env.ORGANIZATIONS_MODE);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

// NOTE: fazer-ai/projects#1701. What the person can do to prove the address: the sign-in by a code by email
// only where it is on. Read here because this command stays clear of `@/config`.
const PROVE_THE_ADDRESS =
  process.env.EMAIL_CODE_LOGIN_ENABLED?.trim() === "true"
    ? "sign in with Google using this email or with a code sent to it, or reset the password from the login screen"
    : "sign in with Google using this email or reset the password from the login screen";

// NOTE: the account an administrator is born as, from a row of its own in the caller's transaction: a new
// address, or a pending one (fazer-ai/projects#1032) this verifies.
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function withAdminBirth(
  create: (tx: Tx) => Promise<{
    id: bigint;
    handle: string;
    name: string | null;
    timezone: string;
  }>,
): Promise<string> {
  const attempts =
    organizationsMode === "multi" ? ORGANIZATION_SLUG_ATTEMPTS : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await prisma.$transaction(async (tx) => {
        const admin = await create(tx);
        await createDefaultAgent(tx, admin);
        if (organizationsMode === "single")
          return promoteInDefaultOrganization(tx, admin.id);
        const orgId = await reserveOrganizationId(tx);
        await createOwnedOrganization(tx, {
          orgId,
          ownerId: admin.id,
          slug: organizationSlugCandidate(admin.handle, attempt),
          name: personalOrganizationName(admin),
        });
        await tx.user.update({
          where: { id: admin.id },
          data: { lastOrgId: orgId },
        });
        return "owner";
      });
    } catch (error) {
      if (!isOrganizationSlugTaken(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

function createAdmin(email: string): Promise<string> {
  return withAdminBirth(async (tx) =>
    tx.user.create({
      data: {
        email: normalizeEmail(email),
        handle: await uniqueHandleFor(email, tx),
        role: "ADMIN",
      },
      select: { id: true, handle: true, name: true, timezone: true },
    }),
  );
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account (a password
// sign-up with ACCOUNT_VERIFICATION=admin) holds nothing but its row: naming it here is the operator
// verifying it, so it is born now, as an administrator. With the password chosen at its sign-up only when the
// operator vouches for it (`--keep-password`, fazer-ai/projects#1053): whoever typed that password proved
// nothing about the address, so `main` refuses without the flag (Codex r3 on #1077: dropping it would lock
// the person out of an install with no mail and no Google).
function verifyPendingAsAdmin(userId: bigint): Promise<string> {
  return withAdminBirth(async (tx) => {
    const row = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordHash: true, pendingPasswordHash: true },
    });
    const { count } = await tx.user.updateMany({
      where: { id: userId, emailVerifiedAt: null },
      data: {
        emailVerifiedAt: new Date(),
        role: "ADMIN",
        passwordHash: row.pendingPasswordHash ?? row.passwordHash,
        pendingPasswordHash: null,
      },
    });
    if (count !== 1) throw new Error("the account was verified meanwhile");
    return tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { id: true, handle: true, name: true, timezone: true },
    });
  });
}

// NOTE: This names an administrator by address and nothing else: it creates the row with no
// credential, or promotes the one that exists, and the first Google sign-in with that verified
// address claims it (google.service links by email), or the person sets a password through the
// reset by emailed code (fazer-ai/projects#632). The CLI never sets a password, so none sits in a
// shell history, which is why a second argument is refused instead of being ignored: an operator
// following an old runbook must learn that the password went nowhere.
// NOTE: fazer-ai/projects#1053. The one flag: the operator vouches for a password that proves no mailbox, the
// one chosen at a pending sign-up or set through an invite's link with no code (below), the only way to keep
// it on an install where the owner cannot prove the address.
const KEEP_PASSWORD = "--keep-password";

async function main() {
  const args = process.argv.slice(2);
  const keepPassword = args.includes(KEEP_PASSWORD);
  const [email, ...extra] = args.filter((a) => a !== KEEP_PASSWORD);

  if (!email || extra.length > 0) {
    if (extra.length > 0) {
      console.error(
        'set-admin takes no password. The admin signs in with Google using this email, or sets a password through "Forgot password?" on the login screen.',
      );
    }
    console.error(`Usage: bun scripts/set-admin.ts <email> [${KEEP_PASSWORD}]`);
    process.exit(1);
  }

  // NOTE: Exact, wildcard-proof lookup: `mode: "insensitive"` is ILIKE with no escaping, so
  // `bun set-admin a_b@x.example` would have promoted the account at `a-b@x.example`. Plain equality is
  // enough because the address is stored canonically, which is also why the create below writes
  // the normalized form: this CLI used to write whatever it was given, and that is exactly what
  // forced every reader to be case-insensitive in the first place.
  const existingId = await findUserIdByEmail(prisma, email);
  const user = existingId
    ? await prisma.user.findUnique({ where: { id: existingId } })
    : null;

  if (!user) {
    // NOTE: The person, their default agent and their membership of organization 1 in one
    // transaction, like every other path that creates a human (fazer-ai/projects#80, #644). The same
    // rule as for a person who exists: an admin of it, and its owner when it has no active owner
    // (a fresh install, or every owner deactivated), so a new address is a way out too.
    const orgRole = await createAdmin(email);

    console.log(
      `User ${normalizeEmail(email)} created and set as admin (${orgRole} of the organization).`,
    );
    console.log(
      "They sign in with Google using this email, or choose their own sign-in through the reset on the login screen.",
    );
    return;
  }

  // NOTE: an existing person is promoted in the same transaction as their membership: an admin of
  // organization 1, its owner when it has no active owner left (every owner deactivated, section 11
  // of docs/organizations.md), and never an owner demoted. An admin already is still run through it,
  // which is that way out for a person who was already ADMIN.
  if (user.kind !== "HUMAN") {
    console.error(
      `"${user.handle}" is an agent; only a person can be an admin.`,
    );
    process.exit(1);
  }
  if (user.emailVerifiedAt === null) {
    if (!keepPassword && (user.pendingPasswordHash ?? user.passwordHash)) {
      console.error(
        `The account ${normalizeEmail(email)} is waiting for verification, and the password chosen at its sign-up does not prove that whoever chose it holds the address. Nothing was changed. Verify it in Admin > Users, or have the person ${PROVE_THE_ADDRESS}, then run this again. If you know who asked for this account and want to keep its password, run it with ${KEEP_PASSWORD}.`,
      );
      process.exit(1);
    }
    const orgRole = await verifyPendingAsAdmin(user.id);
    console.log(
      `The pending account ${normalizeEmail(email)} is verified and set as admin (${orgRole} of the organization).`,
    );
    return;
  }
  // NOTE: fazer-ai/projects#1053 (Codex r2 on #1077). A password an invite's link set with no code proves no
  // mailbox, so it is not promoted with the account. Dropping it here would lock the person out on an install
  // with no mail and no Google, and this process cannot close the tabs the app holds open, so the command
  // changes nothing and says how: the owner proves the address first (which drops that password in the app),
  // or the operator, who knows who holds it, vouches for it with the flag, which keeps it as a proven one.
  if (user.passwordUnproven) {
    if (!keepPassword) {
      console.error(
        `The password of ${normalizeEmail(email)} was set through an invite's link and nobody has proven the address. Nothing was changed. Have the person ${PROVE_THE_ADDRESS}, then run this again. If you know who holds this account and want to keep its password, run it with ${KEEP_PASSWORD}.`,
      );
      process.exit(1);
    }
  }
  // The vouching commits with the promotion (Codex r7 on #1077): a promotion that fails leaves the mark.
  const endorse = (tx: Prisma.TransactionClient) =>
    user.passwordUnproven
      ? tx.user.updateMany({
          where: { id: user.id, passwordUnproven: true },
          data: { passwordUnproven: false },
        })
      : Promise.resolve();
  const wasAdmin = user.role === "ADMIN";
  if (organizationsMode === "multi") {
    await prisma.$transaction(async (tx) => {
      await endorse(tx);
      if (!wasAdmin) {
        await tx.user.update({
          where: { id: user.id },
          data: { role: "ADMIN" },
        });
      }
    });
    if (user.passwordUnproven)
      console.log("The password set through the invite's link is kept.");
    console.log(
      wasAdmin
        ? `User ${email} is already an admin of the instance.`
        : `Successfully set ${email} as admin of the instance (their organizations are unchanged).`,
    );
    return;
  }
  const orgRole = await prisma.$transaction(async (tx) => {
    await endorse(tx);
    if (!wasAdmin) {
      await tx.user.update({
        where: { id: user.id },
        data: { role: "ADMIN" },
      });
    }
    return promoteInDefaultOrganization(tx, user.id);
  });

  if (user.passwordUnproven)
    console.log("The password set through the invite's link is kept.");
  console.log(
    wasAdmin
      ? `User ${email} is already an admin (${orgRole} of the organization).`
      : `Successfully set ${email} as admin (${orgRole} of the organization).`,
  );
}

main()
  .catch((error) => {
    console.error("Error:", error.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
