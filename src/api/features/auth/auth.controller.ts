import { Elysia, t } from "elysia";
import * as jose from "jose";
import { attemptWatch } from "@/api/features/auth/attempt-watch";
import {
  AuthStateSchema,
  LogoutSchema,
  SignupSchema,
} from "@/api/features/auth/auth.schemas";
import {
  createInitialAdminWithPassword,
  getUserByEmail,
  hashPassword,
  isEmailAllowedToSignup,
  isLoginBlocked,
  SetupAlreadyCompleteError,
  updateLastLogin,
} from "@/api/features/auth/auth.service";
import {
  GoogleAccountBlockedError,
  GoogleCodeExchangeError,
  GoogleEmailNotAllowedError,
  GoogleEmailNotVerifiedError,
  GoogleIdMismatchError,
  GoogleRegistrationDisabledError,
  GoogleSetupTokenInvalidError,
  signInWithGoogleCode,
  upsertGoogleUser,
  verifyGoogleIdToken,
} from "@/api/features/auth/google.service";
import {
  accountSubject,
  addressSubject,
  checkPasswordWithinBudget,
  refusePasswordBudget,
} from "@/api/features/auth/password-budget.service";
import { passwordLoginRefusal } from "@/api/features/auth/password-login";
import {
  PASSWORD_RESET_RESEND_AFTER_SECONDS,
  requestPasswordReset,
  resetPassword,
  sendPasswordChangedNotice,
  verifyPasswordResetCode,
} from "@/api/features/auth/password-reset.service";
import {
  type RequestOrigin,
  requestOrigin,
} from "@/api/features/auth/request-origin";
import {
  SessionUserResponseSchema,
  sessionUser,
} from "@/api/features/auth/session-user";
import {
  completeSetup,
  isSetupRequired,
  isSetupTokenRequired,
  refreshSetupState,
  verifySetupToken,
} from "@/api/features/auth/setup.service";
import {
  completeCodeSignIn,
  completeSignup,
  completeUncodedSignup,
  requestSignInCode,
  requestSignupCode,
  SIGNUP_RESEND_AFTER_SECONDS,
} from "@/api/features/auth/signup.service";
import {
  isTwoFactorEnabled,
  startPendingLogin,
} from "@/api/features/auth/two-factor.service";
import {
  NAME_MAX_LENGTH,
  updateOwnProfile,
} from "@/api/features/core/principals/principals.service";
import { forgeDirectory } from "@/api/features/forges/forges.service";
import { originOf } from "@/api/features/mcp/oauth/metadata";
import {
  inviteAdmitsSignup,
  inviteForSignup,
  type SignupInvite,
} from "@/api/features/organizations/invites.service";
import {
  NewOrganizationField,
  organizationInputRefusal,
} from "@/api/features/organizations/organization-input";
import {
  closeUserSockets,
  closeUserSocketsWhere,
} from "@/api/features/realtime/realtime.service";
import { authPlugin } from "@/api/lib/auth";
import { inBackground } from "@/api/lib/background";
import { reportError } from "@/api/lib/error-reporting";
import {
  InviteClosedError,
  InviteNotFoundError,
  RequestOrganizationError,
} from "@/api/lib/errors";
import { translate } from "@/api/lib/i18n";
import { jsonRequestOnly } from "@/api/lib/json-request";
import logger from "@/api/lib/logger";
import {
  doc,
  docText,
  errorResponse,
  errors,
  jsonResponse,
  passwordBudgetErrors,
  successResponses,
} from "@/api/lib/openapi";
import prisma from "@/api/lib/prisma";
import {
  defaultOrganizationFor,
  organizationsOf,
  requestedOrganization,
} from "@/api/lib/request-organization";
import { SuccessSchema } from "@/api/lib/response-schemas";
import { background } from "@/api/lib/shutdown";
import { passwordPruneMiddleware } from "@/api/middlewares/password-prune";
import config from "@/config";
import { EDITION } from "@/shared/edition";
import { DEFAULT_ORGANIZATION_ID } from "@/shared/organizations";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "@/shared/password-limits";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: with ACCOUNT_VERIFICATION=email the password signup needs a mail provider on top of the general
// gates, because the account is only created once a code from the mailbox is spent (the boot refuses that
// setting without mail; the check stays for a test that turns mail off). With `admin` the account is
// created pending from the email and the password, and no mail is needed (fazer-ai/projects#1032).
// Every gate answers the same 403, so the endpoints stay closed by default.
// NOTE: fazer-ai/projects#650. With SIGNUP_ENABLED=false, an open invite for the address being signed
// up opens the sign-up for that address alone (docs/organizations.md, section 8.3); the allowlist
// still applies after this.
async function passwordSignupClosed(
  email: string,
  inviteToken: string | undefined,
): Promise<boolean> {
  if (isSetupRequired()) return true;
  if (config.accountVerification === "email" && !config.mail.enabled)
    return true;
  if (config.signupEnabled) return false;
  return !(await inviteAdmitsSignup(inviteToken, email));
}

// NOTE: the token of the invite a sign-up comes through, shaped like one or refused by the schema.
const InviteTokenField = t.Optional(t.String({ maxLength: 128 }));

// NOTE: fazer-ai/projects#1032. Whether the sign-in by code is on: EMAIL_CODE_LOGIN_ENABLED, which the boot
// refuses without a mail provider (the mail check stays for a test that turns mail off).
const codeSignInOn = () => config.emailCodeLoginEnabled && config.mail.enabled;

// NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032. Whether the code sign-in may
// create an account for this address, and in which organization: the same gates as the password sign-up,
// without the password switch. The code proves the address, so the allowlists hold for it whatever
// ACCOUNT_VERIFICATION says. One read of the invite answers both (Codex r1 on #1029): an invite that
// expired between two reads would otherwise admit the address as if sign-up were open. The caller
// refreshed the setup state first.
async function codeSignupDecision(
  email: string,
  inviteToken: string | undefined,
): Promise<{ mayCreate: boolean; invite: SignupInvite | null }> {
  const refused = { mayCreate: false, invite: null };
  if (isSetupRequired() || !codeSignInOn()) return refused;
  // NOTE: Codex r4 on #1077. The invite is read before the allowlists, which decide only whether a NEW account
  // may be created: a pending account the lists no longer admit is still activated by the code, in its
  // invite's organization, as the Google path does, never in one of its own.
  const invite = await inviteForSignup(inviteToken, email);
  if (!isEmailAllowedToSignup(email)) return { mayCreate: false, invite };
  if (config.signupEnabled) return { mayCreate: true, invite };
  return { mayCreate: invite !== null, invite };
}

const codeSignInUnavailable = () =>
  translate(
    "errors.codeSignInUnavailable",
    "Signing in with a code by email is turned off on this server.",
  );

// NOTE: Codex r1 on #1029. The 200s of the code routes, published for the spec only
// (`successResponses`): the resend deadline, and the two ways a code checks out.
const CodeSentSchema = t.Object({
  success: t.Literal(true),
  resendAfterSeconds: t.Number(),
});
const CodeSignInSchema = t.Union([
  SessionUserResponseSchema,
  t.Object({
    twoFactorRequired: t.Literal(true),
    twoFactorToken: t.String(),
  }),
]);

const setupAlreadyComplete = () =>
  translate("errors.setupAlreadyComplete", "Setup is already complete");

// NOTE: fazer-ai/projects#1110. A refused setup token carries a code, because on the Google routes a
// 401 is also Google's own refusal, and `/setup` tells the token's at the token field.
const invalidSetupToken = () => ({
  code: "invalid_setup_token" as const,
  error: translate(
    "errors.invalidSetupToken",
    "Invalid or missing setup token",
  ),
});

const setupToken401 = {
  401: t.Object(
    {
      error: t.String(),
      code: t.Optional(t.Literal("invalid_setup_token")),
    },
    {
      description: docText(
        "openapi.auth.setupTokenRefused",
        "Unauthorized: missing or invalid credentials. `code` is `invalid_setup_token` when the refusal is the first-run setup token's.",
      ),
    },
  ),
};

// NOTE: fire-and-forget on purpose. The change already happened; a provider outage must not turn it
// into an error for the person who made it.
function notifyPasswordChanged(
  user: { id: bigint; email: string },
  origin: RequestOrigin,
) {
  if (!config.mail.enabled) return;
  inBackground(() =>
    sendPasswordChangedNotice(user, origin).catch((error) => {
      logger.error(
        { error, userId: user.id.toString() },
        "Failed to send the password-changed notice",
      );
      reportError(error, { route: "password changed notice", lost: true });
    }),
  );
}

const invalidCredentials = () =>
  translate("errors.invalidCredentials", "Invalid email or password");

// NOTE: fazer-ai/projects#1053 (Codex r3 on #1077). The login's one refusal. A pending account's right password
// gets it too: a 403 that said "pending" told whoever had just asked for an account at an address whether the
// address had one before (theirs pending, or someone else's with another password). With
// ACCOUNT_VERIFICATION=admin the same sentence also says that an account asked for signs in once approved, so
// its holder is not left thinking the password is wrong.
const loginRefused = () =>
  config.accountVerification === "admin"
    ? translate(
        "errors.invalidCredentialsOrPending",
        "Invalid email or password. An account you asked for can sign in only after an administrator approves it.",
      )
    : invalidCredentials();

// NOTE: Humans sign in with Google or with a password (fazer-ai/projects#632, which brought back
// from bunfire what #75 had removed: the login, the signup verified by a mailed code and the reset by
// code). There is still no password setup route: the first account comes from the Google bootstrap
// or `bun set-admin`, and a set-admin row gets a password through the reset. Agents never come
// through here, by any route; they use API keys over Bearer.
// NOTE: a function, not one shared instance: Elysia's `.post` adds the route to the instance it is
// called on and returns that same instance, so `/google` registered on a shared base reached the
// disabled-mode export too, and without GOOGLE_CLIENT_ID the route answered 500 instead of 404
// (fazer-ai/projects#63).
const baseAuthController = () =>
  new Elysia({
    prefix: "/auth",
    tags: ["Auth"],
  })
    .use(attemptWatch)
    .use(authPlugin)
    .use(passwordPruneMiddleware)
    .get(
      "/me",
      async ({ getRenewedAuthUser, request }) => {
        // NOTE: an operator who runs `bun set-admin` while setup is pending used to stay on /setup
        // until a restart, and without Google that admin could not reach the reset that gives them
        // a password (Codex r14 on #642). While setup is pending, the flag is re-read from the
        // database, which costs nothing once it is complete. A failed read keeps the flag.
        await refreshSetupState().catch((error) => {
          logger.warn({ error }, "auth/me: setup state refresh failed");
        });
        const user = await getRenewedAuthUser();
        // NOTE: `flow` tells the login and setup screens which Google client to load: the code
        // client when the server holds a client secret (fazer-ai/projects#239), the ID-token button
        // otherwise. The secret itself never leaves the server.
        const providers = {
          ...(config.googleOAuthEnabled
            ? {
                google: {
                  clientId: config.googleClientId,
                  flow: googleCodeFlowEnabled()
                    ? ("code" as const)
                    : ("id_token" as const),
                },
              }
            : {}),
        };

        // NOTE: fazer-ai/projects#632. How the signed-in person can get in, for Settings → Security:
        // whether the account has a password and whether a Google identity is linked. Read here and
        // not carried in `user`, which every sign-in answers with and which has no reason to know.
        // NOTE: fazer-ai/projects#633 adds whether two-step verification is on.
        const methodsRow = user
          ? await prisma.user.findUnique({
              where: { id: user.id },
              select: {
                passwordHash: true,
                totpEnabledAt: true,
              },
            })
          : null;
        const signInMethods = user
          ? {
              password: methodsRow?.passwordHash != null,
              google: user.googleId !== null,
              twoFactor: methodsRow?.totpEnabledAt != null,
            }
          : null;

        // NOTE: fazer-ai/projects#646. The organization the session acts in and the person's role
        // there, which is what `admin` inside it comes from (an owner or admin holds it); the
        // `role` of `user` is the instance operator's, which grants nothing inside it.
        // Its slug (#647, S4c) is what a pasted address of the app is matched against.
        // NOTE: fazer-ai/projects#649. The organization the page names when the person is in it, else
        // organization 1 as before the slug routes; every organization the person is in, for the
        // switcher and for mapping a kept organization id to its current slug; and the one they
        // switched to last, where an address with no slug lands.
        const organizations = user ? await organizationsOf(user.id) : [];
        // NOTE: two names that are not one organization read as none, as before.
        const named = user
          ? await requestedOrganization(request, user.id)
          : ({ kind: "none" } as const);
        // NOTE: fazer-ai/projects#851. The page's slug names another organization by now: refused
        // like any other request, so a mounted page never takes that organization's answer for its own.
        if (named.kind === "moved")
          throw new RequestOrganizationError(409, "organization_moved");
        if (named.kind === "outdated")
          throw new RequestOrganizationError(409, "page_outdated");
        const namedOrganization =
          named.kind === "found" ? named.organization : null;
        // NOTE: the page names an organization the person is not in (or none has that slug): the page
        // says so instead of showing another organization under that address.
        const organizationNotFound = named.kind === "not_found";
        const current = user
          ? (namedOrganization ?? (await defaultOrganizationFor(user.id)))
          : null;
        const organization = user
          ? current
            ? {
                id: current.orgId.toString(),
                slug: current.slug,
                role: current.role,
              }
            : {
                id: DEFAULT_ORGANIZATION_ID.toString(),
                slug: null,
                role: null,
              }
          : null;
        // NOTE: fazer-ai/projects#887. The organization the page shows is suspended: the page draws only
        // the suspension notice, with the switcher to the person's other organizations.
        const organizationSuspended =
          current !== null &&
          organizations.some(
            (o) => o.id === current.orgId.toString() && o.suspended,
          );
        const lastOrganizationId = user
          ? ((
              await prisma.user.findUnique({
                where: { id: user.id },
                select: { lastOrgId: true },
              })
            )?.lastOrgId?.toString() ?? null)
          : null;

        return {
          user: user ? sessionUser(user) : null,
          organization,
          organizations,
          organizationNotFound,
          organizationSuspended,
          lastOrganizationId,
          signInMethods,
          providers,
          setupRequired: isSetupRequired(),
          setupTokenRequired: isSetupTokenRequired(),
          signupEnabled: config.signupEnabled,
          // NOTE: fazer-ai/projects#651. Whether a person creates organizations here
          // (`ORGANIZATIONS_MODE=multi`): the switcher's "New organization".
          organizationCreation: config.organizationsMode === "multi",
          // NOTE: fazer-ai/projects#632 and #1032. The password sign-in follows PASSWORD_LOGIN_ENABLED (on
          // by default), and the sign-up and the reset follow it too. A sign-up mails a code only with
          // ACCOUNT_VERIFICATION=email (`accountVerification`, which tells /signup whether to ask for one
          // or to say the account waits for an administrator), and the reset always mails one, so both
          // need a mail provider where they do.
          passwordLoginEnabled: config.passwordLoginEnabled,
          passwordSignupEnabled:
            config.passwordLoginEnabled &&
            config.signupEnabled &&
            (config.mail.enabled || config.accountVerification === "admin") &&
            !isSetupRequired(),
          passwordResetEnabled:
            config.passwordLoginEnabled && config.mail.enabled,
          accountVerification: config.accountVerification,
          // NOTE: fazer-ai/projects#1032. The sign-in by a code mailed to the address (POST /auth/code),
          // on with EMAIL_CODE_LOGIN_ENABLED; and whether that same code creates an account for an address
          // with none (SIGNUP_ENABLED), which the login screen says.
          codeSignInEnabled: codeSignInOn(),
          codeSignupEnabled:
            codeSignInOn() && config.signupEnabled && !isSetupRequired(),
          // NOTE: fazer-ai/projects#654. Whether "Report a problem" is on (BUG_REPORTS_ENABLED): the
          // user menu's item, Settings → Reports and the Admin's two report sections follow it.
          bugReportsEnabled: config.bugReports.enabled,
          // NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The forges whose file links open inside a
          // task: the card under a link and the rows of Profile follow it.
          forges: forgeDirectory(),
          // NOTE: fazer-ai/projects#821. Whether a new MCP client registers itself (MCP_DCR_ENABLED):
          // off, the connect card says a client without a registered ID cannot sign in through the
          // browser, and points to the guide.
          mcpClientRegistration: config.mcp.dcrEnabled,
          // NOTE: fazer-ai/projects#1034. The slug of this instance's plugin, for the connect card's
          // install commands (docs/agent-plugin.md).
          pluginSlug: config.agentPlugin.slug,
          // NOTE: the canonical address this server is configured to be reached at, not the
          // address a given browser happened to use. Behind a reverse proxy, or a dev instance
          // reached by a LAN IP, `window.location.origin` is not something worth pasting into an
          // MCP client config; this is. Always non-empty (`config.publicUrl` itself falls back to
          // `http://localhost:3000`), so the client's own fallback to `window.location.origin`
          // only covers the brief window before this response has been read at all.
          publicUrl: config.publicUrl,
          // NOTE: fazer-ai/projects#861. The terms of use and the privacy policy (`TERMS_URL`,
          // `PRIVACY_URL`), null when unset, and then no screen draws the link.
          legal: {
            termsUrl: config.legal.termsUrl,
            privacyUrl: config.legal.privacyUrl,
          },
          // NOTE: fazer-ai/projects#887. The address the suspension notice names (`SUPPORT_EMAIL`), null
          // when unset.
          supportEmail: config.supportEmail,
          // NOTE: which edition this instance runs (docs/editions.md, section 5): `saas` (the
          // Cloud), `pro` or `free`, for display and for support; never for authorization.
          edition: EDITION,
          // NOTE: what the browser needs to report its own errors, null when SENTRY_DSN is unset
          // (docs/error-reporting.md). Read at runtime, so one build serves every DSN. A DSN only
          // allows sending events, which is why Sentry-compatible services expect it in the page.
          errorReporting: config.errorReporting.dsn
            ? {
                dsn: config.errorReporting.dsn,
                release: config.errorReporting.release,
                environment: config.errorReporting.environment,
              }
            : null,
        };
      },
      {
        detail: {
          ...doc(
            docText(
              "openapi.auth.readTheCurrentSessionAndThe.summary",
              "Read the current session and the app's auth configuration",
            ),
            docText(
              "openapi.auth.readTheCurrentSessionAndThe.description",
              "Reads the current session and the instance's authentication configuration. The route is available without authentication. Extends the session, at most about once a day: it ends after 30 days without use, and at most 180 days after the sign-in.",
            ),
          ),
          security: [],
          // NOTE: doc-only, see the note on jsonResponse. The 503 is not this route's own logic
          // failing: `getRenewedAuthUser()` throws ServiceUnavailableError when the session lookup hits a
          // transient DB failure, so the client retries instead of reading a null user as a logout.
          responses: {
            200: jsonResponse(
              docText(
                "openapi.auth.theSessionPlusTheAuth",
                "An unauthenticated request returns `user: null`. The response includes enabled `providers`, `setupRequired`, `signupEnabled`, the canonical `publicUrl` and the instance `edition`. The `errorReporting` settings are null when reporting is disabled, and each `legal` URL and `supportEmail` is null when unset. `organizationSuspended` and each `organizations` entry’s `suspended` flag indicate suspension by the instance operator.",
              ),
              AuthStateSchema,
            ),
            503: errorResponse(503),
          },
        },
      },
    )
    .patch(
      "/me",
      async ({ body, getAuthUser, set }) => {
        const current = await getAuthUser();
        if (!current) {
          set.status = 401;
          return { error: translate("errors.unauthorized", "Unauthorized") };
        }
        // NOTE: The same write as `PATCH /api/v1/me` with only the name, so the trim, the blank that
        // clears it, the limit and the `user.updated` activity are one rule on both routes.
        const user = await updateOwnProfile(
          current.id,
          { name: body.name },
          { via: "WEB" },
        );
        if (!user) {
          set.status = 404;
          return { error: translate("errors.userNotFound", "User not found") };
        }
        return { user: sessionUser(user) };
      },
      {
        requireAuth: true,
        body: t.Object({
          name: t.String({ maxLength: NAME_MAX_LENGTH }),
        }),
        detail: {
          ...doc(
            docText(
              "openapi.auth.updateTheCurrentUserSDisplay.summary",
              "Update the current user's display name",
            ),
            docText(
              "openapi.auth.updateTheCurrentUserSDisplay.description",
              "Updates the current user's display name. Clearing it makes the app show the account email.",
            ),
          ),
          // NOTE: the session cookie only: `getAuthUser` never accepts a Bearer key (and answers
          // nobody when one is sent), so the document default (cookie or key) would promise
          // something this route refuses.
          security: [{ sessionCookie: [] }],
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.success.profileUpdated",
                "The account after the change.",
              ),
              SessionUserResponseSchema,
            ),
          }),
        },
        response: errors(401, 404, 422, 503),
      },
    )
    .post(
      "/login",
      async (context) => {
        const { body, set, setAuthCookie, status } = context;
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        const user = await getUserByEmail(body.email);
        // NOTE: fazer-ai/projects#1053. A pending account's password waits apart from `password_hash`, so a
        // release that knows nothing of pending accounts finds none to check. A pending row a build before
        // the column wrote during a rolling update keeps it in `password_hash`.
        const storedHash =
          user?.emailVerifiedAt === null
            ? (user.pendingPasswordHash ?? user.passwordHash)
            : user?.passwordHash;
        // NOTE: every refusal is the same 401 and costs about one bcrypt: no account, an agent, a
        // deactivated account, a pending one, no password, a wrong one. Telling them apart, by the body
        // or by the time, would say which addresses have accounts.
        // NOTE: fazer-ai/projects#1188 (fullstack-master#807, docs/rate-limiting.md). Every attempt is
        // checked against the per-account budget: an account that may not sign in is checked against no
        // hash, so its attempts are wrong ones and cost budget like any other, and an address with no
        // account has a budget of its own, so the 429 comes at the same attempt for both. Over budget
        // answers like the IP limiter, even for the right password, and never hands out a two-step token.
        const usableHash =
          user && !isLoginBlocked(user) && user.emailVerifiedAt !== null
            ? storedHash
            : null;
        const check = await checkPasswordWithinBudget(
          user
            ? accountSubject(user.id, storedHash)
            : addressSubject(body.email),
          body.password,
          usableHash,
        );
        if (check.outcome === "limited") {
          return refusePasswordBudget(set, check.wait);
        }
        if (check.outcome !== "ok" || !user || !storedHash) {
          set.status = 401;
          return { error: loginRefused() };
        }
        // NOTE: fazer-ai/projects#633. With two-step verification on, a correct password earns a
        // pending token for POST /auth/login/2fa, never the cookie.
        if (await isTwoFactorEnabled(user.id)) {
          return {
            twoFactorRequired: true as const,
            twoFactorToken: await startPendingLogin({
              id: user.id,
              passwordHash: storedHash,
            }),
          };
        }
        await setAuthCookie(user, storedHash, "password");
        background(
          updateLastLogin(user.id).catch((error) => {
            logger.warn(
              { error, userId: user.id.toString() },
              "Failed to update last login",
            );
          }),
        );
        return { user: sessionUser(user) };
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          // NOTE: no minimum and a generous maximum: whatever password an account was created with
          // has to be accepted here, and a wrong length is the same 401 as a wrong password.
          password: t.String({ minLength: 1, maxLength: MAX_PASSWORD_LENGTH }),
        }),
        detail: {
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.logInWithEmailAndPassword.signedIn",
                "Returns `{ user }` and sets the authentication cookie. With two-step verification, returns `{ twoFactorRequired: true, twoFactorToken }` without a cookie. The token expires after 5 minutes.",
              ),
              CodeSignInSchema,
            ),
          }),
          ...doc(
            docText(
              "openapi.auth.logInWithEmailAndPassword.summary",
              "Log in with email and password",
            ),
            docText(
              "openapi.auth.logInWithEmailAndPassword.description",
              "Signs in with an email address and password. For accounts with two-step verification, continue with `POST /auth/login/2fa`.",
            ),
          ),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: { ...errors(401, 403, 415, 503), ...passwordBudgetErrors() },
      },
    )
    // NOTE: fazer-ai/projects#1021. The first administrator with an email and a password, for an
    // instance with neither Google nor mail (the Google bootstrap is `/google`). Gated like it: only
    // while no human account exists, with the one-time setup token from the boot log
    // (SETUP_TOKEN_REQUIRED), the single winner decided by the advisory lock in
    // `createInitialAdminWithPassword`. The address is not verified: the token, not the address, is the
    // proof of control, as on the Google path, and the allowlist does not apply to the bootstrap.
    .post(
      "/setup",
      async ({ body, set, setAuthCookie, status }) => {
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        // NOTE: a replica that booted on the empty table still believes setup is pending; the refresh
        // reads the table before the answer depends on it.
        await refreshSetupState();
        if (!isSetupRequired()) {
          set.status = 403;
          return { error: setupAlreadyComplete() };
        }
        if (!verifySetupToken(body.setupToken)) {
          logger.warn("Password bootstrap rejected: invalid setup token");
          return status(401, invalidSetupToken());
        }
        const passwordHash = await hashPassword(body.password);
        try {
          const admin = await createInitialAdminWithPassword({
            email: body.email,
            passwordHash,
            organization: body.organization,
          });
          completeSetup();
          await setAuthCookie(admin, passwordHash, "password");
          background(
            updateLastLogin(admin.id).catch((error) => {
              logger.warn(
                { error, userId: admin.id.toString() },
                "Failed to update last login",
              );
            }),
          );
          return { user: sessionUser(admin) };
        } catch (error) {
          if (error instanceof SetupAlreadyCompleteError) {
            // NOTE: lost the advisory-lock race: setup is done, and this replica's flag follows.
            completeSetup();
            set.status = 403;
            return { error: setupAlreadyComplete() };
          }
          const organizationRefusal = organizationInputRefusal(error);
          if (organizationRefusal) {
            set.status = organizationRefusal.status;
            return { error: organizationRefusal.error };
          }
          throw error;
        }
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          password: t.String({
            minLength: MIN_PASSWORD_LENGTH,
            maxLength: MAX_PASSWORD_LENGTH,
          }),
          // NOTE: the one-time token printed in the server log; ignored with SETUP_TOKEN_REQUIRED=false.
          setupToken: t.Optional(
            t.String({
              maxLength: 256,
              description: docText(
                "openapi.auth.createTheFirstAdministratorWithA.setupToken",
                "One-time setup token printed in the server log. Required unless `SETUP_TOKEN_REQUIRED=false`.",
              ),
            }),
          ),
          organization: NewOrganizationField,
        }),
        detail: {
          ...doc(
            docText(
              "openapi.auth.createTheFirstAdministratorWithA.summary",
              "Create the first administrator with a password",
            ),
            docText(
              "openapi.auth.createTheFirstAdministratorWithA.description",
              "Creates the first administrator with a password during initial setup and signs them in. When password sign-in is disabled, use `POST /auth/google` with the same setup token.",
            ),
          ),
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.theFirstAdministratorSignedIn",
                "The first administrator, signed in: `{ user }`, with the auth cookie set.",
              ),
              SessionUserResponseSchema,
            ),
          }),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: { ...errors(403, 415, 422, 503), ...setupToken401 },
      },
    )
    .post(
      "/signup/start",
      async (context) => {
        const { body, set, status } = context;
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        // NOTE: fazer-ai/projects#1032. With ACCOUNT_VERIFICATION=admin no code is mailed: the sign-up is
        // POST /auth/signup with the email and the password alone.
        if (config.accountVerification === "admin") {
          set.status = 403;
          return {
            error: translate(
              "errors.signupCodeNotUsed",
              "This server does not confirm addresses by code: sign up with your email and a password.",
            ),
          };
        }
        if (await passwordSignupClosed(body.email, body.inviteToken)) {
          set.status = 403;
          return {
            error: translate("errors.signupDisabled", "Sign-ups are disabled"),
          };
        }
        // NOTE: checked before anything is sent: the allowlist is configuration, not account
        // state, so answering it reveals nothing about who exists.
        if (!isEmailAllowedToSignup(body.email)) {
          set.status = 400;
          return {
            error: translate(
              "errors.emailNotAllowed",
              "This email is not allowed to sign up",
            ),
          };
        }
        // NOTE: not awaited, and the answer is the same whatever happens: a new address gets a
        // code, one that already has an account gets a note saying so, the per-address cooldown or
        // daily cap sends nothing. Awaiting would make the response time say which.
        const origin = requestOrigin(context.request, context.server);
        inBackground(() =>
          requestSignupCode(body.email, undefined, origin)
            .then((outcome) => {
              logger.info({ outcome }, "Signup code requested");
            })
            .catch((error) => {
              logger.error({ error }, "Failed to send the signup email");
              reportError(error, { route: "signup code", lost: true });
            }),
        );
        return {
          success: true,
          resendAfterSeconds: SIGNUP_RESEND_AFTER_SECONDS,
        };
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          inviteToken: InviteTokenField,
        }),
        detail: {
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.startAPasswordSignUp.codeRequested",
                "Returns the same response if the email address already has an account. In that case, the email contains an account notice in place of a code.",
              ),
              CodeSentSchema,
            ),
          }),
          ...doc(
            docText(
              "openapi.auth.startAPasswordSignUp.summary",
              "Start a password sign-up",
            ),
            docText(
              "openapi.auth.startAPasswordSignUp.description",
              "Starts password signup by emailing a verification code to use with `POST /auth/signup`. When `ACCOUNT_VERIFICATION=admin`, start directly with `POST /auth/signup`.",
            ),
          ),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: errors(400, 403, 415, 503),
      },
    )
    .post(
      "/signup",
      async (context) => {
        const { body, set, setAuthCookie, status } = context;
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        if (await passwordSignupClosed(body.email, body.inviteToken)) {
          set.status = 403;
          return {
            error: translate("errors.signupDisabled", "Sign-ups are disabled"),
          };
        }
        // NOTE: re-checked, since the allowlist may have changed since the code was sent.
        if (!isEmailAllowedToSignup(body.email)) {
          set.status = 400;
          return {
            error: translate(
              "errors.emailNotAllowed",
              "This email is not allowed to sign up",
            ),
          };
        }
        // NOTE: fazer-ai/projects#650. In `multi`, an account created through an open invite for its
        // address lands in the invite's organization instead of creating its own.
        const invite = await inviteForSignup(body.inviteToken, body.email);
        // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). With ACCOUNT_VERIFICATION=email
        // the code mailed by /signup/start is required and spent. With `admin` the account is created from
        // the email and the password with no code (one sent anyway is ignored): verified through an
        // invite, and pending otherwise, with no session until an administrator verifies it. The
        // allowlists above still filter who may ask; the administrator's verification is the proof.
        const byCode = config.accountVerification === "email";
        if (byCode && body.code === undefined) {
          set.status = 400;
          return {
            error: translate(
              "errors.signupCodeInvalid",
              "Invalid or expired code. Check the latest email or request a new code.",
            ),
          };
        }
        const outcome =
          byCode && body.code !== undefined
            ? await completeSignup(
                body.email,
                body.code,
                body.password,
                new Date(),
                invite,
              )
            : await completeUncodedSignup(body.email, body.password, invite);
        if (!outcome.ok) {
          if (outcome.reason === "account-exists") {
            set.status = 409;
            return {
              error: translate(
                "errors.signupAccountExists",
                "This email already has an account. Log in instead.",
              ),
            };
          }
          set.status = 400;
          return {
            error: translate(
              "errors.signupCodeInvalid",
              "Invalid or expired code. Check the latest email or request a new code.",
            ),
          };
        }
        // NOTE: fazer-ai/projects#1032. A pending account gets no session: the page says it waits for an
        // administrator.
        if ("pending" in outcome) return { pending: true as const };
        await setAuthCookie(outcome.user, outcome.passwordHash, "password");
        return { user: sessionUser(outcome.user) };
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          // NOTE: required only with ACCOUNT_VERIFICATION=email (a 400 without it), fazer-ai/projects#1032.
          code: t.Optional(
            t.String({
              pattern: "^[0-9]{6}$",
              description: docText(
                "openapi.auth.finishAPasswordSignUp.code",
                "Verification code from `POST /auth/signup/start`. Required with `ACCOUNT_VERIFICATION=email`.",
              ),
            }),
          ),
          password: t.String({
            minLength: MIN_PASSWORD_LENGTH,
            maxLength: MAX_PASSWORD_LENGTH,
          }),
          inviteToken: InviteTokenField,
        }),
        detail: {
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.finishAPasswordSignUp.signupResult",
                "Immediate sign-in returns `{ user }` and sets the authentication cookie. With admin verification and no invitation, returns `{ pending: true }` without a cookie, including when the address already has an account.",
              ),
              SignupSchema,
            ),
          }),
          ...doc(
            docText(
              "openapi.auth.finishAPasswordSignUp.summary",
              "Finish a password sign-up",
            ),
            docText(
              "openapi.auth.finishAPasswordSignUp.description",
              "Creates an account with a password. With email verification the code is required, invitation or not, and signs in at once. With admin verification a valid invitation signs in at once, and without one the account stays pending until an administrator approves it or the user proves ownership of the email address.",
            ),
          ),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: errors(400, 403, 404, 409, 410, 415, 503),
      },
    )
    // NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032 (off by default). The sign-in
    // by a code mailed to the address, the hub's model. One request for every case, answered the same: an account gets a sign-in code, an
    // address that may sign up (SIGNUP_ENABLED or an open invite, inside the allowlists, setup done) gets
    // a sign-up code, any other gets nothing. Not awaited, so the timing says nothing either.
    .post(
      "/code",
      async (context) => {
        const { body, status } = context;
        if (!codeSignInOn()) {
          return status(403, { error: codeSignInUnavailable() });
        }
        const answer = {
          success: true,
          resendAfterSeconds: SIGNUP_RESEND_AFTER_SECONDS,
        };
        // NOTE: Codex r1 on #1029. A replica that booted before the first person existed learns it
        // here, and while setup is pending nobody can sign in by code, so no code is reserved: it
        // would spend the address's budget the setup code needs.
        await refreshSetupState();
        if (isSetupRequired()) return answer;
        const { mayCreate } = await codeSignupDecision(
          body.email,
          body.inviteToken,
        );
        const origin = requestOrigin(context.request, context.server);
        inBackground(() =>
          requestSignInCode(body.email, mayCreate, undefined, origin)
            .then((outcome) => {
              logger.info({ outcome }, "Sign-in code requested");
            })
            .catch((error) => {
              logger.error({ error }, "Failed to send the sign-in code");
              reportError(error, { route: "sign-in code", lost: true });
            }),
        );
        return answer;
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          inviteToken: InviteTokenField,
        }),
        detail: {
          ...doc(
            docText(
              "openapi.auth.askForASignInCode.summary",
              "Ask for a sign-in code by email",
            ),
            docText(
              "openapi.auth.askForASignInCode.description",
              "Emails a code for `POST /auth/code/verify` to sign in to an existing account or create an account if the address is eligible for signup.",
            ),
          ),
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.theCodeIsOnItsWay",
                "Answered the same for every address: `resendAfterSeconds` is how long to wait before asking again.",
              ),
              CodeSentSchema,
            ),
          }),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: errors(403, 415, 503),
      },
    )
    .post(
      "/code/verify",
      async ({ body, setAuthCookie, status }) => {
        if (!codeSignInOn()) {
          return status(403, { error: codeSignInUnavailable() });
        }
        await refreshSetupState();
        const { mayCreate, invite } = await codeSignupDecision(
          body.email,
          body.inviteToken,
        );
        const outcome = isSetupRequired()
          ? ({ ok: false } as const)
          : await completeCodeSignIn(body.email, body.code, {
              mayCreate,
              invite,
            });
        if (!outcome.ok) {
          return status(400, {
            error: translate(
              "errors.signInCodeInvalid",
              "Invalid or expired code. Check the latest email or request a new code.",
            ),
          });
        }
        // NOTE: two-step verification still asks for its second step after the code, as after a
        // password: the pending token goes to POST /auth/login/2fa.
        if (outcome.kind === "second-step") {
          return {
            twoFactorRequired: true as const,
            twoFactorToken: outcome.twoFactorToken,
          };
        }
        if (outcome.kind === "existing") {
          await setAuthCookie(outcome.user, outcome.passwordHash, "email");
          background(
            updateLastLogin(outcome.user.id).catch((error) => {
              logger.warn(
                { error, userId: outcome.user.id.toString() },
                "Failed to update last login",
              );
            }),
          );
          return { user: sessionUser(outcome.user) };
        }
        await setAuthCookie(outcome.user, null, "email");
        return { user: sessionUser(outcome.user) };
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          code: t.String({
            pattern: "^[0-9]{6}$",
            description: docText(
              "openapi.auth.signInWithAnEmailCode.code",
              "Sign-in code sent by `POST /auth/code`.",
            ),
          }),
          inviteToken: InviteTokenField,
        }),
        detail: {
          ...doc(
            docText(
              "openapi.auth.signInWithAnEmailCode.summary",
              "Sign in with a code from your email",
            ),
            docText(
              "openapi.auth.signInWithAnEmailCode.description",
              "Verifies an email code to sign in. It can also create an account without a password or activate a pending account, clearing the password chosen at signup.",
            ),
          ),
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.theCodeCheckedOut",
                "Signed in, `{ user }` with the auth cookie set, or `{ twoFactorRequired, twoFactorToken }` for POST /auth/login/2fa.",
              ),
              CodeSignInSchema,
            ),
          }),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: errors(400, 403, 404, 410, 415, 503),
      },
    )
    .post(
      "/password/forgot",
      async (context) => {
        const { body, set, status } = context;
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        if (!config.mail.enabled) {
          set.status = 403;
          return {
            error: translate(
              "errors.passwordResetDisabled",
              "Password reset by email is unavailable.",
            ),
          };
        }
        // NOTE: not awaited, and the answer is the same whatever happens: no account, the
        // per-account cooldown or daily cap, a provider failure. Awaiting would make the response
        // time say which.
        const origin = requestOrigin(context.request, context.server);
        inBackground(() =>
          requestPasswordReset(body.email, undefined, origin)
            .then((outcome) => {
              logger.info({ outcome }, "Password reset requested");
            })
            .catch((error) => {
              logger.error(
                { error },
                "Failed to send the password reset email",
              );
              reportError(error, { route: "password reset", lost: true });
            }),
        );
        return {
          success: true,
          resendAfterSeconds: PASSWORD_RESET_RESEND_AFTER_SECONDS,
        };
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
        }),
        detail: {
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.askForAPasswordResetCode.resetCodeRequested",
                "Returns the same response whether or not the address has an account. Wait `resendAfterSeconds` seconds before offering to send another code.",
              ),
              CodeSentSchema,
            ),
          }),
          ...doc(
            docText(
              "openapi.auth.askForAPasswordResetCode.summary",
              "Ask for a password reset code",
            ),
            docText(
              "openapi.auth.askForAPasswordResetCode.description",
              "Emails a password reset code for an existing account. An account without a password can use this flow to set its first password.",
            ),
          ),
          security: [],
        },
        beforeHandle: jsonRequestOnly,
        response: errors(403, 415, 503),
      },
    )
    .post(
      "/password/verify",
      async ({ body, set, status }) => {
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        const outcome = await verifyPasswordResetCode(body.email, body.code);
        if (!outcome.ok) {
          set.status = 400;
          return {
            error: translate(
              "errors.passwordResetCodeInvalid",
              "Invalid or expired code. Check the latest email or request a new code.",
            ),
          };
        }
        return { resetToken: outcome.resetToken };
      },
      {
        body: t.Object({
          email: t.String({ format: "email", maxLength: EMAIL_MAX_LENGTH }),
          code: t.String({ pattern: "^[0-9]{6}$" }),
        }),
        detail: {
          ...doc(
            docText(
              "openapi.auth.checkAPasswordResetCode.summary",
              "Check a password reset code",
            ),
            docText(
              "openapi.auth.checkAPasswordResetCode.description",
              "Verifies and consumes a valid password reset code. Use the short-lived `resetToken` with `POST /auth/password/reset`.",
            ),
          ),
          security: [],
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.success.resetToken",
                "The `resetToken` that `POST /auth/password/reset` takes.",
              ),
              t.Object({ resetToken: t.String() }),
            ),
          }),
        },
        beforeHandle: jsonRequestOnly,
        response: errors(400, 403, 415, 503),
      },
    )
    .post(
      "/password/reset",
      async ({ body, request, server, set, status }) => {
        // NOTE: fazer-ai/projects#1032 (docs/auth.md). A 403 before anything is read while
        // PASSWORD_LOGIN_ENABLED=false, as every route that takes a password or only serves its sign-in.
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
        const outcome = await resetPassword(body.token, body.password);
        if (!outcome.ok) {
          set.status = 400;
          return {
            error: translate(
              "errors.passwordResetInvalid",
              "Your time to set a new password has expired. Request a new code.",
            ),
          };
        }
        // NOTE: the new hash already revoked every session signed before it (see
        // passwordFingerprint). The caller is NOT signed in here: the code proves access to the
        // mailbox, and the login that follows proves the new password works. A socket opened by one
        // of those sessions was authenticated at its upgrade and is trusted since, so it is closed
        // here too.
        closeUserSockets(outcome.user.id);
        notifyPasswordChanged(outcome.user, requestOrigin(request, server));
        logger.info(
          { userId: outcome.user.id.toString() },
          "Password reset with an emailed code",
        );
        return { success: true };
      },
      {
        body: t.Object({
          token: t.String({
            minLength: 1,
            maxLength: 2048,
            description: docText(
              "openapi.auth.setANewPassword.token",
              "The `resetToken` returned by `POST /auth/password/verify`.",
            ),
          }),
          password: t.String({
            minLength: MIN_PASSWORD_LENGTH,
            maxLength: MAX_PASSWORD_LENGTH,
          }),
        }),
        detail: {
          ...doc(
            docText(
              "openapi.auth.setANewPassword.summary",
              "Set a new password",
            ),
            docText(
              "openapi.auth.setANewPassword.description",
              "Sets a new password and ends all sessions for the account. The caller must sign in again with the new password.",
            ),
          ),
          security: [],
          ...successResponses({
            200: jsonResponse(
              docText(
                "openapi.auth.success.passwordReset",
                "The new password is set, and every session ended.",
              ),
              SuccessSchema,
            ),
          }),
        },
        beforeHandle: jsonRequestOnly,
        response: {
          ...errors(403, 415, 503),
          400: t.Object(
            { error: t.String() },
            {
              description: docText(
                "openapi.auth.setANewPassword.response400",
                "Bad request due to malformed input, failed validation, or an unusable reset token. Start the reset again if the token has expired after 15 minutes, has already been used, or the password has changed since it was issued.",
              ),
            },
          ),
        },
      },
    )
    .post(
      "/logout",
      async (context) => {
        const { endSession, clearAuthCookie } = context;
        // NOTE: fazer-ai/projects#1548. Recorded before the cookie goes, so a failure (503) keeps it and
        // the sign-out can be sent again. The sockets it opened close here, and the sweep closes the
        // ones another replica holds.
        const ended = await endSession();
        if (ended)
          closeUserSocketsWhere(
            ended.userId,
            (socket) => socket.sessionId === ended.sessionId,
          );
        clearAuthCookie();
        return { success: true };
      },
      {
        detail: {
          ...doc(
            docText("openapi.auth.logOut.summary", "Log out"),
            docText(
              "openapi.auth.logOut.description",
              "Ends the current session, so no copy of its cookie signs in again, and clears the auth cookie; the other sessions stay. Succeeds even with no session. A 503 means the session was not ended: send it again.",
            ),
          ),
          security: [],
          responses: {
            200: jsonResponse(
              docText(
                "openapi.auth.theCookieWasCleared",
                "The cookie was cleared.",
              ),
              LogoutSchema,
            ),
          },
        },
      },
    );

const googleCodeFlowEnabled = () => config.googleClientSecret.length > 0;

const signInFailed = () =>
  translate("errors.googleSignInFailed", "Google sign-in failed");

// NOTE: One reading of every refusal a Google sign-in can end in, shared by the ID-token route and
// the code route so the two answer the same status and message for the same account rule.
function googleSignInRefusal(
  error: unknown,
): { status: number; error: string; code?: "invalid_setup_token" } | null {
  if (error instanceof GoogleEmailNotAllowedError) {
    logger.warn({ error }, "Google sign-in rejected: email not allowed");
    return {
      status: 400,
      error: translate(
        "errors.emailNotAllowed",
        "This email is not allowed to sign up",
      ),
    };
  }
  // NOTE: Distinct 403 (vs the generic 401 below) is safe here: this error
  // only fires on the new-account path, so it cannot leak whether an
  // existing account is present or how it is linked.
  if (error instanceof GoogleRegistrationDisabledError) {
    logger.warn({ error }, "Google sign-in rejected: registration closed");
    return {
      status: 403,
      error: translate("errors.signupDisabled", "Sign-ups are disabled"),
    };
  }
  // NOTE: fazer-ai/projects#851. The first-run setup's organization with an address refused.
  const organizationRefusal = organizationInputRefusal(error);
  if (organizationRefusal) return organizationRefusal;
  // NOTE: First-run Google bootstrap with a bad/missing setup token.
  if (error instanceof GoogleSetupTokenInvalidError) {
    logger.warn({ error }, "Google bootstrap rejected: invalid setup token");
    return { status: 401, ...invalidSetupToken() };
  }
  // NOTE: GoogleEmailNotVerifiedError, GoogleIdMismatchError,
  // GoogleAccountBlockedError, a code Google's token endpoint refused, and
  // jose's JWT/JWS verification failures all map to a generic 401 so we don't
  // leak whether an account exists, how it is linked, or that it has elevated
  // privileges.
  if (
    error instanceof GoogleEmailNotVerifiedError ||
    error instanceof GoogleIdMismatchError ||
    error instanceof GoogleAccountBlockedError ||
    error instanceof GoogleCodeExchangeError ||
    error instanceof jose.errors.JOSEError
  ) {
    logger.warn({ error }, "Google sign-in rejected");
    return { status: 401, error: signInFailed() };
  }
  return null;
}

// NOTE: The header Google's guidance asks the code client's caller to send and the server to require
// (developers.google.com/identity/oauth2/web/guides/use-code-model, popup mode). A cross-site form
// cannot set a custom header, and a cross-site fetch that does is preflighted, which CORS refuses,
// so a request carrying it came from this app's own pages.
const REQUESTED_WITH = "xmlhttprequest";

const googleAuthController = baseAuthController()
  .post(
    "/google",
    async ({ body, set, setAuthCookie, status }) => {
      try {
        const profile = await verifyGoogleIdToken(body.credential);
        const user = await upsertGoogleUser(profile, {
          setupToken: body.setupToken,
          inviteToken: body.inviteToken,
          organization: body.organization,
        });
        await setAuthCookie(user, undefined, "google");
        background(
          updateLastLogin(user.id).catch((error) => {
            logger.warn(
              { error, userId: user.id.toString() },
              "Failed to update last login",
            );
          }),
        );

        return { user: sessionUser(user) };
      } catch (error) {
        const refusal = googleSignInRefusal(error);
        if (refusal) {
          const { code, error } = refusal;
          if (code) return status(401, { code, error });
          set.status = refusal.status;
          return { error };
        }
        // NOTE: Unexpected operational failures (Prisma, JWKS network, cookie
        // signing, etc.) bubble up so they surface as 5xx instead of getting
        // misreported as bad credentials.
        // NOTE: fazer-ai/projects#887, #1685. An invite into a suspended organization, or one that closed
        // while the sign-in ran: its own answer.
        if (
          error instanceof RequestOrganizationError ||
          error instanceof InviteClosedError ||
          error instanceof InviteNotFoundError
        )
          throw error;
        logger.error({ error }, "Unexpected error during Google sign-in");
        throw error;
      }
    },
    {
      body: t.Object({
        credential: t.String({ minLength: 1 }),
        // NOTE: Only used for the first-run bootstrap (creating the very first
        // admin via Google when setup is still pending). Ignored once a user
        // exists. The one-time token printed in the server log.
        setupToken: t.Optional(t.String({ maxLength: 256 })),
        // NOTE: fazer-ai/projects#650. The invite the person came through, which admits a new
        // account for its address with SIGNUP_ENABLED=false.
        inviteToken: InviteTokenField,
        // NOTE: fazer-ai/projects#851. The organization the setup screen names, for the bootstrap only.
        organization: NewOrganizationField,
      }),
      detail: {
        ...doc(
          docText(
            "openapi.auth.signInWithAGoogleId.summary",
            "Sign in with a Google ID token",
          ),
          docText(
            "openapi.auth.signInWithAGoogleId.description",
            "Signs in with a Google ID token, linking it to an existing account or creating an account when signup is allowed. It also supports creating the first administrator during initial setup.",
          ),
        ),
        security: [],
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.auth.success.googleSignedIn",
              "The person, signed in, with the authentication cookie set.",
            ),
            SessionUserResponseSchema,
          ),
        }),
      },
      response: { ...errors(400, 403, 404, 410, 422, 503), ...setupToken401 },
    },
  )
  // NOTE: fazer-ai/projects#239. The authorization code flow: the API exchanges the code with the
  // client secret, verifies the returned ID token exactly like `/google` and runs the same
  // `upsertGoogleUser`, then reads the picture from `userinfo`. Registered with `/google`, and a 404
  // while no GOOGLE_CLIENT_SECRET is set, like a route that does not exist.
  .post(
    "/google/code",
    async ({ body, headers, request, set, setAuthCookie, status }) => {
      if (!googleCodeFlowEnabled()) {
        set.status = 404;
        return { error: "Not Found" };
      }
      if (headers["x-requested-with"]?.toLowerCase() !== REQUESTED_WITH) {
        logger.warn("Google code sign-in rejected: missing X-Requested-With");
        set.status = 403;
        return { error: signInFailed() };
      }
      try {
        const user = await signInWithGoogleCode(body.code, {
          // NOTE: fazer-ai/projects#879. The popup opened on the host this request reached, an alias
          // of PUBLIC_URL included, and Google bound the code to that origin.
          origin: originOf(request),
          setupToken: body.setupToken,
          inviteToken: body.inviteToken,
          organization: body.organization,
        });
        await setAuthCookie(user, undefined, "google");
        background(
          updateLastLogin(user.id).catch((error) => {
            logger.warn(
              { error, userId: user.id.toString() },
              "Failed to update last login",
            );
          }),
        );

        return { user: sessionUser(user) };
      } catch (error) {
        const refusal = googleSignInRefusal(error);
        if (refusal) {
          const { code, error } = refusal;
          if (code) return status(401, { code, error });
          set.status = refusal.status;
          return { error };
        }
        // NOTE: Google's token endpoint or JWKS unreachable, Prisma, cookie signing: a 5xx, not
        // bad credentials. The error never carries the client secret (only the status is in it).
        // NOTE: fazer-ai/projects#887, #1685. An invite into a suspended organization, or one that closed
        // while the sign-in ran: its own answer.
        if (
          error instanceof RequestOrganizationError ||
          error instanceof InviteClosedError ||
          error instanceof InviteNotFoundError
        )
          throw error;
        logger.error({ error }, "Unexpected error during Google code sign-in");
        throw error;
      }
    },
    {
      body: t.Object({
        code: t.String({ minLength: 1, maxLength: 2048 }),
        // NOTE: the same one-time token as on `/google`, for the first-run bootstrap.
        setupToken: t.Optional(t.String({ maxLength: 256 })),
        inviteToken: InviteTokenField,
        organization: NewOrganizationField,
      }),
      detail: {
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.auth.signInWithAGoogleAuthorization.signedIn",
              "Returns `{ user }` with the authentication cookie set. If Google’s profile picture cannot be fetched, the stored picture is preserved.",
            ),
            SessionUserResponseSchema,
          ),
        }),
        ...doc(
          docText(
            "openapi.auth.signInWithAGoogleAuthorization.summary",
            "Sign in with a Google authorization code",
          ),
          docText(
            "openapi.auth.signInWithAGoogleAuthorization.description",
            "Signs in with an authorization code from the Google Identity Services popup and applies the account rules of `POST /auth/google`. Send the `X-Requested-With: XmlHttpRequest` header.",
          ),
        ),
        security: [],
      },
      response: { ...errors(400, 403, 404, 410, 422, 503), ...setupToken401 },
    },
  );

// NOTE: When Google OAuth is disabled, the `/google` route is not registered at
// all so schema validation never runs and Elysia returns its standard 404.
// The exported type is always the enabled-mode controller so that the
// generated treaty client keeps `auth.google.post(...)` available; the
// frontend already gates calls behind `providers.google`.
export const authController: typeof googleAuthController =
  config.googleOAuthEnabled
    ? googleAuthController
    : (baseAuthController() as unknown as typeof googleAuthController);
