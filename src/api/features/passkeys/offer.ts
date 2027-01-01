import { isTwoFactorEnabled } from "@/api/features/auth/two-factor.service";
import type { SignInMethod } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import config from "@/config";

// NOTE: one place for every number behind the passkey offer (bunfire#298, fazer-ai/projects#633). The
// cooldown and the cap are vendor guidance (Corbado: about 30 days, at most
// three tries), not research; tune them here.
export const PASSKEY_OFFER = {
  // NOTE: a derived project that does not want the nudge turns it off here.
  // It is a product decision made in code, not an operator setting.
  enabled: true,
  // NOTE: a password or Google sign-in this recent stands in for the proof
  // registering a passkey asks for, so the offer right after a login does not
  // ask for the password the person just typed.
  freshSignInMs: 5 * 60 * 1000,
  cooldownMs: 30 * 24 * 60 * 60 * 1000,
  maxDismissals: 3,
} as const;

type SignIn = { method: SignInMethod; at: Date } | null;

// NOTE: a passkey sign-in proves the device, not the account's credential, so
// it never stands in for the password: a stolen unlocked phone would otherwise
// plant a second passkey with nothing typed.
function isRecentSignIn(signIn: SignIn, now = new Date()): boolean {
  if (!signIn || signIn.method === "passkey") return false;
  const age = now.getTime() - signIn.at.getTime();
  return age >= 0 && age <= PASSKEY_OFFER.freshSignInMs;
}

// NOTE: whether a recent sign-in stands in for the proof registering a
// passkey asks for, as the account is now: a password-only sign-in proves
// less once two-step verification is on (turned on after it, or never asked
// because it was off), since a passkey signs in without the code. A sign-in
// through the code, or Google (which never asks for the code), does.
export async function recentSignInProves(
  userId: bigint,
  signIn: SignIn,
  now = new Date(),
): Promise<boolean> {
  if (!signIn || !isRecentSignIn(signIn, now)) return false;
  if (signIn.method === "google") return true;
  // NOTE: fazer-ai/projects#1032, as the template's #331. With password sign-in off, a session minted
  // from a password before the flip proves nothing, or it would plant a way in that outlives it.
  if (
    (signIn.method === "password" || signIn.method === "password+code") &&
    !config.passwordLoginEnabled
  ) {
    return false;
  }
  // NOTE: Codex r3 on #1029. A sign-in by code proves nothing once the code sign-in is off, as a password
  // sign-in proves nothing once passwords are off.
  if (
    (signIn.method === "email" || signIn.method === "email+code") &&
    !config.emailCodeLoginEnabled
  ) {
    return false;
  }
  if (signIn.method !== "password" && signIn.method !== "email") return true;
  return !(await isTwoFactorEnabled(userId));
}

// NOTE: fazer-ai/projects#1701. How long the sign-in still stands in for that proof: whole seconds, 0 when it
// does not. Seconds left and not a time, since the browser's clock may be off.
export async function recentSignInSecondsLeft(
  userId: bigint,
  signIn: SignIn,
  now = new Date(),
): Promise<number> {
  if (!signIn || !(await recentSignInProves(userId, signIn, now))) return 0;
  const left =
    signIn.at.getTime() + PASSKEY_OFFER.freshSignInMs - now.getTime();
  return Math.floor(left / 1000);
}

// NOTE: when the offer stands, until when: the end of the recent sign-in
// window, after which "Create passkey" would need the password again, so the
// card goes away with it.
export async function passkeyOfferWindow(
  userId: bigint,
  signIn: SignIn,
  now = new Date(),
): Promise<Date | null> {
  if (!signIn || !(await offerStands(userId, signIn, now))) return null;
  return new Date(signIn.at.getTime() + PASSKEY_OFFER.freshSignInMs);
}

// NOTE: offered only right after a password sign-in (a Google one already
// skips the password, and the issue scopes the nudge to password users), to
// an account with no passkey, outside the cooldown and under the cap.
async function offerStands(
  userId: bigint,
  signIn: SignIn,
  now: Date,
): Promise<boolean> {
  if (!PASSKEY_OFFER.enabled) return false;
  // NOTE: fazer-ai/projects#1032. The code by e-mail skips a password as well, so it gets the offer too.
  const viaPassword =
    signIn?.method === "password" ||
    signIn?.method === "password+code" ||
    signIn?.method === "email" ||
    signIn?.method === "email+code";
  if (!viaPassword || !(await recentSignInProves(userId, signIn, now))) {
    return false;
  }
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      passkeyPromptDismissedAt: true,
      passkeyPromptDismissCount: true,
      _count: { select: { passkeys: true } },
    },
  });
  if (!row || row._count.passkeys > 0) return false;
  if (row.passkeyPromptDismissCount >= PASSKEY_OFFER.maxDismissals)
    return false;
  const last = row.passkeyPromptDismissedAt;
  return !last || now.getTime() - last.getTime() > PASSKEY_OFFER.cooldownMs;
}

// NOTE: one refusal per cooldown. A retry after a lost response, or the same
// offer declined in two tabs, lands inside the cooldown and changes nothing,
// so it cannot spend the cap; the conditional write keeps two concurrent
// requests from both counting.
export async function dismissPasskeyOffer(userId: bigint, now = new Date()) {
  await prisma.user.updateMany({
    where: {
      id: userId,
      OR: [
        { passkeyPromptDismissedAt: null },
        {
          passkeyPromptDismissedAt: {
            lt: new Date(now.getTime() - PASSKEY_OFFER.cooldownMs),
          },
        },
      ],
    },
    data: {
      passkeyPromptDismissedAt: now,
      passkeyPromptDismissCount: { increment: 1 },
    },
  });
}
