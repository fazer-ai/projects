import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { Elysia, t } from "elysia";
import { attemptWatch } from "@/api/features/auth/attempt-watch";
import { updateLastLogin } from "@/api/features/auth/auth.service";
import {
  PasswordBudgetExceededError,
  refusePasswordBudget,
} from "@/api/features/auth/password-budget.service";
import { passwordLoginRefusal } from "@/api/features/auth/password-login";
import {
  SessionUserResponseSchema,
  sessionUser,
} from "@/api/features/auth/session-user";
import {
  requireSecondFactorIfEnabled,
  TwoFactorError,
  twoFactorEnabledAtOf,
} from "@/api/features/auth/two-factor.service";
import {
  PasskeyLoginOptionsSchema,
  PasskeyRegisterOptionsSchema,
  PasskeySchema,
} from "@/api/features/passkeys/passkeys.schemas";
import { authPlugin } from "@/api/lib/auth";
import { inBackground } from "@/api/lib/background";
import { translate } from "@/api/lib/i18n";
import { jsonRequestOnly } from "@/api/lib/json-request";
import logger from "@/api/lib/logger";
import {
  doc,
  docText,
  errors,
  jsonResponse,
  passwordBudgetErrors,
  successResponses,
} from "@/api/lib/openapi";
import { nullableDateTime, SuccessSchema } from "@/api/lib/response-schemas";
import { passwordPruneMiddleware } from "@/api/middlewares/password-prune";
import { TWO_FACTOR_CODE_MAX_LENGTH } from "@/shared/text-limits";
import {
  dismissPasskeyOffer,
  passkeyOfferWindow,
  recentSignInProves,
} from "./offer";
import {
  deviceFromUserAgent,
  listPasskeys,
  loginOptions,
  loginWithPasskey,
  PASSKEY_NAME_MAX_LENGTH,
  PasskeyError,
  type PasskeyErrorCode,
  proveAccountOwner,
  registerPasskey,
  registrationOptions,
  removePasskey,
  renamePasskey,
} from "./passkeys.service";

// NOTE: the settings routes read the browser session and never an API key, so the document says
// so instead of inheriting a default that lists the key.
const SESSION_COOKIE_ONLY = [{ sessionCookie: [] }];

// NOTE: WebAuthn allows credential ids up to 1023 bytes, and they travel as
// unpadded base64url: ceil(1023 * 4 / 3) characters.
const CREDENTIAL_ID_MAX_LENGTH = 1364;

// NOTE: the browser's answer (`startRegistration`/`startAuthentication`) has
// WebAuthn's own shape; the schema only checks the envelope and caps its
// size, the library validates the rest.
export const Credential = t.Object(
  {
    id: t.String({ minLength: 1, maxLength: CREDENTIAL_ID_MAX_LENGTH }),
    rawId: t.String({ minLength: 1, maxLength: CREDENTIAL_ID_MAX_LENGTH }),
    type: t.Literal("public-key"),
    response: t.Object({}, { additionalProperties: true }),
    clientExtensionResults: t.Object({}, { additionalProperties: true }),
    authenticatorAttachment: t.Optional(t.String({ maxLength: 32 })),
  },
  { additionalProperties: true },
);

// NOTE: a registration challenge is a row id (uuid) and a sign-in one a signed
// token; one shape for both, so a challenge presented on the wrong path is a
// 400 "challenge" like any other bad one, not a 422.
export const ChallengeId = t.String({ minLength: 1, maxLength: 1024 });
const PasskeyIdParams = t.Object({
  id: t.String({ minLength: 1, maxLength: CREDENTIAL_ID_MAX_LENGTH }),
});

function passkeyErrorMessage(code: PasskeyErrorCode): string {
  switch (code) {
    case "challenge":
      return translate(
        "errors.passkeyChallenge",
        "The time to confirm ran out. Try again.",
      );
    // NOTE: a passkey removed from the account, one from another app on the
    // same domain, and a signature that does not check out read the same:
    // the way forward is the same.
    case "unknownPasskey":
      return translate(
        "errors.passkeyUnknown",
        "This passkey is not linked to any account here. It may have been removed; sign in another way.",
      );
    case "registrationRejected":
      return translate(
        "errors.passkeyRegistrationRejected",
        "The device did not confirm the passkey. Try again.",
      );
    case "notFound":
      return translate("errors.passkeyNotFound", "Passkey not found");
    case "sessionChanged":
      return translate("errors.unauthorized", "Unauthorized");
    // NOTE: the counter moved past this assertion while it was checked: two
    // devices answered for the same passkey, or one is a copy.
    case "counterRegressed":
      return translate(
        "errors.passkeyCounterRegressed",
        "This passkey could not be verified. Try again, or sign in another way.",
      );
    case "lastSignInMethod":
      return translate(
        "errors.passkeyLastSignInMethod",
        "This passkey is the only way into your account right now. Add another passkey before removing it.",
      );
  }
}

const serialize = (p: Awaited<ReturnType<typeof listPasskeys>>[number]) => ({
  id: p.id,
  name: p.name,
  provider: p.provider,
  createdAt: p.createdAt.toISOString(),
  lastUsedAt: p.lastUsedAt?.toISOString() ?? null,
});

// NOTE: fazer-ai/projects#633, ported from bunfire. Passkeys belong to people: an agent never holds
// a session, so it can neither register one nor be signed in by one (the service also refuses an
// AGENT or a deactivated account at sign-in, with the same answer as an unknown passkey).
export const passkeysController = new Elysia({
  prefix: "/auth/passkeys",
  tags: ["Auth"],
})
  .use(attemptWatch)
  .use(authPlugin)
  .use(passwordPruneMiddleware)
  .post("/login/options", () => loginOptions(), {
    detail: {
      ...successResponses({
        200: jsonResponse(
          docText(
            "openapi.passkeys.loginOptionsResponse",
            "Returns `{ challengeId, options }`. The signed token in `challengeId` expires after five minutes.",
          ),
          PasskeyLoginOptionsSchema,
        ),
      }),
      ...doc(
        docText(
          "openapi.passkeys.startAPasskeySignIn.summary",
          "Start a passkey sign-in",
        ),
        docText(
          "openapi.passkeys.startAPasskeySignIn.description",
          "Starts passkey sign-in with a single-use challenge for `navigator.credentials.get`. The browser can offer passkeys for this domain without asking for an email address.",
        ),
      ),
      security: [],
    },
    response: errors(503),
  })
  .post(
    "/login",
    async ({ body, setAuthCookie, status }) => {
      let user: Awaited<ReturnType<typeof loginWithPasskey>>;
      try {
        user = await loginWithPasskey(
          body.challengeId,
          body.response as unknown as AuthenticationResponseJSON,
        );
      } catch (error) {
        if (!(error instanceof PasskeyError)) throw error;
        if (error.code === "challenge") {
          return status(400, { error: passkeyErrorMessage(error.code) });
        }
        return status(401, {
          error: passkeyErrorMessage(
            error.code === "counterRegressed" ? error.code : "unknownPasskey",
          ),
        });
      }
      // NOTE: bound to the password the row holds now, as Google sign-in is:
      // the proof is the passkey, and a later password change still revokes
      // the session.
      await setAuthCookie(user, user.passwordHash, "passkey");
      inBackground(() =>
        updateLastLogin(user.id)
          .then(() => undefined)
          .catch((error) => {
            logger.warn(
              { error, userId: user.id.toString() },
              "Failed to update last login",
            );
          }),
      );
      return { user: sessionUser(user) };
    },
    {
      body: t.Object({ challengeId: ChallengeId, response: Credential }),
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.signInWithAPasskey.summary",
            "Sign in with a passkey",
          ),
          docText(
            "openapi.passkeys.signInWithAPasskey.description",
            "Signs in with a passkey and sets the authentication cookie on success. Use a new challenge for each attempt, since a failed attempt also consumes it.",
          ),
        ),
        security: [],
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.success.signedIn",
              "The person, signed in, with the authentication cookie set.",
            ),
            SessionUserResponseSchema,
          ),
        }),
      },
      beforeHandle: jsonRequestOnly,
      response: errors(400, 401, 415, 503),
    },
  )
  .guard({ requireAuth: true })
  .get(
    "",
    async ({ getAuthUser, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      const passkeys = await listPasskeys(user.id);
      return { passkeys: passkeys.map(serialize) };
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.listMyPasskeys.summary",
            "List my passkeys",
          ),
          docText(
            "openapi.passkeys.listMyPasskeys.description",
            "Name, provider (from the authenticator's AAGUID, or the browser and OS it was created from), created and last used.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.success.list",
              "The passkeys of the account.",
            ),
            t.Object({ passkeys: t.Array(PasskeySchema) }),
          ),
        }),
      },
      response: errors(401, 503),
    },
  )
  .post(
    "/register/options",
    async ({ getAuthSession, body, set, status }) => {
      const session = await getAuthSession();
      const user = session?.user;
      if (!session || !user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      const { conditional, ...proof } = body;
      // NOTE: fazer-ai/projects#1032, as the template's #331. A password proof answers 403 while password
      // sign-in is off; a recent sign-in or Google proves it instead.
      if (proof.password !== undefined) {
        const passwordOff = passwordLoginRefusal();
        if (passwordOff) return status(403, passwordOff);
      }
      // NOTE: right after a password or Google sign-in the person has just
      // proven the credential, so a request carrying no proof is let through
      // (#298). A proof that is sent is always checked, inside the window too.
      // NOTE: Codex r2 on fazer-ai/projects#633. Read before any proof is checked and stored on the
      // challenge: the registration is refused if the account says otherwise by then.
      const twoFactorEnabledAt = await twoFactorEnabledAtOf(user.id);
      const noProof =
        proof.password === undefined && proof.googleCredential === undefined;
      const viaRecentSignIn =
        noProof && (await recentSignInProves(user.id, session.signIn));
      let proven = viaRecentSignIn;
      if (!proven) {
        try {
          proven = await proveAccountOwner(user.id, proof);
        } catch (error) {
          // NOTE: fazer-ai/projects#1188. The account's budget of wrong passwords is spent: refused
          // like the IP limiter, the right password included.
          if (!(error instanceof PasswordBudgetExceededError)) throw error;
          return refusePasswordBudget(set, error.wait);
        }
      }
      // NOTE: 400, not 401: a wrong password here is not a dead session, and
      // a 401 would sign the client out.
      if (!proven) {
        return status(400, {
          error: translate(
            "errors.passkeyReauthFailed",
            "Could not confirm it is you. Check your password, or sign in with the Google account linked to this one.",
          ),
        });
      }
      // NOTE: a passkey signs in without the second factor, so with two-step
      // verification on, a password alone must not be enough to add one: a
      // stolen session plus a phished password would plant a way in that
      // skips the code for good. Only a request whose proof can only have
      // been Google is exempt, as a Google sign-in needs no code: a password
      // sent next to a Google field is checked first by proveAccountOwner,
      // so the presence of the field says nothing about what was verified.
      // NOTE: a session from a recent sign-in already passed the second
      // factor at that sign-in (the cookie is only issued after the code), so
      // the window that skips the password skips the code too.
      if (
        !viaRecentSignIn &&
        (proof.password !== undefined || proof.googleCredential === undefined)
      ) {
        try {
          await requireSecondFactorIfEnabled(user.id, proof.code);
        } catch (error) {
          if (!(error instanceof TwoFactorError)) throw error;
          if (error.code === "locked") {
            return status(403, {
              error: translate(
                "errors.twoFactorLocked",
                "Too many wrong codes in the last day. Wait and try again later, or sign in with a passkey or Google if you have one.",
              ),
            });
          }
          return status(400, {
            error: translate(
              "errors.twoFactorCodeInvalid",
              "That code did not work. Use the current code from your app, or an unused recovery code.",
            ),
          });
        }
      }
      return registrationOptions(user, { conditional, twoFactorEnabledAt });
    },
    {
      body: t.Object({
        // NOTE: the current password, so no maximum, as on /auth/password.
        password: t.Optional(t.String()),
        googleCredential: t.Optional(t.String({ maxLength: 8192 })),
        // NOTE: required when proving with the password on an account with
        // two-step verification on.
        code: t.Optional(
          t.String({
            maxLength: TWO_FACTOR_CODE_MAX_LENGTH,
            description: docText(
              "openapi.passkeys.registration.code",
              "A current authenticator code or an unused recovery code. Required when you supply your password and two-step verification is enabled.",
            ),
          }),
        ),
        conditional: t.Optional(
          t.Boolean({
            description: docText(
              "openapi.passkeys.registration.conditional",
              'Set `conditional: true` to request options for the browser\'s silent upgrade with `mediation: "conditional"`. The response may omit both user presence and user verification.',
            ),
          }),
        ),
      }),
      detail: {
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.registrationOptionsResponse",
              "Returns `{ challengeId, options }` with a challenge that expires after five minutes. The options request a discoverable credential and exclude your existing passkeys. User verification is required by default and preferred when `conditional: true`.",
            ),
            PasskeyRegisterOptionsSchema,
          ),
        }),
        ...doc(
          docText(
            "openapi.passkeys.startRegisteringAPasskey.summary",
            "Start registering a passkey",
          ),
          docText(
            "openapi.passkeys.startRegisteringAPasskey.description",
            "Starts passkey registration with a single-use challenge for `navigator.credentials.create`. A password or Google sign-in in the last five minutes is enough to verify your identity. Otherwise, verify with your current password or a Google ID token for the Google identity linked to your account.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
      },
      beforeHandle: jsonRequestOnly,
      response: {
        ...errors(400, 401, 403, 415, 503),
        ...passwordBudgetErrors(),
      },
    },
  )
  .post(
    "/register",
    async ({ getAuthSession, body, request, status }) => {
      const session = await getAuthSession();
      const user = session?.user;
      if (!session || !user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        const passkey = await registerPasskey(
          user.id,
          session.pwd,
          body.challengeId,
          body.response as unknown as RegistrationResponseJSON,
          body.name,
          deviceFromUserAgent(request.headers.get("user-agent")),
        );
        logger.info(
          { userId: user.id.toString(), passkeyId: passkey.id },
          "Passkey registered",
        );
        return { passkey: serialize(passkey) };
      } catch (error) {
        if (!(error instanceof PasskeyError)) throw error;
        // NOTE: the password changed while the ceremony ran, which revoked
        // this session: a 401 signs the client out, as it should.
        if (error.code === "sessionChanged") {
          return status(401, { error: passkeyErrorMessage(error.code) });
        }
        // NOTE: 400 otherwise, never 401: the session was accepted, and a 401
        // would read to the client as an expired session and sign it out.
        return status(400, { error: passkeyErrorMessage(error.code) });
      }
    },
    {
      body: t.Object({
        challengeId: ChallengeId,
        response: Credential,
        name: t.Optional(t.String({ maxLength: PASSKEY_NAME_MAX_LENGTH })),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.registerAPasskey.summary",
            "Register a passkey",
          ),
          docText(
            "openapi.passkeys.registerAPasskey.description",
            "Spends the challenge whether or not the passkey is accepted. 400 when the challenge is unknown, spent, expired or someone else's, or the device's answer does not verify.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText("openapi.passkeys.success.registered", "The new passkey."),
            t.Object({ passkey: PasskeySchema }),
          ),
        }),
      },
      beforeHandle: jsonRequestOnly,
      response: errors(400, 401, 415, 503),
    },
  )
  .get(
    "/offer",
    async ({ getAuthSession, status }) => {
      const session = await getAuthSession();
      if (!session) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      const until = await passkeyOfferWindow(session.user.id, session.signIn);
      return { offer: until !== null, expiresAt: until?.toISOString() ?? null };
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.shouldTheAppOfferAPasskey.summary",
            "Should the app offer a passkey now",
          ),
          docText(
            "openapi.passkeys.shouldTheAppOfferAPasskey.description",
            "True within 5 minutes of a password sign-in, for an account with no passkey that has not declined the offer in the last 30 days nor 3 times in all. `expiresAt` is when that window closes, after which registering asks for the password again.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.success.offer",
              "`expiresAt` is null when there is nothing to offer.",
            ),
            t.Object({ offer: t.Boolean(), expiresAt: nullableDateTime }),
          ),
        }),
      },
      response: errors(401, 503),
    },
  )
  .post(
    "/offer/dismiss",
    async ({ getAuthUser, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      await dismissPasskeyOffer(user.id);
      return { success: true };
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.declineThePasskeyOffer.summary",
            "Decline the passkey offer",
          ),
          docText(
            "openapi.passkeys.declineThePasskeyOffer.description",
            'Records "not now" on the account: the offer stays away for 30 days, and after the third time for good. Settings → Security still adds a passkey.',
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.success.offerDismissed",
              "The offer was declined.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 503),
    },
  )
  .patch(
    "/:id",
    async ({ getAuthUser, params, body, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        await renamePasskey(user.id, params.id, body.name);
      } catch (error) {
        if (!(error instanceof PasskeyError)) throw error;
        return status(404, { error: passkeyErrorMessage(error.code) });
      }
      return { success: true };
    },
    {
      params: PasskeyIdParams,
      body: t.Object({
        name: t.Union([
          t.String({ maxLength: PASSKEY_NAME_MAX_LENGTH }),
          t.Null(),
        ]),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.renameOneOfMyPasskeys.summary",
            "Rename one of my passkeys",
          ),
          docText(
            "openapi.passkeys.renameOneOfMyPasskeys.description",
            "An empty or null name clears it, and the list falls back to the provider and date. 404 for a passkey that is not the caller's.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.success.renamed",
              "The passkey has its new name.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: errors(401, 404, 503),
    },
  )
  .delete(
    "/:id",
    async ({ getAuthUser, params, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        await removePasskey(user.id, params.id);
      } catch (error) {
        if (!(error instanceof PasskeyError)) throw error;
        if (error.code === "lastSignInMethod") {
          return status(409, { error: passkeyErrorMessage(error.code) });
        }
        return status(404, { error: passkeyErrorMessage(error.code) });
      }
      logger.info(
        { userId: user.id.toString(), passkeyId: params.id },
        "Passkey removed",
      );
      return { success: true };
    },
    {
      params: PasskeyIdParams,
      detail: {
        ...doc(
          docText(
            "openapi.passkeys.removeOneOfMyPasskeys.summary",
            "Remove one of my passkeys",
          ),
          docText(
            "openapi.passkeys.removeOneOfMyPasskeys.description",
            "Removes one of your passkeys. Sessions opened with that passkey stay active until you change your password or otherwise end them.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.passkeys.success.removed",
              "The passkey was removed.",
            ),
            SuccessSchema,
          ),
        }),
      },
      response: {
        ...errors(401, 404, 503),
        409: t.Object(
          { error: t.String() },
          {
            description: docText(
              "openapi.passkeys.removeLastPasskeyConflict",
              "Conflict. The account's last passkey can only be removed while another enabled sign-in method remains: a password with password login on, a linked Google account with Google sign-in on, or an email code with that login and mail on.",
            ),
          },
        ),
      },
    },
  );
