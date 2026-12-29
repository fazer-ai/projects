import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@/../generated/prisma/client";
import {
  AUTH_USER_SELECT,
  clearTwoFactor,
  isLoginBlocked,
} from "@/api/features/auth/auth.service";
import {
  accountSubject,
  checkPasswordWithinBudget,
  PasswordBudgetExceededError,
} from "@/api/features/auth/password-budget.service";
import { signActionToken, verifyActionToken } from "@/api/lib/action-token";
import type { AuthUser } from "@/api/lib/auth";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import {
  passwordFingerprint,
  sessionPasswordMatches,
} from "@/api/lib/password-fingerprint";
import prisma from "@/api/lib/prisma";
import { generateTotpSecret, matchTotp, otpauthUri } from "@/api/lib/totp";
import config from "@/config";

// NOTE: the brute-force budget for the second step, the same model as the
// reset code (docs/email.md): what stops six digits from being guessed is how
// many guesses one ACCOUNT gets, whatever the number of IPs. A pending login
// dies after MAX_ATTEMPTS wrong codes; the account is refused once the wrong
// codes of the last day reach MAX_FAILURES_PER_DAY, which bounds an attacker
// who already has the password to about a 0.015% chance per day (50 guesses
// at a code valid for 3 steps, out of a million). Raising either number
// raises that ceiling linearly. See docs/two-factor.md. Ported from bunfire (fazer-ai/projects#633).
export const TWO_FACTOR_MAX_ATTEMPTS = 5;
export const TWO_FACTOR_MAX_FAILURES_PER_DAY = 50;
export const TWO_FACTOR_PENDING_TTL_SECONDS = 5 * 60;
export const RECOVERY_CODE_COUNT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

// NOTE: the token POST /auth/login hands back when a second factor is due.
// Its own derived key (see action-token.ts), so it can never pass as a
// session cookie, and the reverse.
export const TWO_FACTOR_LOGIN_PURPOSE = "login-2fa";

// NOTE: no 0/o, 1/l/i: a recovery code is read off paper. 31 symbols, 10 of
// them per code, about 49 bits, which is past guessing even without the
// attempt budget in front of it.
const RECOVERY_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const RECOVERY_LENGTH = 10;

const RECOVERY_KEY = createHmac("sha256", config.jwtSecret)
  .update("two-factor-recovery-code")
  .digest();

type Tx = Prisma.TransactionClient;

export class TwoFactorError extends Error {
  constructor(
    readonly code:
      | "noPassword"
      | "wrongPassword"
      | "alreadyEnabled"
      | "notEnabled"
      | "noEnrollment"
      | "invalidCode"
      | "locked"
      | "sessionChanged",
  ) {
    super(code);
    this.name = "TwoFactorError";
  }
}

function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function hashRecoveryCode(userId: bigint, code: string): string {
  return createHmac("sha256", RECOVERY_KEY)
    .update(`${userId}:${normalizeRecoveryCode(code)}`)
    .digest("base64url");
}

function generateRecoveryCode(): string {
  let code = "";
  for (let i = 0; i < RECOVERY_LENGTH; i++) {
    code += RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)];
  }
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

// NOTE: replaces the whole set, so a regeneration voids every earlier code.
async function issueRecoveryCodes(tx: Tx, userId: bigint): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    generateRecoveryCode(),
  );
  await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
  await tx.twoFactorRecoveryCode.createMany({
    data: codes.map((code) => ({
      userId,
      codeHash: hashRecoveryCode(userId, code),
    })),
  });
  return codes;
}

async function lockUser(tx: Tx, userId: bigint) {
  await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
  return tx.user.findUnique({
    where: { id: userId },
    select: {
      ...AUTH_USER_SELECT,
      deactivatedAt: true,
      passwordHash: true,
      totpSecret: true,
      totpEnabledAt: true,
      totpLastStep: true,
    },
  });
}

// NOTE: wrong codes of the last day, whatever the password. Counting only
// rows made under the current password would let anyone holding a session and
// the password refill the budget at will: a change from Settings needs no
// second factor and mints a new hash even for the same password.
async function failuresToday(
  tx: Tx,
  userId: bigint,
  now: Date,
): Promise<number> {
  const { _sum } = await tx.twoFactorChallenge.aggregate({
    where: { userId, createdAt: { gt: new Date(now.getTime() - DAY_MS) } },
    _sum: { attempts: true },
  });
  return _sum.attempts ?? 0;
}

// NOTE: checks a TOTP code (6 digits) or a recovery code (anything else)
// against a locked row, and spends it: a TOTP code moves the last accepted
// step, a recovery code is marked used. Caller holds the row lock, so two
// requests carrying the same code cannot both pass.
async function spendSecondFactor(
  tx: Tx,
  user: { id: bigint; totpSecret: string | null; totpLastStep: number | null },
  code: string,
  now: Date,
): Promise<boolean> {
  if (!user.totpSecret) return false;
  const trimmed = code.trim();
  if (/^\d{6}$/.test(trimmed)) {
    const secret = decryptJson<string>(user.totpSecret);
    const step = matchTotp(secret, trimmed, now, user.totpLastStep);
    if (step === null) return false;
    await tx.user.update({
      where: { id: user.id },
      data: { totpLastStep: step },
    });
    return true;
  }
  const expected = Buffer.from(hashRecoveryCode(user.id, trimmed));
  const live = await tx.twoFactorRecoveryCode.findMany({
    where: { userId: user.id, usedAt: null },
    select: { id: true, codeHash: true },
  });
  const match = live.find(({ codeHash }) => {
    const actual = Buffer.from(codeHash);
    return (
      actual.length === expected.length && timingSafeEqual(actual, expected)
    );
  });
  if (!match) return false;
  await tx.twoFactorRecoveryCode.update({
    where: { id: match.id },
    data: { usedAt: now },
  });
  return true;
}

// NOTE: a code typed in Settings (disable, regenerate, adding a passkey)
// spends the same daily budget as the login step, recorded as a one-off row:
// a stolen session plus the password must not get a second, unmetered place
// to guess codes.
async function verifyCodeForAccount(
  tx: Tx,
  user: {
    id: bigint;
    totpSecret: string | null;
    totpLastStep: number | null;
  },
  code: string,
  now: Date,
): Promise<void> {
  if (
    (await failuresToday(tx, user.id, now)) >= TWO_FACTOR_MAX_FAILURES_PER_DAY
  ) {
    throw new TwoFactorError("locked");
  }
  if (await spendSecondFactor(tx, user, code, now)) return;
  await chargeFailure(tx, user.id, now);
  throw new TwoFactorError("invalidCode");
}

// NOTE: a wrong code outside a pending login, as a one-off spent row.
async function chargeFailure(tx: Tx, userId: bigint, now: Date) {
  await tx.twoFactorChallenge.create({
    data: {
      userId,
      attempts: 1,
      expiresAt: now,
      consumedAt: now,
      createdAt: now,
    },
  });
}

// NOTE: errors thrown inside an interactive transaction roll it back, which
// would also roll back the failure row that is the whole point of charging
// one. So the transaction returns the outcome and the error is thrown after
// it commits.
async function runCharged<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const outcome = await prisma.$transaction(async (tx) => {
    try {
      return { ok: true as const, value: await fn(tx) };
    } catch (error) {
      if (error instanceof TwoFactorError) return { ok: false as const, error };
      throw error;
    }
  });
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

// NOTE: only a HUMAN row reaches here (the routes sit behind a session, which an agent never holds),
// and the `kind` filter keeps it that way should one ever call this directly.
async function requirePassword(userId: bigint, password: string) {
  const row = await prisma.user.findUnique({
    where: { id: userId, kind: "HUMAN" },
    select: { passwordHash: true },
  });
  if (!row?.passwordHash) throw new TwoFactorError("noPassword");
  // NOTE: fazer-ai/projects#1188 (fullstack-master#807). The password asked here is guessable like a
  // login, so it spends the same per-account budget: a stolen session cannot guess it here instead, and
  // an account over budget is refused even with the right one.
  const check = await checkPasswordWithinBudget(
    accountSubject(userId, row.passwordHash),
    password,
    row.passwordHash,
  );
  if (check.outcome === "limited") {
    throw new PasswordBudgetExceededError(check.wait);
  }
  if (check.outcome !== "ok") throw new TwoFactorError("wrongPassword");
  return row.passwordHash;
}

export async function getTwoFactorStatus(userId: bigint) {
  const [row, remaining] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { totpEnabledAt: true },
    }),
    prisma.twoFactorRecoveryCode.count({ where: { userId, usedAt: null } }),
  ]);
  const enabledAt = row?.totpEnabledAt ?? null;
  return {
    enabled: enabledAt !== null,
    enabledAt: enabledAt?.toISOString() ?? null,
    recoveryCodesRemaining: enabledAt ? remaining : 0,
  };
}

// NOTE: when two-step verification was turned on, or null while it is off. What a passkey
// registration records before it checks its proof (passkeys.service.ts).
export async function twoFactorEnabledAtOf(
  userId: bigint,
): Promise<Date | null> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { totpEnabledAt: true },
  });
  return row?.totpEnabledAt ?? null;
}

export async function isTwoFactorEnabled(
  userId: bigint,
  client: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<boolean> {
  const row = await client.user.findUnique({
    where: { id: userId },
    select: { totpEnabledAt: true },
  });
  return !!row?.totpEnabledAt;
}

// NOTE: asks for the password, because a stolen session that could turn 2FA
// on with its own authenticator would lock the owner out of password login.
// The secret waits in `totp_pending_secret` until a code from it confirms; a
// new start replaces it.
export async function startEnrollment(
  user: { id: bigint; email: string | null; handle: string },
  password: string,
) {
  await requirePassword(user.id, password);
  if (await isTwoFactorEnabled(user.id)) {
    throw new TwoFactorError("alreadyEnabled");
  }
  const secret = generateTotpSecret();
  await prisma.user.update({
    where: { id: user.id },
    data: { totpPendingSecret: encryptJson(secret) },
  });
  return {
    secret,
    otpauthUri: otpauthUri({
      secret,
      issuer: config.appName,
      account: user.email ?? user.handle,
    }),
  };
}

// NOTE: the code proves the authenticator holds the secret. Only then is 2FA
// on, the step that code belongs to is recorded (so it cannot be replayed at
// the first login) and the recovery codes are issued, returned here once and
// never again.
// NOTE: `sessionPwd` is the fingerprint of the session making the request,
// checked again under the lock: a confirmation that authenticated before a
// password change and reached the lock after it comes from a session the
// change revoked, and must not turn 2FA on or receive recovery codes.
export async function confirmEnrollment(
  userId: bigint,
  sessionPwd: string | null,
  code: string,
  now = new Date(),
): Promise<{ recoveryCodes: string[] }> {
  // NOTE: charged like every other code check: a stolen session finding an
  // enrollment left half done must not get an unmetered place to guess the
  // code that would turn 2FA on with the owner's pending secret.
  return runCharged(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
    const row = await tx.user.findUnique({
      where: { id: userId },
      select: {
        totpPendingSecret: true,
        totpEnabledAt: true,
        passwordHash: true,
      },
    });
    if (!row?.passwordHash) throw new TwoFactorError("noPassword");
    if (!sessionPasswordMatches(sessionPwd ?? undefined, row.passwordHash)) {
      throw new TwoFactorError("sessionChanged");
    }
    if (row.totpEnabledAt) throw new TwoFactorError("alreadyEnabled");
    if (!row.totpPendingSecret) throw new TwoFactorError("noEnrollment");
    if (
      (await failuresToday(tx, userId, now)) >= TWO_FACTOR_MAX_FAILURES_PER_DAY
    ) {
      throw new TwoFactorError("locked");
    }
    const step = matchTotp(
      decryptJson<string>(row.totpPendingSecret),
      code.trim(),
      now,
      null,
    );
    if (step === null) {
      await chargeFailure(tx, userId, now);
      throw new TwoFactorError("invalidCode");
    }
    await tx.user.update({
      where: { id: userId },
      data: {
        totpSecret: row.totpPendingSecret,
        totpPendingSecret: null,
        totpEnabledAt: now,
        totpLastStep: step,
      },
    });
    return { recoveryCodes: await issueRecoveryCodes(tx, userId) };
  });
}

export async function disableTwoFactor(
  userId: bigint,
  password: string,
  code: string,
  now = new Date(),
): Promise<void> {
  const passwordHash = await requirePassword(userId, password);
  await runCharged(async (tx) => {
    const user = await lockUser(tx, userId);
    if (!user?.totpEnabledAt) throw new TwoFactorError("notEnabled");
    // NOTE: a password change between the check above and the lock means
    // the password just typed is no longer the account's.
    if (user.passwordHash !== passwordHash) {
      throw new TwoFactorError("wrongPassword");
    }
    await verifyCodeForAccount(tx, user, code, now);
    await clearTwoFactor(tx, userId);
  });
}

export async function regenerateRecoveryCodes(
  userId: bigint,
  password: string,
  code: string,
  now = new Date(),
): Promise<{ recoveryCodes: string[] }> {
  const passwordHash = await requirePassword(userId, password);
  return runCharged(async (tx) => {
    const user = await lockUser(tx, userId);
    if (!user?.totpEnabledAt) throw new TwoFactorError("notEnabled");
    if (user.passwordHash !== passwordHash) {
      throw new TwoFactorError("wrongPassword");
    }
    await verifyCodeForAccount(tx, user, code, now);
    return { recoveryCodes: await issueRecoveryCodes(tx, userId) };
  });
}

// NOTE: for proofs that need the second factor on top of the password
// (adding a passkey, which signs in without it). No-op when 2FA is off.
export async function requireSecondFactorIfEnabled(
  userId: bigint,
  code: string | undefined,
  now = new Date(),
): Promise<void> {
  if (!(await isTwoFactorEnabled(userId))) return;
  if (!code) throw new TwoFactorError("invalidCode");
  await runCharged(async (tx) => {
    const user = await lockUser(tx, userId);
    if (!user?.totpEnabledAt) return;
    await verifyCodeForAccount(tx, user, code, now);
  });
}

// NOTE: called by /auth/login after the password checked out. The pending
// token names a challenge row (which counts the attempts) and carries the
// password fingerprint, so a password change in between voids it.
export async function startPendingLogin(
  user: { id: bigint; passwordHash: string | null },
  now = new Date(),
  // NOTE: fazer-ai/projects#1032. What the first step was (the password, or the code by e-mail of
  // EMAIL_CODE_LOGIN_ENABLED), carried to the cookie the second sets.
  firstStep: "password" | "email" = "password",
  // NOTE: fazer-ai/projects#1030. The transaction that spends the first step's code, so the pending login
  // and the spend commit together.
  outer?: Prisma.TransactionClient,
): Promise<string> {
  const pwd = passwordFingerprint(user.passwordHash);
  const create = async (tx: Prisma.TransactionClient) => {
    await tx.twoFactorChallenge.deleteMany({
      where: {
        userId: user.id,
        createdAt: { lte: new Date(now.getTime() - DAY_MS) },
      },
    });
    return tx.twoFactorChallenge.create({
      data: {
        userId: user.id,
        expiresAt: new Date(
          now.getTime() + TWO_FACTOR_PENDING_TTL_SECONDS * 1000,
        ),
        createdAt: now,
      },
      select: { id: true },
    });
  };
  const challenge = await (outer ? create(outer) : prisma.$transaction(create));
  return signActionToken(
    TWO_FACTOR_LOGIN_PURPOSE,
    { sub: user.id.toString(), cid: challenge.id, pwd, via: firstStep },
    TWO_FACTOR_PENDING_TTL_SECONDS,
  );
}

export type PendingLoginOutcome =
  | {
      ok: true;
      user: AuthUser;
      passwordHash: string | null;
      firstStep: "password" | "email";
    }
  | {
      ok: false;
      reason: "expired" | "invalidCode" | "locked" | "passwordOff";
    };

// NOTE: "expired" covers every way the pending login itself is dead (bad or
// expired token, password changed, 2FA turned off meanwhile, the token out of
// attempts, already used): the client starts over from the password.
export async function completePendingLogin(
  token: string,
  code: string,
  now = new Date(),
): Promise<PendingLoginOutcome> {
  const payload = await verifyActionToken(TWO_FACTOR_LOGIN_PURPOSE, token);
  if (
    !payload ||
    typeof payload.cid !== "string" ||
    typeof payload.pwd !== "string"
  ) {
    return { ok: false, reason: "expired" };
  }
  let userId: bigint;
  try {
    userId = BigInt(payload.sub);
  } catch {
    return { ok: false, reason: "expired" };
  }
  const { cid, pwd } = payload;
  const firstStep = payload.via === "email" ? "email" : "password";
  // NOTE: fazer-ai/projects#1032, as the template's #331. A pending login whose first step was the password
  // (a token from before `via`, too) dies with password sign-in: a restart that turned it off must not
  // let one finish. The route answers it with the password-off 403.
  if (firstStep === "password" && !config.passwordLoginEnabled) {
    return { ok: false, reason: "passwordOff" };
  }
  // NOTE: Codex r2 on #1029. Likewise a first step by e-mail code dies once the code sign-in is off
  // (EMAIL_CODE_LOGIN_ENABLED, which the boot ties to a mail provider), as `/auth/code/verify` then
  // refuses even a code already mailed.
  if (firstStep === "email" && !config.emailCodeLoginEnabled) {
    return { ok: false, reason: "expired" };
  }

  return prisma.$transaction(async (tx) => {
    const user = await lockUser(tx, userId);
    // NOTE: an account deactivated (or, by construction never, an agent) while the code was being
    // typed is a dead sign-in, the same answer as every other way it dies.
    // NOTE: fazer-ai/projects#1032. A first step by e-mail code needs no password on the account; one
    // by password still does, and the fingerprint below catches a password set or changed meanwhile.
    if (
      !user?.totpEnabledAt ||
      isLoginBlocked(user) ||
      (firstStep === "password" && !user.passwordHash)
    ) {
      return { ok: false, reason: "expired" } as const;
    }
    if (passwordFingerprint(user.passwordHash) !== pwd) {
      return { ok: false, reason: "expired" } as const;
    }
    const challenge = await tx.twoFactorChallenge.findUnique({
      where: { id: cid },
      select: {
        userId: true,
        attempts: true,
        expiresAt: true,
        consumedAt: true,
      },
    });
    if (
      !challenge ||
      challenge.userId !== userId ||
      challenge.consumedAt ||
      challenge.expiresAt <= now ||
      challenge.attempts >= TWO_FACTOR_MAX_ATTEMPTS
    ) {
      return { ok: false, reason: "expired" } as const;
    }
    if (
      (await failuresToday(tx, userId, now)) >= TWO_FACTOR_MAX_FAILURES_PER_DAY
    ) {
      return { ok: false, reason: "locked" } as const;
    }
    if (!(await spendSecondFactor(tx, user, code, now))) {
      await tx.twoFactorChallenge.update({
        where: { id: cid },
        data: { attempts: { increment: 1 } },
      });
      return { ok: false, reason: "invalidCode" } as const;
    }
    await tx.twoFactorChallenge.update({
      where: { id: cid },
      data: { consumedAt: now },
    });
    const {
      passwordHash,
      totpSecret,
      totpEnabledAt,
      totpLastStep,
      deactivatedAt,
      ...authUser
    } = user;
    return { ok: true, user: authUser, passwordHash, firstStep } as const;
  });
}
