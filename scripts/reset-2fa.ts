#!/usr/bin/env bun

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { findUserIdByEmail } from "../src/shared/user-lookup";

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

// NOTE: fazer-ai/projects#633, ported from bunfire. The way back for an account locked out of
// two-step verification (no phone, no recovery codes), since there is no support flow. A shell
// on the server is the proof, the same trust anchor as `bun set-admin`. On
// purpose there is no button for this in the Admin screen: a stolen admin
// session would then strip the second factor from every account. The
// password and the sessions are left alone; the person signs in with the
// password alone and can turn it back on in Settings → Security.
async function main() {
  const email = process.argv[2];
  if (!email) {
    console.error("Usage: bun reset-2fa <email>");
    process.exit(1);
  }

  // NOTE: exact, wildcard-proof lookup, as in set-admin: `mode: "insensitive"` is ILIKE with no
  // escaping.
  const userId = await findUserIdByEmail(prisma, email);
  const user = userId
    ? await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, totpEnabledAt: true },
      })
    : null;
  if (!user) {
    console.error(`No account with the email ${email}.`);
    process.exit(1);
  }
  if (!user.totpEnabledAt) {
    console.log(`Two-step verification is not on for ${email}; nothing to do.`);
    return;
  }

  // NOTE: the same fields clearTwoFactor (auth.service.ts) clears; this
  // script talks to its own PrismaClient, like set-admin, so it does not
  // import the app's (or `@/config`, which needs JWT_SECRET).
  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecret: null,
        totpPendingSecret: null,
        totpEnabledAt: null,
        totpLastStep: null,
      },
    }),
    prisma.twoFactorRecoveryCode.deleteMany({ where: { userId: user.id } }),
    // NOTE: the operator's way back also empties the account's wrong-password budget
    // (fazer-ai/fullstack-master#893, accountSubject in password-budget.service.ts): the password
    // stays, so only this lets the person sign in with it at once. In the same transaction, so a
    // refused delete fails the script where the operator sees it, instead of leaving the budget spent.
    prisma.passwordFailure.deleteMany({
      where: { subject: { startsWith: `u:${user.id}:` } },
    }),
  ]);
  console.log(`Two-step verification removed for ${email}.`);
}

main()
  .catch((error) => {
    console.error("Error:", error.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
