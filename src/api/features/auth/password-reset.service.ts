import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import {
  passwordChangedEmail,
  passwordResetCodeEmail,
} from "@/api/features/auth/auth.emails";
import {
  activatePendingAccount,
  getUserByEmail,
  hashPassword,
  updatePasswordHash,
} from "@/api/features/auth/auth.service";
import type { RequestOrigin } from "@/api/features/auth/request-origin";
import { savedLocaleOf } from "@/api/features/notifications/preferences.service";
import { signActionToken, verifyActionToken } from "@/api/lib/action-token";
import { withAccountLocale } from "@/api/lib/i18n";
import { sendMail } from "@/api/lib/mail";
import { passwordFingerprint } from "@/api/lib/password-fingerprint";
import prisma from "@/api/lib/prisma";
import config from "@/config";

// NOTE: the numbers below are the brute-force budget, and they only work
// together. A 6-digit code has a million values, so what keeps it from being
// guessed is how many guesses one ACCOUNT can get, whatever the number of IPs:
// MAX_ATTEMPTS per code times MAX_CODES_PER_DAY codes = 50 guesses a day (a
// miss is charged to every live code, see verifyPasswordResetCode), about
// a 0.005% chance per day of hitting a given account. The IP rate limit on
// these endpoints is a speed bump on top, not the protection. Raising either
// number raises that ceiling linearly. See docs/email.md.
export const PASSWORD_RESET_CODE_TTL_MINUTES = 15;
export const PASSWORD_RESET_MAX_ATTEMPTS = 5;
export const PASSWORD_RESET_MAX_CODES_PER_DAY = 10;
// NOTE: what the client counts down before offering "send again". The server
// accepts a new code a little earlier, so a click the moment the counter ends
// is never refused by clock skew or request latency (it would be refused
// silently: the answer is the same either way, so the user would just wait
// for a mail that never comes).
export const PASSWORD_RESET_RESEND_AFTER_SECONDS = 60;
const SERVER_COOLDOWN_MS = (PASSWORD_RESET_RESEND_AFTER_SECONDS - 10) * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// NOTE: the token /verify hands back, which /reset spends. Short, because it
// only has to last while the user types a new password.
export const PASSWORD_RESET_PURPOSE = "password-reset";
const RESET_TOKEN_TTL_SECONDS = 15 * 60;

const CODE_KEY = createHmac("sha256", config.jwtSecret)
  .update("password-reset-code")
  .digest();

// NOTE: keyed HMAC, not a plain hash: a leaked table would otherwise give up
// every live code in a millisecond (a million candidates). Bound to the user
// id so a hash never matches for another account.
function hashCode(userId: bigint, code: string): string {
  return createHmac("sha256", CODE_KEY)
    .update(`${userId}:${code}`)
    .digest("base64url");
}

function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export type PasswordResetRequestOutcome =
  "sent" | "no-account" | "cooldown" | "daily-cap";

// NOTE: the outcome is for logs and tests only. The endpoint answers the same
// thing whatever happens here, and does not wait for it, so neither the body
// nor the timing says whether an account exists.
export async function requestPasswordReset(
  email: string,
  now = new Date(),
  origin: RequestOrigin | null = null,
): Promise<PasswordResetRequestOutcome> {
  const user = await resettableUser(email);
  if (!user) return "no-account";

  const code = generateCode();
  const issued = await prisma.$transaction(async (tx) => {
    // NOTE: row lock on the user, so two concurrent requests for the same
    // account cannot both pass the cooldown and the daily cap below.
    await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${user.id} FOR UPDATE`;
    const latest = await tx.passwordResetCode.findFirst({
      where: { userId: user.id },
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
    const recent = await tx.passwordResetCode.count({
      where: { userId: user.id, createdAt: { gt: sinceYesterday } },
    });
    if (recent >= PASSWORD_RESET_MAX_CODES_PER_DAY) return "daily-cap" as const;

    await tx.passwordResetCode.deleteMany({
      where: { userId: user.id, createdAt: { lte: sinceYesterday } },
    });
    // NOTE: earlier codes stay live: a code dies only by expiring, being
    // used, a password change, or a failed send. Mail arrives late and out of order, and the person typing the
    // first code that showed up must not be told it was replaced.
    return tx.passwordResetCode.create({
      data: {
        userId: user.id,
        codeHash: hashCode(user.id, code),
        expiresAt: new Date(
          now.getTime() + PASSWORD_RESET_CODE_TTL_MINUTES * 60_000,
        ),
        createdAt: now,
      },
      select: { id: true },
    });
  });
  if (issued === "cooldown" || issued === "daily-cap") return issued;

  try {
    const locale = await savedLocaleOf(user.id);
    await sendMail({
      to: user.email,
      ...withAccountLocale(locale, () =>
        passwordResetCodeEmail({
          email: user.email,
          code,
          minutes: PASSWORD_RESET_CODE_TTL_MINUTES,
          origin,
        }),
      ),
    });
    return "sent";
  } catch (error) {
    // NOTE: a failed send retires the code but keeps its row. The code was
    // live (and guessable) while the send was pending, so its attempts and
    // its slot in the daily cap have to stay counted: deleting the row, as an
    // earlier version did, let a run of failed sends erase the accounting
    // behind the 50-guesses-a-day ceiling. The cost is that the user waits
    // out the cooldown before asking again.
    await prisma.passwordResetCode
      .updateMany({
        where: { id: issued.id, consumedAt: null },
        data: { consumedAt: new Date() },
      })
      .catch(() => {});
    throw error;
  }
}

// NOTE: the account a reset may act on: a person, active, with an address. Unlike bunfire, an
// account without a password is one too (fazer-ai/projects#632): it is how a Google account, an
// account whose hash from before #75 the migration dropped, or a row `bun set-admin` pre-created
// gets a password, and the code from the mailbox proves the address as it does for any reset.
async function resettableUser(email: string) {
  const user = await getUserByEmail(email);
  if (!user?.email || user.kind !== "HUMAN" || user.deactivatedAt) return null;
  return {
    id: user.id,
    email: user.email,
    passwordHash: user.passwordHash,
    pendingPasswordHash: user.pendingPasswordHash,
    emailVerifiedAt: user.emailVerifiedAt,
  };
}

// NOTE: what a reset token is bound to: the password, and for a pending account the one its sign-up chose,
// marked as pending (fazer-ai/projects#1053, Codex r4 on #1077). The pending password lives apart from
// `password_hash`, so the hash alone reads the same (none) before and after a proof that activates the
// account without one (Google, a mailed code): bound to it, a token taken while pending would still set a
// password after that proof. Any credential change in between kills the token.
function resetBinding(user: {
  passwordHash: string | null;
  pendingPasswordHash: string | null;
  emailVerifiedAt: Date | null;
}): string {
  return user.emailVerifiedAt === null
    ? passwordFingerprint(
        `pending:${user.pendingPasswordHash ?? user.passwordHash ?? ""}`,
      )
    : passwordFingerprint(user.passwordHash);
}

export type PasswordResetVerifyOutcome =
  { ok: true; resetToken: string } | { ok: false };

// NOTE: every failure is the same `{ ok: false }`: no account, no live code,
// a wrong code, an expired one, one out of attempts. Telling them apart would
// answer "does this account exist" to anyone with six wrong guesses.
export async function verifyPasswordResetCode(
  email: string,
  code: string,
  now = new Date(),
): Promise<PasswordResetVerifyOutcome> {
  const user = await resettableUser(email);
  const userId = user?.id ?? -1n;
  const live = await prisma.passwordResetCode.findMany({
    where: {
      userId,
      consumedAt: null,
      expiresAt: { gt: now },
      attempts: { lt: PASSWORD_RESET_MAX_ATTEMPTS },
    },
    select: { id: true, codeHash: true },
  });
  const actual = Buffer.from(hashCode(userId, code));
  const match = live.find(({ codeHash }) => {
    const expected = Buffer.from(codeHash);
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  });

  if (!user || live.length === 0) return { ok: false };

  if (!match) {
    // NOTE: a guess is tested against EVERY live code, so a miss is charged to
    // every one of them. Charging only one would multiply the budget by the
    // number of live codes: ten codes at five attempts each, every guess with
    // ten chances to hit. This way the account's ceiling stays 5 guesses per
    // code and 50 a day however many codes are out. Conditional, so
    // concurrent misses cannot push a code past the cap.
    await prisma.passwordResetCode.updateMany({
      where: {
        id: { in: live.map(({ id }) => id) },
        attempts: { lt: PASSWORD_RESET_MAX_ATTEMPTS },
      },
      data: { attempts: { increment: 1 } },
    });
    return { ok: false };
  }

  // NOTE: compare-and-swap on "still live", so the same code submitted twice
  // at once is spent once.
  const { count } = await prisma.passwordResetCode.updateMany({
    where: {
      id: match.id,
      consumedAt: null,
      attempts: { lt: PASSWORD_RESET_MAX_ATTEMPTS },
      expiresAt: { gt: now },
    },
    data: { consumedAt: now },
  });
  if (count !== 1) return { ok: false };

  const resetToken = await signActionToken(
    PASSWORD_RESET_PURPOSE,
    {
      sub: user.id.toString(),
      // NOTE: binds the token to the password it was issued under, so it is
      // single use (the reset changes the hash) and dies with any other
      // password change in between.
      pwd: resetBinding(user),
    },
    RESET_TOKEN_TTL_SECONDS,
  );
  return { ok: true, resetToken };
}

export type PasswordResetOutcome =
  { ok: true; user: { id: bigint; email: string } } | { ok: false };

export async function resetPassword(
  token: string,
  newPassword: string,
): Promise<PasswordResetOutcome> {
  const payload = await verifyActionToken(PASSWORD_RESET_PURPOSE, token);
  if (!payload || typeof payload.pwd !== "string") return { ok: false };

  let userId: bigint;
  try {
    userId = BigInt(payload.sub);
  } catch {
    return { ok: false };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      pendingPasswordHash: true,
      kind: true,
      deactivatedAt: true,
      emailVerifiedAt: true,
    },
  });
  if (!user?.email || user.kind !== "HUMAN" || user.deactivatedAt) {
    return { ok: false };
  }
  if (resetBinding(user) !== payload.pwd) {
    return { ok: false };
  }

  const newHash = await hashPassword(newPassword);
  // NOTE: compare-and-swap on the hash the token was checked against, so two
  // requests racing on the same token cannot both succeed.
  // NOTE: also spends the codes still out, in the same transaction (see
  // updatePasswordHash): left live, a second code from the same inbox would
  // undo the new password minutes later.
  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The code proved the address, so a
  // pending account is verified by the reset and born now, with the new password.
  const written =
    user.emailVerifiedAt === null
      ? (await activatePendingAccount({
          userId: user.id,
          expectedHash: user.passwordHash,
          passwordHash: newHash,
        })) !== null
      : await updatePasswordHash(user.id, user.passwordHash, newHash);
  if (!written) {
    return { ok: false };
  }
  return { ok: true, user: { id: user.id, email: user.email } };
}

export async function sendPasswordChangedNotice(
  user: { id: bigint; email: string },
  origin: RequestOrigin | null,
): Promise<void> {
  // NOTE: the language is not worth the notice: when it cannot be read, the request's is used.
  const locale = await savedLocaleOf(user.id).catch(() => null);
  await sendMail({
    to: user.email,
    ...withAccountLocale(locale, () =>
      passwordChangedEmail({
        email: user.email,
        resetUrl: `${config.publicUrl.replace(/\/$/, "")}/forgot-password`,
        origin,
      }),
    ),
  });
}
