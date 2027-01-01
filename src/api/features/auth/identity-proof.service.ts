import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import {
  PasswordBudgetExceededError,
  type PasswordBudgetWait,
} from "@/api/features/auth/password-budget.service";
import {
  isTwoFactorEnabled,
  requireSecondFactorIfEnabled,
  TwoFactorError,
} from "@/api/features/auth/two-factor.service";
import { recentSignInSecondsLeft } from "@/api/features/passkeys/offer";
import {
  loginWithPasskey,
  PasskeyError,
  proveAccountOwner,
} from "@/api/features/passkeys/passkeys.service";
import type { SignInMethod } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import config from "@/config";

// NOTE: fazer-ai/projects#1216 (docs/deletion.md, "Who asks proves who they are"). What a browser
// session gives besides its cookie before it schedules a deletion, so a stolen session or an unlocked
// computer does not start the count. The proof registering a passkey asks for (`proveAccountOwner`,
// the code when two-step verification is on, or a sign-in of the last 5 minutes), with a passkey of
// the account's own added.
export type IdentityProof = {
  password?: string;
  code?: string;
  googleCredential?: string;
  passkey?: { challengeId: string; response: AuthenticationResponseJSON };
};

type SignIn = { method: SignInMethod; at: Date } | null;

export type IdentityProofErrorCode =
  | "required"
  | "wrong_password"
  | "wrong_google"
  | "wrong_passkey"
  | "passkey_expired"
  | "wrong_code"
  | "code_locked"
  | "password_off"
  | "password_limited";

export class IdentityProofError extends Error {
  constructor(
    readonly code: IdentityProofErrorCode,
    readonly wait?: PasswordBudgetWait,
  ) {
    super(code);
    this.name = "IdentityProofError";
  }
}

// NOTE: what this account can be asked for, so the dialog shows only the ways it has.
export async function identityProofOptions(userId: bigint, signIn: SignIn) {
  const row = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      passwordHash: true,
      googleId: true,
      _count: { select: { passkeys: true } },
    },
  });
  const password = row.passwordHash !== null && config.passwordLoginEnabled;
  const recentSignInSeconds = await recentSignInSecondsLeft(userId, signIn);
  return {
    recentSignIn: recentSignInSeconds > 0,
    recentSignInSeconds,
    password,
    twoFactor: password && (await isTwoFactorEnabled(userId)),
    google: row.googleId !== null && config.googleOAuthEnabled,
    passkey: row._count.passkeys > 0,
  };
}

// NOTE: exactly one way is judged, the passkey first and then the password: a field sent next to it
// neither helps nor lets the second factor be skipped.
export async function proveIdentity(
  userId: bigint,
  proof: IdentityProof,
  verifyGoogle?: (credential: string) => Promise<{ sub: string }>,
): Promise<void> {
  if (proof.passkey) {
    let owner: { id: bigint };
    try {
      owner = await loginWithPasskey(
        proof.passkey.challengeId,
        proof.passkey.response,
      );
    } catch (error) {
      if (error instanceof PasskeyError)
        // NOTE: the challenge lasts 5 minutes and works once; the passkey itself is fine.
        throw new IdentityProofError(
          error.code === "challenge" ? "passkey_expired" : "wrong_passkey",
        );
      throw error;
    }
    if (owner.id !== userId) throw new IdentityProofError("wrong_passkey");
    return;
  }
  if (proof.password !== undefined) {
    if (!config.passwordLoginEnabled)
      throw new IdentityProofError("password_off");
    let proven: boolean;
    try {
      proven = await proveAccountOwner(userId, { password: proof.password });
    } catch (error) {
      if (error instanceof PasswordBudgetExceededError)
        throw new IdentityProofError("password_limited", error.wait);
      throw error;
    }
    if (!proven) throw new IdentityProofError("wrong_password");
    try {
      await requireSecondFactorIfEnabled(userId, proof.code);
    } catch (error) {
      if (!(error instanceof TwoFactorError)) throw error;
      throw new IdentityProofError(
        error.code === "locked" ? "code_locked" : "wrong_code",
      );
    }
    return;
  }
  // NOTE: no code after Google, as a Google sign-in asks for none.
  if (proof.googleCredential !== undefined) {
    const { googleCredential } = proof;
    if (await proveAccountOwner(userId, { googleCredential }, verifyGoogle))
      return;
    throw new IdentityProofError("wrong_google");
  }
  throw new IdentityProofError("required");
}
