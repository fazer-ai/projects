import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@/../generated/prisma/client";
import {
  signInCodeEmail,
  signupAccountExistsEmail,
  signupCodeEmail,
} from "@/api/features/auth/auth.emails";
import {
  activatePendingAccount,
  createPasswordUser,
  createPendingPasswordUser,
  dropUnprovenCredentials,
  getUserByEmail,
  hashPassword,
  inNewAccountOrganization,
  isLoginBlocked,
} from "@/api/features/auth/auth.service";
import type { RequestOrigin } from "@/api/features/auth/request-origin";
import {
  isTwoFactorEnabled,
  startPendingLogin,
} from "@/api/features/auth/two-factor.service";
import {
  cutUnprovenAccess,
  revokeBeforeProof,
} from "@/api/features/auth/unproven-access";
import { withDerivedHandle } from "@/api/features/core/principals/principals.service";
import { savedLocaleOf } from "@/api/features/notifications/preferences.service";
import type { SignupInvite } from "@/api/features/organizations/invites.service";
import type { AuthUser } from "@/api/lib/auth";
import { withAccountLocale } from "@/api/lib/i18n";
import { sendMail } from "@/api/lib/mail";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import { lockAddressCodes } from "@/shared/mailed-codes";
import { normalizeEmail } from "@/shared/user-lookup";

// NOTE: the same brute-force budget as the password reset (docs/email.md), keyed
// by the address instead of an account, since no account exists yet: 5 attempts
// per code, a miss charged to every live code, 10 codes per address per rolling
// day, so 50 guesses a day per address however many IPs the guesser has.
export const SIGNUP_CODE_TTL_MINUTES = 15;
export const SIGNUP_MAX_ATTEMPTS = 5;
export const SIGNUP_MAX_CODES_PER_DAY = 10;
// NOTE: what the client counts down before offering "send again"; the server
// accepts a little earlier, for the reason given in password-reset.service.
export const SIGNUP_RESEND_AFTER_SECONDS = 60;
const SERVER_COOLDOWN_MS = (SIGNUP_RESEND_AFTER_SECONDS - 10) * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const CODE_KEY = createHmac("sha256", config.jwtSecret)
  .update("signup-code")
  .digest();

// NOTE: keyed HMAC bound to the address, so a leaked table gives up nothing
// and a code never matches for another address.
function hashCode(email: string, code: string): string {
  return createHmac("sha256", CODE_KEY)
    .update(`${email}:${code}`)
    .digest("base64url");
}

function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function siteUrl(path: string): string {
  return `${config.publicUrl.replace(/\/$/, "")}${path}`;
}

export type SignupCodeRequestOutcome =
  "sent" | "account-exists" | "cooldown" | "daily-cap";

// NOTE: fazer-ai/projects#1028. Every code this file mails (the password sign-up's and the sign-in's) is a row of `signup_codes` keyed by the address, under one budget: whichever
// screen asks, the cooldown, the daily cap and the attempts are the address's, so splitting the asks
// across screens buys a guesser nothing. A code says nothing about what it is for: spending it is what
// the route that takes it decides.
type IssuedCode = { id: bigint; code: string };

async function issueAddressCode(
  email: string,
  now: Date,
  willMail: boolean,
): Promise<IssuedCode | "cooldown" | "daily-cap"> {
  const code = generateCode();
  const issued = await prisma.$transaction(async (tx) => {
    // NOTE: serializes requests for the same address, so two at once cannot
    // both pass the cooldown and the daily cap, nor one slip past a password
    // change that spends the address's codes (`spendOutstandingCodes`).
    await lockAddressCodes(tx, email);
    const latest = await tx.signupCode.findFirst({
      where: { email },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    if (
      latest &&
      now.getTime() - latest.createdAt.getTime() < SERVER_COOLDOWN_MS
    ) {
      return "cooldown" as const;
    }
    const sinceYesterday = new Date(now.getTime() - DAY_MS);
    const recent = await tx.signupCode.count({
      where: { email, createdAt: { gt: sinceYesterday } },
    });
    if (recent >= SIGNUP_MAX_CODES_PER_DAY) return "daily-cap" as const;

    // NOTE: across every address, not just this one: no user row owns these
    // (nothing cascades), so an address that never comes back would keep its
    // rows forever. A row older than the rolling day no longer counts toward
    // anyone's cooldown or cap, so deleting it under this address's lock is
    // safe. Rides the index on (email, created_at) only partly; the table
    // holds at most a day of requests.
    await tx.signupCode.deleteMany({
      where: { createdAt: { lte: sinceYesterday } },
    });
    // NOTE: a row is created even when nothing is sent (an address that already has an account, or
    // one that may not sign up), so the cooldown and the daily cap bound every answer alike. That row is
    // born spent (fazer-ai/projects#1030): nobody holds its code, so only a guess could use it. Earlier
    // codes stay live: a code dies only by expiring, being used, or a failed send.
    return tx.signupCode.create({
      data: {
        email,
        codeHash: hashCode(email, code),
        expiresAt: new Date(now.getTime() + SIGNUP_CODE_TTL_MINUTES * 60_000),
        createdAt: now,
        consumedAt: willMail ? null : now,
      },
      select: { id: true },
    });
  });
  if (issued === "cooldown" || issued === "daily-cap") return issued;
  return { id: issued.id, code };
}

// NOTE: retired but kept, as in password-reset.service: the row still counts toward the attempts and
// the daily cap.
async function retireCode(id: bigint): Promise<void> {
  await prisma.signupCode
    .updateMany({
      where: { id, consumedAt: null },
      data: { consumedAt: new Date() },
    })
    .catch(() => {});
}

async function sendOrRetire(
  issued: IssuedCode,
  send: () => Promise<unknown>,
): Promise<void> {
  try {
    await send();
  } catch (error) {
    await retireCode(issued.id);
    throw error;
  }
}

// NOTE: the live code a guess matches, or null; a miss is charged to every live code of the address
// (see verifyPasswordResetCode for the arithmetic). Nothing is spent here. The spent rows still inside
// their time are read and charged too, which changes nothing about them: an address whose request mailed
// no code has only those (`issueAddressCode`), and its wrong guess must cost the same read and write as
// any other, or the time of the answer tells who has an account.
async function matchLiveCode(
  email: string,
  code: string,
  now: Date,
): Promise<{ id: bigint } | null> {
  const recent = await prisma.signupCode.findMany({
    where: {
      email,
      expiresAt: { gt: now },
      attempts: { lt: SIGNUP_MAX_ATTEMPTS },
    },
    select: { id: true, codeHash: true, consumedAt: true },
  });
  if (recent.length === 0) return null;

  const actual = Buffer.from(hashCode(email, code));
  const match = recent.find(({ codeHash, consumedAt }) => {
    const expected = Buffer.from(codeHash);
    return (
      expected.length === actual.length &&
      timingSafeEqual(expected, actual) &&
      consumedAt === null
    );
  });
  if (!match) {
    await prisma.signupCode.updateMany({
      where: {
        id: { in: recent.map(({ id }) => id) },
        attempts: { lt: SIGNUP_MAX_ATTEMPTS },
      },
      data: { attempts: { increment: 1 } },
    });
    return null;
  }
  return { id: match.id };
}

// NOTE: compare-and-swap on "still live": a concurrent use of the same code waits on the row lock and
// then finds it spent.
async function spendCode(
  tx: Prisma.TransactionClient | typeof prisma,
  id: bigint,
  now: Date,
): Promise<boolean> {
  const { count } = await tx.signupCode.updateMany({
    where: {
      id,
      consumedAt: null,
      attempts: { lt: SIGNUP_MAX_ATTEMPTS },
      expiresAt: { gt: now },
    },
    data: { consumedAt: now },
  });
  return count === 1;
}

// NOTE: the outcome is for logs and tests only. The endpoint answers the same
// thing whatever happens here and does not wait for it, so neither the body
// nor the timing says whether the address already has an account.
export async function requestSignupCode(
  rawEmail: string,
  now = new Date(),
  origin: RequestOrigin | null = null,
): Promise<SignupCodeRequestOutcome> {
  const email = normalizeEmail(rawEmail);
  const existing = await getUserByEmail(email);
  const issued = await issueAddressCode(email, now, !existing);
  if (issued === "cooldown" || issued === "daily-cap") return issued;

  // NOTE: an agent row with this address is not someone's account to log into: it gets nothing,
  // like a cooldown, and the answer is the same.
  if (existing?.kind === "AGENT") return "account-exists";
  if (existing) {
    const locale = await savedLocaleOf(existing.id);
    await sendOrRetire(issued, () =>
      sendMail({
        to: email,
        ...withAccountLocale(locale, () =>
          signupAccountExistsEmail({
            email,
            loginUrl: siteUrl("/login"),
            resetUrl: siteUrl("/forgot-password"),
            origin,
          }),
        ),
      }),
    );
    return "account-exists";
  }
  await sendOrRetire(issued, () =>
    sendMail({
      to: email,
      ...signupCodeEmail({
        email,
        code: issued.code,
        minutes: SIGNUP_CODE_TTL_MINUTES,
        origin,
      }),
    }),
  );
  return "sent";
}

export type SignupOutcome =
  | { ok: true; user: AuthUser; passwordHash: string | null }
  | { ok: false; reason: "invalid-code" | "account-exists" };

class CodeSpent extends Error {}

// NOTE: the creation half of a sign-up, after a code matched: the code is spent and the account created
// in one transaction. `password` null is the sign-up by code alone (fazer-ai/projects#1028).
class AccountExistsMeanwhile extends Error {}

async function createAccountSpendingCode(
  email: string,
  match: { id: bigint },
  password: string | null,
  now: Date,
  invite: SignupInvite | null,
): Promise<SignupOutcome> {
  // NOTE: hashed before the transaction, so the slow part never holds the
  // code's row lock, and only after a match, so a wrong guess costs no bcrypt.
  const passwordHash = password === null ? null : await hashPassword(password);
  try {
    // NOTE: the person and their default agent are created in the same transaction that spends the
    // code (fazer-ai/projects#80), and a handle collision runs the whole of it again.
    return await withDerivedHandle(email, (handle) =>
      inNewAccountOrganization(
        (join) =>
          prisma.$transaction(async (tx) => {
            // NOTE: spending the code and creating the account commit together: an insert that fails
            // (a transient error, or the unique index on the address) rolls the code back, so the user
            // can retry it instead of being sent for another code.
            if (!(await spendCode(tx, match.id, now))) {
              return { ok: false, reason: "invalid-code" } as const;
            }
            const existing = await tx.user.findFirst({
              where: { email },
              select: { id: true },
            });
            // NOTE: Codex r4 on #1029. Thrown, not returned, so the code's spend rolls back with it: the
            // sign-in by code then signs the person in with the same code (`completeCodeSignIn`).
            if (existing) throw new AccountExistsMeanwhile();
            const user = await createPasswordUser(
              tx,
              join,
              email,
              handle,
              passwordHash,
            );
            return { ok: true, user, passwordHash } as const;
          }),
        { invite },
      ),
    );
  } catch (error) {
    if (error instanceof AccountExistsMeanwhile) {
      return { ok: false, reason: "account-exists" };
    }
    // NOTE: an account created by another channel (Google) between the check and the insert lands
    // on the unique index of the address, which aborts the transaction; any other failure is
    // re-thrown. Same re-resolve idiom as createGoogleUser.
    if (await getUserByEmail(email)) {
      return { ok: false, reason: "account-exists" };
    }
    throw error;
  }
}

// NOTE: the account is created only here, after a code from the inbox was
// spent, which is what keeps an address from being squatted before its owner
// arrives (#276). Every code failure is the same "invalid-code"; only someone
// holding a valid code learns that the address got an account meanwhile.
export async function completeSignup(
  rawEmail: string,
  code: string,
  password: string,
  now = new Date(),
  // NOTE: fazer-ai/projects#650. The open invite the sign-up came through, in whose organization
  // the account lands in `multi` instead of creating its own (`inNewAccountOrganization`).
  invite: SignupInvite | null = null,
): Promise<SignupOutcome> {
  const email = normalizeEmail(rawEmail);
  const match = await matchLiveCode(email, code, now);
  if (!match) return { ok: false, reason: "invalid-code" };
  return createAccountSpendingCode(email, match, password, now, invite);
}

// NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The password sign-up with
// ACCOUNT_VERIFICATION=admin, with no code. Through an invite the account is born verified: the administrator
// chose to send that link to that address. The link proves no mailbox, though (it may have been handed to
// someone else), so its password is marked unproven and goes when the address's owner proves it
// (fazer-ai/projects#1053, `dropUnprovenCredentials`). An address that already asked for an account and
// waits is verified by the invite the same way, with the password typed now. Without an invite the account
// is pending (`createPendingPasswordUser`): the row alone, which signs in nowhere until an administrator
// verifies it or its address is proven. Same gates as the coded sign-up, checked by the route.
export type UncodedSignupOutcome = SignupOutcome | { ok: true; pending: true };

export async function completeUncodedSignup(
  rawEmail: string,
  password: string,
  invite: SignupInvite | null,
): Promise<UncodedSignupOutcome> {
  const email = normalizeEmail(rawEmail);
  // NOTE: hashed before the address is looked up, so every answer costs the same bcrypt.
  const passwordHash = await hashPassword(password);
  const existing = await getUserByEmail(email);
  if (existing) {
    // NOTE: fazer-ai/projects#1053. Without an invite, an address that has an account gets the same
    // answer as any other, and nothing is written: the sign-up does not tell who is registered. The
    // holder of an invite for the address already knows it, and is told to sign in.
    if (!invite) return { ok: true, pending: true };
    if (existing.emailVerifiedAt !== null || isLoginBlocked(existing)) {
      return { ok: false, reason: "account-exists" };
    }
    const activated = await activatePendingAccount({
      userId: existing.id,
      expectedHash: existing.passwordHash,
      passwordHash,
      passwordUnproven: true,
      invite,
      // NOTE: Codex r1 on #1077. The route signs the person in, so it is their first login.
      signIn: true,
    });
    if (!activated) return { ok: false, reason: "account-exists" };
    return { ok: true, user: activated, passwordHash };
  }
  try {
    if (invite) {
      return await withDerivedHandle(email, (handle) =>
        inNewAccountOrganization(
          (join) =>
            prisma.$transaction(async (tx) => {
              const user = await createPasswordUser(
                tx,
                join,
                email,
                handle,
                passwordHash,
                true,
              );
              return { ok: true, user, passwordHash } as const;
            }),
          { invite },
        ),
      );
    }
    await withDerivedHandle(email, (handle) =>
      prisma.$transaction((tx) =>
        createPendingPasswordUser(tx, email, handle, passwordHash),
      ),
    );
    return { ok: true, pending: true };
  } catch (error) {
    // NOTE: a concurrent sign-up of the same address lands on the unique index, as in completeSignup.
    if (await getUserByEmail(email)) {
      return invite
        ? { ok: false, reason: "account-exists" }
        : { ok: true, pending: true };
    }
    throw error;
  }
}

export type SignInCodeRequestOutcome =
  "sent" | "signup-sent" | "nothing-sent" | "cooldown" | "daily-cap";

// NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032. The code of POST /auth/code: an address with an account that can sign
// in gets a sign-in code; one with no account gets a sign-up code when it may sign up (`mayCreate`,
// decided by the route from SIGNUP_ENABLED, the allowlists and an open invite); any other gets nothing.
// A row is created in every case, so the cooldown and the cap bound them alike, and the route answers
// the same whatever this returns, without waiting for it.
export async function requestSignInCode(
  rawEmail: string,
  mayCreate: boolean,
  now = new Date(),
  origin: RequestOrigin | null = null,
): Promise<SignInCodeRequestOutcome> {
  const email = normalizeEmail(rawEmail);
  const existing = await getUserByEmail(email);
  const maySignIn = existing?.kind === "HUMAN" && !isLoginBlocked(existing);
  const issued = await issueAddressCode(
    email,
    now,
    existing ? maySignIn : mayCreate,
  );
  if (issued === "cooldown" || issued === "daily-cap") return issued;

  if (existing) {
    if (!maySignIn) return "nothing-sent";
    const locale = await savedLocaleOf(existing.id);
    await sendOrRetire(issued, () =>
      sendMail({
        to: email,
        ...withAccountLocale(locale, () =>
          signInCodeEmail({
            email,
            code: issued.code,
            minutes: SIGNUP_CODE_TTL_MINUTES,
            origin,
          }),
        ),
      }),
    );
    return "sent";
  }
  if (!mayCreate) return "nothing-sent";
  await sendOrRetire(issued, () =>
    sendMail({
      to: email,
      ...signupCodeEmail({
        email,
        code: issued.code,
        minutes: SIGNUP_CODE_TTL_MINUTES,
        origin,
      }),
    }),
  );
  return "signup-sent";
}

export type CodeSignInOutcome =
  | { ok: true; kind: "existing"; user: AuthUser; passwordHash: string | null }
  | { ok: true; kind: "second-step"; twoFactorToken: string }
  | { ok: true; kind: "created"; user: AuthUser }
  | { ok: false; reason: "invalid-code" };

// NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032. Spends a code of POST /auth/code: an account that can sign in is signed
// in, or gets a pending login when two-step verification is on ("second-step"), and an address with
// no account gets one when it may sign up, with no password. Every other case is the same
// "invalid-code", so a guess learns nothing about the address.
export async function completeCodeSignIn(
  rawEmail: string,
  code: string,
  options: { mayCreate: boolean; invite: SignupInvite | null },
  now = new Date(),
): Promise<CodeSignInOutcome> {
  const email = normalizeEmail(rawEmail);
  const match = await matchLiveCode(email, code, now);
  if (!match) return { ok: false, reason: "invalid-code" };

  const signInExisting = async (): Promise<CodeSignInOutcome | null> => {
    const existing = await getUserByEmail(email);
    if (!existing) return null;
    if (existing.kind !== "HUMAN" || isLoginBlocked(existing)) {
      return { ok: false, reason: "invalid-code" };
    }
    const {
      passwordHash,
      emailVerifiedAt,
      pendingPasswordHash: _pending,
      passwordUnproven,
      ...user
    } = existing;
    // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The code proved the mailbox, so a
    // pending account is verified by it and born now, in the organization of the invite it came through
    // (fazer-ai/projects#1053); it held nothing, and the password whoever typed the address chose goes. A
    // verification landing in between makes this a no-op, and the sign-in fails like any other.
    if (emailVerifiedAt === null) {
      const activated = await activatePendingAccount({
        userId: user.id,
        expectedHash: passwordHash,
        passwordHash: null,
        signIn: true,
        invite: options.invite,
        // NOTE: fazer-ai/projects#1685. Spent with the activation: one that is refused (the invite's
        // organization suspended, the invite revoked) or fails leaves the code working.
        spend: async (tx) => {
          if (!(await spendCode(tx, match.id, now))) throw new CodeSpent();
        },
      }).catch((error: unknown) => {
        if (error instanceof CodeSpent) return null;
        throw error;
      });
      if (!activated) return { ok: false, reason: "invalid-code" };
      return { ok: true, kind: "created", user: activated };
    }
    // NOTE: fazer-ai/projects#1690. Signed under the password the account has in this transaction, never the
    // one the lookup above read.
    const signInNow = async (tx: Prisma.TransactionClient) => {
      const { passwordHash: hash } = await tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { passwordHash: true },
      });
      const twoFactorToken = (await isTwoFactorEnabled(user.id, tx))
        ? await startPendingLogin(
            { id: user.id, passwordHash: hash },
            now,
            "email",
            tx,
          )
        : null;
      return { hash, twoFactorToken };
    };
    // NOTE: fazer-ai/projects#1030. With two-step verification on, the pending login is created in the
    // transaction that spends the code: if it fails, the code still works.
    // NOTE: fazer-ai/projects#1053. The same proof drops a password an invite's link set with no code, and
    // the passkeys and second step added under it, before looking for a second step.
    // NOTE: fazer-ai/projects#1690. That drop waits for any other proof of the address, which spends the
    // codes still out. This one is spent and committed before the wait: it was good when it came, and holding
    // its row while waiting would deadlock with the other proof.
    let started: Awaited<ReturnType<typeof signInNow>> | null;
    if (passwordUnproven) {
      if (!(await spendCode(prisma, match.id, now)))
        return { ok: false, reason: "invalid-code" };
      await revokeBeforeProof(user.id);
      const proven = await prisma.$transaction(async (tx) => ({
        dropped: await dropUnprovenCredentials(tx, user.id),
        ...(await signInNow(tx)),
      }));
      if (proven.dropped) await cutUnprovenAccess(user.id);
      started = proven;
    } else {
      started = await prisma.$transaction(async (tx) =>
        (await spendCode(tx, match.id, now)) ? signInNow(tx) : null,
      );
    }
    if (!started) return { ok: false, reason: "invalid-code" };
    if (started.twoFactorToken !== null) {
      return {
        ok: true,
        kind: "second-step",
        twoFactorToken: started.twoFactorToken,
      };
    }
    return { ok: true, kind: "existing", user, passwordHash: started.hash };
  };

  const signedIn = await signInExisting();
  if (signedIn) return signedIn;
  if (!options.mayCreate) return { ok: false, reason: "invalid-code" };
  const created = await createAccountSpendingCode(
    email,
    match,
    null,
    now,
    options.invite,
  );
  if (created.ok) return { ok: true, kind: "created", user: created.user };
  // NOTE: Codex r4 on #1029. Another request created the account meanwhile (a second code verified at
  // the same time, or Google): the code was rolled back with the creation, so it signs that person in,
  // spent once, with the usual checks.
  if (created.reason === "account-exists") {
    return (await signInExisting()) ?? { ok: false, reason: "invalid-code" };
  }
  return { ok: false, reason: "invalid-code" };
}
