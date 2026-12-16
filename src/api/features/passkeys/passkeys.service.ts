import { createHash } from "node:crypto";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import type { WebauthnChallengeType } from "@/../generated/prisma/client";
import {
  AUTH_USER_SELECT,
  isLoginBlocked,
} from "@/api/features/auth/auth.service";
import { verifyGoogleIdToken } from "@/api/features/auth/google.service";
import {
  accountSubject,
  checkPasswordWithinBudget,
  PasswordBudgetExceededError,
} from "@/api/features/auth/password-budget.service";
import { signActionToken, verifyActionToken } from "@/api/lib/action-token";
import { sessionPasswordMatches } from "@/api/lib/password-fingerprint";
import prisma from "@/api/lib/prisma";
import config from "@/config";

export { PASSKEY_NAME_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: the RP ID is the hostname of PUBLIC_URL and a passkey only works on
// the domain it was created for, so a wrong PUBLIC_URL breaks passkeys
// outright, and moving the app to another domain strands the existing ones
// (unless the new domain serves `/.well-known/webauthn`, Related Origin
// Requests). Read per call so a test can point it elsewhere.
function relyingParty() {
  const url = new URL(config.publicUrl);
  return { rpID: url.hostname, origin: url.origin };
}
// NOTE: stored as text; the browser only ever hands back values from this set.
type Transport = NonNullable<
  RegistrationResponseJSON["response"]["transports"]
>[number];

const RP_NAME = config.appName;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type PasskeyErrorCode =
  | "challenge"
  | "unknownPasskey"
  | "registrationRejected"
  | "notFound"
  | "sessionChanged"
  | "lastSignInMethod"
  | "counterRegressed";

export class PasskeyError extends Error {
  constructor(readonly code: PasskeyErrorCode) {
    super(code);
    this.name = "PasskeyError";
  }
}

// NOTE: the AAGUID says who keeps the passkey; the common ones, with the name
// the person sees on the device (passkey-authenticator-aaguids community
// list). Apple sends zeros, so for those the browser and OS stand in.
const PROVIDERS: Record<string, string> = {
  "fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "iCloud Keychain",
  "dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "iCloud Keychain",
  "ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Password Manager",
  "adce0002-35bc-c60a-648b-0b25f1f05503": "Chrome on Mac",
  "08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
  "9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
  "6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
  "bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
  "d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
  "53414d53-554e-4700-0000-000000000000": "Samsung Pass",
  "531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
  "b84e4048-15dc-4dd0-8640-f4f60813c8af": "NordPass",
  "0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6": "Keeper",
  "771b48fd-d3d4-4f74-9232-fc157ab0507a": "Edge on Mac",
};

// NOTE: only what tells two passkeys apart in a list, not a user-agent
// parser: the first browser and OS family the header names.
export function deviceFromUserAgent(userAgent: string | null) {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /Chrome\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : null;
  const os = /iPhone|iPad/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : null;
  return { browser, os };
}

/** Who keeps the passkey, or the device it was created from. */
export function passkeyProvider(
  aaguid: string | undefined,
  device: { browser: string | null; os: string | null },
) {
  const known = aaguid ? PROVIDERS[aaguid.toLowerCase()] : undefined;
  if (known) return known;
  const { browser, os } = device;
  if (browser && os) return `${browser} · ${os}`;
  return browser ?? os ?? null;
}

async function storeChallenge(
  type: WebauthnChallengeType,
  challenge: string,
  userId: bigint,
  twoFactorEnabledAt: Date | null,
) {
  const now = new Date();
  // NOTE: opportunistic sweep; the index on `expires_at` keeps it cheap.
  await prisma.webauthnChallenge.deleteMany({
    where: { expiresAt: { lt: now } },
  });
  const row = await prisma.webauthnChallenge.create({
    data: {
      type,
      challenge,
      userId,
      twoFactorEnabledAt,
      expiresAt: new Date(now.getTime() + CHALLENGE_TTL_MS),
    },
  });
  return row.id;
}

// NOTE: single use: the row is deleted before anything is verified, so a
// replayed response has no challenge left to match, and the type and owner
// are checked after the delete, so a challenge presented on the wrong path is
// spent too.
async function consumeChallenge(
  id: string,
  types: readonly WebauthnChallengeType[],
  userId: bigint,
) {
  const row = await prisma.webauthnChallenge
    .delete({ where: { id } })
    .catch((error) => {
      // NOTE: only a missing row (unknown or already spent) is a bad
      // challenge; a database failure is a 5xx, not "the time ran out".
      if ((error as { code?: string }).code === "P2025") return null;
      throw error;
    });
  if (
    !row ||
    !types.includes(row.type) ||
    row.userId !== userId ||
    row.expiresAt.getTime() < Date.now()
  ) {
    throw new PasskeyError("challenge");
  }
  return {
    challenge: row.challenge,
    type: row.type,
    twoFactorEnabledAt: row.twoFactorEnabledAt,
  };
}

// NOTE: the account's WebAuthn user handle (base64url of 32 random bytes),
// created on its first registration and the same for every passkey after,
// which is what lets an authenticator keep one passkey per account. Random
// rather than the account id: see `webauthnUserHandle` in the schema. Set
// with a conditional write, so two concurrent first registrations agree.
async function userHandleOf(userId: bigint): Promise<string> {
  await prisma.user.updateMany({
    where: { id: userId, webauthnUserHandle: null },
    data: {
      webauthnUserHandle: isoBase64URL.fromBuffer(
        crypto.getRandomValues(new Uint8Array(32)),
      ),
    },
  });
  const row = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { webauthnUserHandle: true },
  });
  return row.webauthnUserHandle as string;
}

export type OwnerProof = { password?: string; googleCredential?: string };

// NOTE: a session alone does not register a passkey. A stolen cookie is
// revoked by a password change, but a passkey its holder registered would
// survive that change and every reset of a verified address, so registering
// asks for the credential the account already has, as GitHub's sudo mode
// does: the current password, or a fresh Google sign-in for the account's
// own Google identity (or a sign-in of the last 5 minutes, see offer.ts).
// `verifyGoogle` is injectable so a test can stand in for Google's JWKS.
export async function proveAccountOwner(
  userId: bigint,
  proof: OwnerProof,
  verifyGoogle: (credential: string) => Promise<{ sub: string }> = (c) =>
    verifyGoogleIdToken(c),
): Promise<boolean> {
  const row = await prisma.user.findUnique({
    where: { id: userId, kind: "HUMAN" },
    select: { passwordHash: true, googleId: true },
  });
  if (!row) return false;
  if (proof.password !== undefined && row.passwordHash) {
    // NOTE: fazer-ai/projects#1188 (fullstack-master#807). The current password here spends the
    // per-account budget like a login, so a stolen session cannot guess it on this route.
    const check = await checkPasswordWithinBudget(
      accountSubject(userId, row.passwordHash),
      proof.password,
      row.passwordHash,
    );
    if (check.outcome === "limited") {
      throw new PasswordBudgetExceededError(check.wait);
    }
    return check.outcome === "ok";
  }
  if (
    proof.googleCredential !== undefined &&
    row.googleId &&
    config.googleOAuthEnabled
  ) {
    try {
      const profile = await verifyGoogle(proof.googleCredential);
      return profile.sub === row.googleId;
    } catch {
      return false;
    }
  }
  return false;
}

// NOTE: `conditional` asks for the browser's silent upgrade after a password
// sign-in (`mediation: "conditional"`), which creates the passkey without a
// prompt, so user verification is only preferred and the challenge is typed
// to let the response skip presence and verification. Every sign-in with that
// passkey still requires verification.
export async function registrationOptions(
  user: {
    id: bigint;
    email: string | null;
    handle: string;
    name: string | null;
  },
  {
    conditional = false,
    twoFactorEnabledAt,
  }: {
    conditional?: boolean;
    // NOTE: when 2FA was on as the caller read it before checking the proof; see
    // `twoFactorEnabledAt` on WebauthnChallenge.
    twoFactorEnabledAt: Date | null;
  },
) {
  const existing = await prisma.passkey.findMany({
    where: { userId: user.id },
    select: { id: true, transports: true },
  });
  const { rpID } = relyingParty();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: user.email ?? user.handle,
    userDisplayName: user.name ?? user.email ?? user.handle,
    userID: isoBase64URL.toBuffer(await userHandleOf(user.id)),
    // NOTE: the browser refuses to create a second passkey for this account
    // on an authenticator that already holds one (InvalidStateError).
    excludeCredentials: existing.map((p) => ({
      id: p.id,
      transports: p.transports as Transport[],
    })),
    authenticatorSelection: {
      residentKey: "required",
      userVerification: conditional ? "preferred" : "required",
    },
  });
  const challengeId = await storeChallenge(
    conditional ? "CONDITIONAL_REGISTRATION" : "REGISTRATION",
    options.challenge,
    user.id,
    twoFactorEnabledAt,
  );
  return { challengeId, options };
}

// NOTE: `sessionPwd` is the password fingerprint of the session asking, which
// is re-checked against the row under a lock before the insert. Taking an
// unproven address back (Google linking that drops the password, a reset by
// code) changes the hash under that same row lock, so a registration started
// before a password reset either lands first or lands after and finds its
// session revoked. The lock also re-reads `kind` (only a HUMAN holds passkeys) and when two-step
// verification was turned on.
export async function registerPasskey(
  userId: bigint,
  sessionPwd: string | null,
  challengeId: string,
  response: RegistrationResponseJSON,
  name: string | undefined,
  device: { browser: string | null; os: string | null },
) {
  const {
    challenge: expectedChallenge,
    type,
    twoFactorEnabledAt,
  } = await consumeChallenge(
    challengeId,
    ["REGISTRATION", "CONDITIONAL_REGISTRATION"],
    userId,
  );
  const silent = type === "CONDITIONAL_REGISTRATION";
  const { rpID, origin } = relyingParty();
  let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserPresence: !silent,
      requireUserVerification: !silent,
    });
  } catch {
    throw new PasskeyError("registrationRejected");
  }
  if (!verification.verified) throw new PasskeyError("registrationRejected");
  const info = verification.registrationInfo;
  try {
    return await prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<
        {
          password_hash: string | null;
          kind: string;
          deactivated_at: Date | null;
          totp_enabled_at: Date | null;
        }[]
      >`
        SELECT password_hash, kind::text AS kind, deactivated_at, totp_enabled_at FROM users
        WHERE id = ${userId} FOR UPDATE`;
      if (
        row?.kind !== "HUMAN" ||
        row.deactivated_at !== null ||
        // NOTE: the same reading as the session itself (Codex r2 on fazer-ai/projects#633): a
        // token issued before sessions carried `pwd` counts as "no password".
        !sessionPasswordMatches(sessionPwd ?? undefined, row.password_hash)
      ) {
        throw new PasskeyError("sessionChanged");
      }
      // NOTE: Codex r1 and r2 on fazer-ai/projects#633. The options were proven against the
      // account's two-step verification as it was read before the proof: off asked for no code. If
      // the row says anything else now (turned on meanwhile, or off and on again), this challenge
      // could plant a passkey that skips the code for good, so it is spent and refused, and the
      // person asks again.
      if (
        row.totp_enabled_at !== null &&
        row.totp_enabled_at.getTime() !== twoFactorEnabledAt?.getTime()
      ) {
        throw new PasskeyError("challenge");
      }
      return tx.passkey.create({
        data: {
          id: info.credential.id,
          userId,
          publicKey: Buffer.from(info.credential.publicKey),
          counter: BigInt(info.credential.counter),
          transports: info.credential.transports ?? [],
          deviceType: info.credentialDeviceType,
          backedUp: info.credentialBackedUp,
          name: name?.trim() || null,
          provider: passkeyProvider(info.aaguid, device),
        },
        select: PASSKEY_SELECT,
      });
    });
  } catch (error) {
    // NOTE: P2002 is a credential id already stored, which `excludeCredentials`
    // should have stopped in the browser; the same refusal either way.
    if ((error as { code?: string }).code === "P2002") {
      throw new PasskeyError("registrationRejected");
    }
    throw error;
  }
}

// NOTE: a sign-in challenge is not stored: it travels as a signed token (its
// own key derived from JWT_SECRET, 5 minutes), because /login asks for one on
// every view to start the autofill request, and a row per page view would be
// a write any crawler can make. Single use is kept at the other end:
// `spendLoginChallenge` records the challenge before the response is
// verified. A registration challenge stays a row (it belongs to an account
// and is asked for once, behind a password).
const LOGIN_CHALLENGE_PURPOSE = "webauthn-login-challenge";

export async function loginOptions({
  now = Date.now(),
}: {
  now?: number;
} = {}) {
  // NOTE: no `allowCredentials`: the browser offers this domain's passkeys
  // (discoverable credentials), so nobody types an email, which also does not
  // reveal which emails have an account.
  const { rpID } = relyingParty();
  const options = await generateAuthenticationOptions({
    rpID,
    userVerification: "required",
  });
  const challengeId = await signActionToken(
    LOGIN_CHALLENGE_PURPOSE,
    { sub: "login", challenge: options.challenge },
    CHALLENGE_TTL_MS / 1000,
    { now },
  );
  return { challengeId, options };
}

// NOTE: refuses a token that is not a live sign-in challenge (forged, expired,
// a registration's id), then inserts the challenge's hash BEFORE anything is
// verified: a replayed response, or a second request racing the first, hits
// the primary key, and a rejected response spends its challenge too. The
// row lives until the token would have expired; older ones are swept here.
async function spendLoginChallenge(challengeId: string, now: number) {
  const claims = await verifyActionToken(LOGIN_CHALLENGE_PURPOSE, challengeId, {
    now,
  });
  if (
    claims?.sub !== "login" ||
    typeof claims.challenge !== "string" ||
    typeof claims.exp !== "number"
  ) {
    throw new PasskeyError("challenge");
  }
  // NOTE: the sweep and the insert both read the DATABASE clock, and the
  // insert refuses a challenge that has expired by it. That is what makes the
  // sweep safe: a marker is removed only once its challenge is past expiry,
  // and from then on no request can record that challenge again, however long
  // it waited between its own checks and the insert (a replay racing a sweep
  // would otherwise find the marker gone and sign in a second time). Duplicate
  // or expired, the insert writes nothing and the challenge is refused.
  await prisma.$executeRaw`
    DELETE FROM webauthn_consumed_challenges
    WHERE expires_at < now()`;
  // NOTE: `expires_at` is a `timestamptz` here (bunfire's is a UTC wall clock, which it converts
  // with AT TIME ZONE 'UTC'). Every side stays an instant, so the session's zone and a DST change
  // cannot move a marker's expiry (Codex r4 on fazer-ai/projects#633).
  const recorded = await prisma.$executeRaw`
    INSERT INTO webauthn_consumed_challenges (challenge_hash, expires_at)
    SELECT hash, expires_at FROM (
      SELECT ${createHash("sha256").update(claims.challenge).digest("hex")} AS hash,
             to_timestamp(${claims.exp}) AS expires_at
    ) AS spent
    WHERE expires_at > now()
    ON CONFLICT (challenge_hash) DO NOTHING`;
  if (recorded !== 1) throw new PasskeyError("challenge");
  // NOTE: `now()` above is when the INSERT started, and an insert can wait on
  // the unique index for a sweep deleting the original's marker to commit,
  // then go through on a time read before that sweep. Re-reading the clock
  // AFTER the insert closes it: a sweep only removes a marker past expiry, so
  // an insert that had to wait for one finds the challenge expired here.
  const [clock] = await prisma.$queryRaw<{ live: boolean }[]>`
    SELECT clock_timestamp() < to_timestamp(${claims.exp}) AS live`;
  if (!clock?.live) throw new PasskeyError("challenge");
  return claims.challenge;
}

// NOTE: `now` is the clock a test injects; production passes none.
export async function loginWithPasskey(
  challengeId: string,
  response: AuthenticationResponseJSON,
  { now = Date.now() }: { now?: number } = {},
) {
  const expectedChallenge = await spendLoginChallenge(challengeId, now);
  const passkey = await prisma.passkey.findUnique({
    where: { id: response.id },
    include: {
      user: {
        select: {
          ...AUTH_USER_SELECT,
          deactivatedAt: true,
          passwordHash: true,
          webauthnUserHandle: true,
        },
      },
    },
  });
  if (!passkey) throw new PasskeyError("unknownPasskey");
  // NOTE: without `allowCredentials` WebAuthn requires the `userHandle` to be
  // present and to be the credential owner's; the library only checks the
  // field's type, the binding is the application's.
  const userHandle = response.response.userHandle;
  if (!userHandle || userHandle !== passkey.user.webauthnUserHandle) {
    throw new PasskeyError("unknownPasskey");
  }
  // NOTE: fazer-ai/projects#633. A deactivated account (or an agent, which never registers one)
  // does not sign in by passkey either: the same generic refusal as an unknown passkey, before the
  // counter moves.
  if (isLoginBlocked(passkey.user)) throw new PasskeyError("unknownPasskey");
  const { rpID, origin } = relyingParty();
  let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: {
        id: passkey.id,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: Number(passkey.counter),
        transports: passkey.transports as Transport[],
      },
    });
  } catch {
    throw new PasskeyError("unknownPasskey");
  }
  if (!verification.verified) throw new PasskeyError("unknownPasskey");
  // NOTE: a compare-and-swap on the counter: two concurrent logins cannot
  // write out of order and move it backwards, which would hide a cloned
  // credential. The one that loses re-reads and retries while its counter is
  // still ahead of what was stored meanwhile (two tabs signing in at once);
  // a counter at or behind the stored one is refused. An authenticator that
  // never counts (always 0) has nothing to compare and always writes.
  const newCounter = BigInt(verification.authenticationInfo.newCounter);
  let expected = passkey.counter;
  for (let attempt = 0; ; attempt++) {
    // NOTE: an `if`, not `Math.max`: both are BigInt, and Math.max throws a TypeError on one.
    let counter = expected;
    if (newCounter > expected) counter = newCounter;
    const written = await prisma.passkey.updateMany({
      where: { id: passkey.id, counter: expected },
      data: {
        counter,
        backedUp: verification.authenticationInfo.credentialBackedUp,
        lastUsedAt: new Date(),
      },
    });
    if (written.count === 1) break;
    const current = await prisma.passkey.findUnique({
      where: { id: passkey.id },
      select: { counter: true },
    });
    if (!current) throw new PasskeyError("unknownPasskey");
    const counterless = newCounter === 0n && current.counter === 0n;
    if ((!counterless && newCounter <= current.counter) || attempt >= 4) {
      throw new PasskeyError("counterRegressed");
    }
    expected = current.counter;
  }
  const {
    webauthnUserHandle: _,
    deactivatedAt: _deactivated,
    ...user
  } = passkey.user;
  return user;
}

const PASSKEY_SELECT = {
  id: true,
  name: true,
  provider: true,
  createdAt: true,
  lastUsedAt: true,
} as const;

export async function listPasskeys(userId: bigint) {
  return prisma.passkey.findMany({
    where: { userId },
    select: PASSKEY_SELECT,
    orderBy: { createdAt: "asc" },
  });
}

// NOTE: scoped by (id, userId): another account's passkey is not found.
export async function renamePasskey(
  userId: bigint,
  id: string,
  name: string | null,
) {
  const { count } = await prisma.passkey.updateMany({
    where: { id, userId },
    data: { name: name?.trim() || null },
  });
  if (count === 0) throw new PasskeyError("notFound");
}

// NOTE: scoped by (id, userId): another account's passkey is not found.
// Refuses to remove the last passkey of an account that has no other way in
// right now: no password, and no Google identity or Google sign-in turned off
// on this deployment (GOOGLE_CLIENT_ID unset). The user row is locked first,
// so two concurrent removals of the last two passkeys cannot both pass the
// count.
export async function removePasskey(userId: bigint, id: string) {
  await prisma.$transaction(async (tx) => {
    const [user] = await tx.$queryRaw<
      { password_hash: string | null; google_id: string | null }[]
    >`SELECT password_hash, google_id FROM users WHERE id = ${userId} FOR UPDATE`;
    const target = await tx.passkey.findFirst({
      where: { id, userId },
      select: { id: true },
    });
    if (!user || !target) throw new PasskeyError("notFound");
    // NOTE: fazer-ai/projects#1032, as the template's #331. A stored password counts only while password
    // sign-in is on: off, it signs in nowhere.
    // NOTE: fazer-ai/projects#1032 (Codex r10 on #1036). The code by email signs any person in while it
    // is on (EMAIL_CODE_LOGIN_ENABLED), so it is another way in too.
    const otherWayIn =
      (user.password_hash !== null && config.passwordLoginEnabled) ||
      (user.google_id !== null && config.googleOAuthEnabled) ||
      (config.emailCodeLoginEnabled && config.mail.enabled);
    if (!otherWayIn && (await tx.passkey.count({ where: { userId } })) <= 1) {
      throw new PasskeyError("lastSignInMethod");
    }
    await tx.passkey.delete({ where: { id } });
  });
}
