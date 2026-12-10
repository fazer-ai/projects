import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  activatePendingAccount,
  createGoogleUser,
  createInitialAdminFromGoogle,
  getUserByEmail,
  getUserByGoogleId,
  isEmailAllowedToSignup,
  isLoginBlocked,
  linkGoogleIdToUser,
  SetupAlreadyCompleteError,
  setGooglePicture,
} from "@/api/features/auth/auth.service";
import {
  completeSetup,
  isSetupRequired,
  refreshSetupState,
  verifySetupToken,
} from "@/api/features/auth/setup.service";
import { googlePictureFromClaim } from "@/api/features/core/principals/avatar";
import { inviteOrganizationForSignup } from "@/api/features/organizations/invites.service";
import type { AuthUser } from "@/api/lib/auth";
import logger from "@/api/lib/logger";
import config from "@/config";
import type { NewOrganizationInput } from "@/shared/organizations";

// NOTE: what a Google sign-in carries besides the credential: the setup token of the first-run
// bootstrap, the invite it came through, and the organization the setup screen asked for
// (fazer-ai/projects#851), used only by the bootstrap.
export type GoogleSignInOptions = {
  setupToken?: string;
  inviteToken?: string;
  organization?: NewOrganizationInput | null;
};

// NOTE: One key set per URL, built on first use: `config.google.jwksUrl` is read at sign-in time so
// the integration suite can point it at a local fake, and the set keeps jose's cache across sign-ins.
let jwks: { url: string; set: ReturnType<typeof createRemoteJWKSet> } | null =
  null;
function googleJwks() {
  const url = config.google.jwksUrl;
  if (jwks?.url !== url) {
    jwks = { url, set: createRemoteJWKSet(new URL(url)) };
  }
  return jwks.set;
}

// NOTE: In popup mode the code is bound to the origin of the page that called `initCodeClient`, and
// the exchange must send that origin as `redirect_uri` (developers.google.com/identity/oauth2/web/
// guides/use-code-model). The page is served from PUBLIC_URL or, since fazer-ai/projects#879, from
// an alias of it (PUBLIC_URL_ALIASES), where an MCP client's authorization now signs the person in.
// The caller passes the origin `originOf` picked, which is always one of the configured origins and
// never a request header taken as written; with none, PUBLIC_URL's. Without PUBLIC_URL, config falls
// back to http://localhost:3000, which Google refuses for any other page: the sign-in fails closed
// (401), it never exchanges a code for an origin the operator did not configure.
const popupRedirectUri = (origin?: string) =>
  new URL(origin ?? config.publicUrl).origin;
const TOKEN_TIMEOUT_MS = 10_000;
// NOTE: short, because the sign-in waits on it and a picture is not worth a slow login.
const USERINFO_TIMEOUT_MS = 3_000;

const GOOGLE_ISSUERS = [
  "accounts.google.com",
  "https://accounts.google.com",
] as const;

export interface GoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  // NOTE: fazer-ai/projects#208. The `picture` claim, already checked by `googlePictureFromClaim`.
  // Absent and null mean the same thing: the account has no picture, and the stored one is cleared.
  picture?: string | null;
}

export class GoogleEmailNotVerifiedError extends Error {
  constructor() {
    super("Google account email is not verified");
    this.name = "GoogleEmailNotVerifiedError";
  }
}

// NOTE: covers the address AND its domain since the gate became a union, which
// is why this is not named after the domain any more.
export class GoogleEmailNotAllowedError extends Error {
  constructor() {
    super("Google account email is not allowed to register");
    this.name = "GoogleEmailNotAllowedError";
  }
}

export class GoogleIdMismatchError extends Error {
  constructor() {
    super("Email is already linked to a different Google account");
    this.name = "GoogleIdMismatchError";
  }
}

export class GoogleRegistrationDisabledError extends Error {
  constructor() {
    super("New account registration is disabled");
    this.name = "GoogleRegistrationDisabledError";
  }
}

export class GoogleSetupTokenInvalidError extends Error {
  constructor() {
    super("Invalid or missing setup token for first-run Google bootstrap");
    this.name = "GoogleSetupTokenInvalidError";
  }
}

// NOTE: The account exists but may not sign in: it is deactivated, or it is an AGENT row (which
// never holds a Google identity in practice, but the guard is cheap). Mapped to the generic 401 by
// the controller, like every other refusal that would otherwise say something about the account.
// NOTE: Google's token endpoint refused the code: reused, expired, issued to another client or for
// another redirect URI. Mapped to the generic 401 like an ID token that does not verify.
export class GoogleCodeExchangeError extends Error {
  constructor(status: number) {
    super(`Google token endpoint refused the code (${status})`);
    this.name = "GoogleCodeExchangeError";
  }
}

export class GoogleAccountBlockedError extends Error {
  constructor() {
    super("Account may not sign in");
    this.name = "GoogleAccountBlockedError";
  }
}

export async function verifyGoogleIdToken(
  credential: string,
): Promise<GoogleProfile> {
  // NOTE: Defense-in-depth. The /google route is conditionally registered when
  // googleOAuthEnabled is true, but this guard removes any ambiguity if the
  // function is reached via tests, refactors, or mutated config.
  if (!config.googleClientId) {
    throw new Error("Google OAuth is not configured");
  }
  const { payload } = await jwtVerify(credential, googleJwks(), {
    issuer: [...GOOGLE_ISSUERS],
    audience: config.googleClientId,
  });

  const sub = payload.sub;
  const email = payload.email;
  if (typeof sub !== "string" || typeof email !== "string") {
    throw new Error("Google ID token missing required claims");
  }

  return {
    sub,
    email,
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === "string" ? payload.name : null,
    picture: googlePictureFromClaim(payload.picture),
  };
}

interface GoogleTokens {
  idToken: string;
  accessToken: string;
}

// NOTE: fazer-ai/projects#239. The code the GIS code client handed the browser, exchanged with the
// client secret. A 4xx is Google refusing this code, which is the caller's problem (401); anything
// else (a 5xx, the network, a timeout) is an operational failure and surfaces as one. The request
// body carries the secret, so nothing here logs it or puts it in an error.
async function exchangeGoogleCode(
  code: string,
  origin?: string,
): Promise<GoogleTokens> {
  const response = await fetch(config.google.tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.googleClientId,
      client_secret: config.googleClientSecret,
      redirect_uri: popupRedirectUri(origin),
      grant_type: "authorization_code",
    }).toString(),
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  if (response.status >= 400 && response.status < 500) {
    throw new GoogleCodeExchangeError(response.status);
  }
  if (!response.ok) {
    throw new Error(`Google token endpoint answered ${response.status}`);
  }
  const body = (await response.json()) as Record<string, unknown>;
  if (
    typeof body.id_token !== "string" ||
    typeof body.access_token !== "string"
  ) {
    throw new GoogleCodeExchangeError(response.status);
  }
  return { idToken: body.id_token, accessToken: body.access_token };
}

// NOTE: The account's picture from `userinfo`, which carries it even when the ID token leaves it out
// (a custom photo whose URL runs to about 1,900 characters, measured on production). `undefined`
// means "unknown": the request failed, timed out, or answered for another account, and the stored
// picture is then left alone rather than cleared. A picture that is present but fails the host or
// length check is null, exactly like the claim.
async function fetchGooglePicture(
  accessToken: string,
  sub: string,
): Promise<string | null | undefined> {
  try {
    const response = await fetch(config.google.userinfoUrl, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(USERINFO_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Record<string, unknown>;
    if (body.sub !== sub) return undefined;
    return googlePictureFromClaim(body.picture);
  } catch {
    return undefined;
  }
}

// NOTE: The code flow end to end: exchange, then the SAME verification as the ID-token button
// (issuer, audience, signature against the JWKS), then the same account resolution, so every account
// rule is the one `/auth/google` applies. Only the picture comes from `userinfo`, and only once the
// account is resolved: a refused sign-in (blocked account, bad setup token, closed signup) never
// reaches Google's userinfo with the person's access token.
export async function signInWithGoogleCode(
  code: string,
  opts: GoogleSignInOptions & { origin?: string } = {},
): Promise<AuthUser> {
  if (!config.googleClientId || !config.googleClientSecret) {
    throw new Error("Google code flow is not configured");
  }
  const tokens = await exchangeGoogleCode(code, opts.origin);
  const profile = await verifyGoogleIdToken(tokens.idToken);
  const user = await resolveGoogleUser(profile, opts);
  const picture = await fetchGooglePicture(tokens.accessToken, profile.sub);
  // NOTE: unknown, not absent: the row keeps whatever picture it had.
  if (picture === undefined) {
    logger.warn(
      { sub: profile.sub },
      "Google userinfo unavailable, keeping the stored picture",
    );
    return user;
  }
  return storeGooglePicture(user, picture);
}

// NOTE: Resolves an existing account by verified email and links this Google
// identity to it, or returns null when no such account exists. Extracted
// because upsertGoogleUser has to run it twice: once up front, and again after
// setup closed while the request was in flight, where the winning row may hold
// this address without this googleId (a `bun set-admin` row, or one created by
// the password setup that existed before sign-in became Google only). Re-resolving
// by googleId alone misses it and the fall-through insert dies on the unique
// email index (a 5xx) or is refused as a disabled signup, when the right answer
// is to link.
async function resolveAndLinkByEmail(
  profile: GoogleProfile,
  opts: GoogleSignInOptions = {},
): Promise<AuthUser | null> {
  const byEmail = await getUserByEmail(profile.email);
  if (!byEmail) return null;
  if (isLoginBlocked(byEmail)) {
    throw new GoogleAccountBlockedError();
  }
  // NOTE: If the existing account is already linked to a *different* Google
  // identity, refuse to relink. Otherwise a recycled workspace address (or a
  // second Google identity sharing the same email) could take over the
  // account silently.
  if (byEmail.googleId && byEmail.googleId !== profile.sub) {
    throw new GoogleIdMismatchError();
  }
  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account (a password
  // sign-up with ACCOUNT_VERIFICATION=admin) is verified by this Google identity, whose verified address it
  // is, and born now: it held nothing, and the password whoever typed the address chose goes. Born in the
  // organization of the invite it came through, as a new account would be (fazer-ai/projects#1053).
  if (byEmail.emailVerifiedAt === null) {
    const activated = await activatePendingAccount({
      userId: byEmail.id,
      expectedHash: byEmail.passwordHash,
      passwordHash: null,
      googleId: profile.sub,
      signIn: true,
      inviteOrgId: await inviteOrganizationForSignup(
        opts.inviteToken,
        profile.email,
      ),
    });
    if (activated) return activated;
    // NOTE: the row changed in between (verified, a new password, linked): decide on it again.
    const again = await getUserByEmail(profile.email);
    if (!again || again.emailVerifiedAt === null) {
      throw new GoogleIdMismatchError();
    }
    return resolveAndLinkByEmail(profile, opts);
  }
  // NOTE: No carve-out for an ADMIN that has never signed in: the operator who ran
  // `bun set-admin <email>` named exactly this address, and Google's verified email is the proof
  // that the person signing in holds it. Every row this can reach was written by the operator
  // (set-admin, the importer, the first-run setup, whose password path holds the setup token from
  // the boot log and so is the operator naming the address, as set-admin is), by a Google sign-in,
  // or by a password signup that spent a code mailed to the address (fazer-ai/projects#632): nothing
  // but the operator creates an account from an unverified address, which is what closes the
  // pre-hijack in fazer-ai/projects#64.
  const linked = await linkGoogleIdToUser(byEmail.id, profile.sub, {
    dropUnproven: byEmail.passwordUnproven,
  });
  if (!linked) {
    throw new GoogleIdMismatchError();
  }
  return linked;
}

// NOTE: fazer-ai/projects#208. Every sign-in that resolves to an account rewrites its Google
// picture from this token, whichever branch found or created the row (a returning user, a
// pre-created row the importer or `bun set-admin` wrote, the first-run admin, a new account), so a
// picture changed or removed on Google's side reaches the app on the next sign-in. Awaited, unlike
// `updateLastLogin`: the response and the next `/auth/me` must already carry it.
export async function upsertGoogleUser(
  profile: GoogleProfile,
  opts: GoogleSignInOptions = {},
): Promise<AuthUser> {
  const user = await resolveGoogleUser(profile, opts);
  return storeGooglePicture(user, profile.picture ?? null);
}

async function storeGooglePicture(
  user: AuthUser,
  googlePictureUrl: string | null,
): Promise<AuthUser> {
  if (user.googlePictureUrl !== googlePictureUrl) {
    await setGooglePicture(user.id, googlePictureUrl);
  }
  return { ...user, googlePictureUrl };
}

async function resolveGoogleUser(
  profile: GoogleProfile,
  opts: GoogleSignInOptions,
): Promise<AuthUser> {
  const byGoogleId = await getUserByGoogleId(profile.sub);
  if (byGoogleId) {
    if (isLoginBlocked(byGoogleId)) {
      throw new GoogleAccountBlockedError();
    }
    const { deactivatedAt: _ignored, ...user } = byGoogleId;
    return user;
  }

  // NOTE: Reject unverified Google emails before any account creation or
  // linking path so an unverified address cannot inherit ADMIN_SIGNUP_DOMAINS
  // promotion or pass the allowlist check.
  if (!profile.emailVerified) {
    throw new GoogleEmailNotVerifiedError();
  }

  const linkedByEmail = await resolveAndLinkByEmail(profile, opts);
  if (linkedByEmail) return linkedByEmail;

  // NOTE: First-run bootstrap. While setup is still pending, the very first
  // account is created HERE as ADMIN via Google: this is the only way the first
  // account is made. Gated by the one-time setup token from the server log (the
  // operator's proof of control); the email allowlist is bypassed, since the
  // token, not the address, is the gate for the bootstrap. Losing the
  // advisory-lock race falls through to the normal resolution below.
  if (isSetupRequired()) {
    // NOTE: Confirm against the database before treating this as a bootstrap.
    // A replica that booted while the table
    // was empty holds `setupComplete=false` until it restarts, so without this
    // a legitimate new sign-up landing there is refused with "invalid setup
    // token" — an operator-facing error about something the operator did not
    // do. Only a replica that still believes setup is pending pays the query.
    await refreshSetupState();

    if (isSetupRequired()) {
      if (!verifySetupToken(opts.setupToken)) {
        throw new GoogleSetupTokenInvalidError();
      }
      try {
        const admin = await createInitialAdminFromGoogle({
          googleId: profile.sub,
          email: profile.email,
          name: profile.name,
          organization: opts.organization,
        });
        completeSetup();
        return admin;
      } catch (error) {
        if (!(error instanceof SetupAlreadyCompleteError)) throw error;
        // NOTE: Lost the advisory-lock race. The error is proof that setup is
        // done, so flip the local flag: the state is per-process, and leaving it
        // stale would keep this replica reporting `setupRequired: true`
        // (bouncing every visitor to /setup) until it restarts.
        completeSetup();
      }
    }

    // NOTE: Reaching here means setup closed while this request was in flight:
    // either the refresh above found the table already populated, or the
    // bootstrap lost the advisory-lock race. Both make the by-googleId /
    // by-email resolution at the top of this function stale, and the winner may
    // well hold *this* address with no googleId (a `bun set-admin` row written
    // meanwhile, or another replica's bootstrap for a second Google identity of
    // the same address, which then answers as a mismatch). Re-resolve once, here, rather than at each of
    // the two exits: without it an existing account is handed to the new-account
    // path below and comes back as a disabled signup, or as an insert that dies
    // on the unique email index. Costs nothing on the normal path, where setup
    // has long been complete and this whole block is skipped.
    const existing = await getUserByGoogleId(profile.sub);
    if (existing) return existing;
    const linked = await resolveAndLinkByEmail(profile, opts);
    if (linked) return linked;
  }

  // NOTE: Normal new-account path (setup already complete). Closing
  // registration must block it too, otherwise disabling signup would leak a
  // Google-only registration channel. Login and account-linking for existing
  // users above are unaffected. An open invite for this address is the one way past it
  // (fazer-ai/projects#650): it admits that address alone, and the allowlist below still applies.
  const inviteOrgId = await inviteOrganizationForSignup(
    opts.inviteToken,
    profile.email,
  );
  if (!config.signupEnabled && inviteOrgId === null) {
    throw new GoogleRegistrationDisabledError();
  }

  if (!isEmailAllowedToSignup(profile.email)) {
    throw new GoogleEmailNotAllowedError();
  }

  // NOTE: Two parallel first-time sign-ins for the same Google account can
  // both pass the read checks above and race on insert. Catch the unique
  // constraint conflict and re-resolve via googleId so the loser succeeds.
  try {
    return await createGoogleUser({
      googleId: profile.sub,
      email: profile.email,
      name: profile.name,
      inviteOrgId,
    });
  } catch (error) {
    const existing = await getUserByGoogleId(profile.sub);
    if (existing) return existing;
    throw error;
  }
}
