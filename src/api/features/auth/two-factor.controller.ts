import { Elysia, t } from "elysia";
import { attemptWatch } from "@/api/features/auth/attempt-watch";
import { updateLastLogin } from "@/api/features/auth/auth.service";
import {
  PasswordBudgetExceededError,
  refusePasswordBudget,
} from "@/api/features/auth/password-budget.service";
import {
  passwordLoginDisabledMessage,
  passwordLoginRefusal,
} from "@/api/features/auth/password-login";
import {
  SessionUserResponseSchema,
  sessionUser,
} from "@/api/features/auth/session-user";
import {
  completePendingLogin,
  confirmEnrollment,
  disableTwoFactor,
  getTwoFactorStatus,
  regenerateRecoveryCodes,
  startEnrollment,
  TwoFactorError,
} from "@/api/features/auth/two-factor.service";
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
import {
  count,
  nullableDateTime,
  SuccessSchema,
} from "@/api/lib/response-schemas";
import { passwordPruneMiddleware } from "@/api/middlewares/password-prune";
import config from "@/config";
import { TWO_FACTOR_CODE_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: the CURRENT password, so no maximum, like /auth/login and
// /auth/password: whatever an account was created with (bun set-admin takes
// any length) has to be accepted here.
const CurrentPassword = t.String({ minLength: 1 });

// NOTE: the settings routes read the browser session and never an API key, so the document says
// so instead of inheriting a default that lists the key.
const SESSION_COOKIE_ONLY = [{ sessionCookie: [] }];

// NOTE: a TOTP code is 6 digits, a recovery code 10 characters with an
// optional separator; the cap only bounds the body.
const Code = t.String({ minLength: 1, maxLength: TWO_FACTOR_CODE_MAX_LENGTH });

function twoFactorErrorMessage(code: TwoFactorError["code"]): string {
  switch (code) {
    case "noPassword":
      return translate(
        "errors.twoFactorNeedsPassword",
        "Two-step verification protects the password sign-in, and this account has no password.",
      );
    case "wrongPassword":
      return translate(
        "errors.currentPasswordIncorrect",
        "The current password is incorrect",
      );
    case "alreadyEnabled":
      return translate(
        "errors.twoFactorAlreadyEnabled",
        "Two-step verification is already on.",
      );
    case "notEnabled":
      return translate(
        "errors.twoFactorNotEnabled",
        "Two-step verification is not on.",
      );
    case "noEnrollment":
      return translate(
        "errors.twoFactorNoEnrollment",
        "Start the setup again to get a new QR code.",
      );
    case "invalidCode":
      return translate(
        "errors.twoFactorCodeInvalid",
        "That code did not work. Use the current code from your app, or an unused recovery code.",
      );
    case "sessionChanged":
      return translate("errors.unauthorized", "Unauthorized");
    case "locked":
      return translate(
        "errors.twoFactorLocked",
        "Too many wrong codes in the last day. Wait and try again later, or sign in with a passkey or Google if you have one.",
      );
  }
}

// NOTE: fazer-ai/projects#633, ported from bunfire. Two-step verification guards the password
// sign-in of a person; an agent never holds a session, so none of this reaches one. Every POST is
// JSON only, like the password routes: a form post from another site could otherwise drive them.
export const twoFactorController = new Elysia({
  prefix: "/auth",
  tags: ["Auth"],
})
  .use(attemptWatch)
  .use(authPlugin)
  .use(passwordPruneMiddleware)
  .post(
    "/login/2fa",
    async ({ body, setAuthCookie, status }) => {
      // NOTE: fazer-ai/projects#1032, as the template's #331. The second step of a password sign-in: with
      // password sign-in off, a pending one from before a restart that turned it off does not finish. One
      // after the code by e-mail (EMAIL_CODE_LOGIN_ENABLED) needs no password, so with the code on the
      // route stays open and the token says which first step it followed.
      const passwordOff = passwordLoginRefusal();
      if (passwordOff && !config.emailCodeLoginEnabled) {
        return status(403, passwordOff);
      }
      const outcome = await completePendingLogin(body.token, body.code);
      if (!outcome.ok) {
        if (outcome.reason === "passwordOff") {
          return status(403, { error: passwordLoginDisabledMessage() });
        }
        if (outcome.reason === "invalidCode") {
          return status(400, {
            error: twoFactorErrorMessage("invalidCode"),
          });
        }
        if (outcome.reason === "locked") {
          return status(403, { error: twoFactorErrorMessage("locked") });
        }
        return status(401, {
          error: translate(
            "errors.twoFactorExpired",
            "Your sign-in timed out. Start it again.",
          ),
        });
      }
      // NOTE: bound to the hash the password step checked, which the pending
      // token carried and the transaction re-read: a password change in
      // between already failed above.
      await setAuthCookie(
        outcome.user,
        outcome.passwordHash,
        outcome.firstStep === "email" ? "email+code" : "password+code",
      );
      inBackground(() =>
        updateLastLogin(outcome.user.id)
          .then(() => undefined)
          .catch((error) => {
            logger.warn(
              { error, userId: outcome.user.id.toString() },
              "Failed to update last login",
            );
          }),
      );
      return { user: sessionUser(outcome.user) };
    },
    {
      body: t.Object({
        token: t.String({
          minLength: 1,
          maxLength: 2048,
          description: docText(
            "openapi.auth.finishASignInWithThe.token",
            "The `twoFactorToken` returned for the pending sign-in by `POST /auth/login` or `POST /auth/code/verify`.",
          ),
        }),
        code: Code,
      }),
      detail: {
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.auth.finishASignInWithThe.signedIn",
              "Returns `{ user }` and sets the authentication cookie.",
            ),
            SessionUserResponseSchema,
          ),
        }),
        ...doc(
          docText(
            "openapi.auth.finishASignInWithThe.summary",
            "Finish a sign-in with the second factor",
          ),
          docText(
            "openapi.auth.finishASignInWithThe.description",
            "Completes a pending sign-in with an authenticator app code or an unused recovery code.",
          ),
        ),
        security: [],
      },
      beforeHandle: jsonRequestOnly,
      response: {
        ...errors(400, 403, 415),
        401: t.Object(
          { error: t.String() },
          {
            description: docText(
              "openapi.auth.finishASignInWithThe.response401",
              "Unauthorized due to missing or invalid credentials. Start again with the first factor used (the password or the email code) if the pending sign-in has expired after 5 minutes, reached 5 incorrect codes, already been used, or the password has changed.",
            ),
          },
        ),
      },
    },
  )
  .guard({ requireAuth: true })
  .get(
    "/2fa",
    async ({ getAuthUser, status }) => {
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      return getTwoFactorStatus(user.id);
    },
    {
      detail: {
        ...doc(
          docText(
            "openapi.auth.readMyTwoStepVerificationStatus.summary",
            "Read my two-step verification status",
          ),
          docText(
            "openapi.auth.readMyTwoStepVerificationStatus.description",
            "Whether it is on, since when, and how many recovery codes are still unused.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.twoFactor.success.status",
              "`enabledAt` is null while two-step verification is off.",
            ),
            t.Object({
              enabled: t.Boolean(),
              enabledAt: nullableDateTime,
              recoveryCodesRemaining: count,
            }),
          ),
        }),
      },
      response: errors(401, 503),
    },
  )
  .post(
    "/2fa/enroll",
    async ({ body, getAuthUser, set, status }) => {
      // NOTE: fazer-ai/projects#1032, as the template's #331. Two-step verification is checked with the
      // password, so with password sign-in off these answer 403. An account that already has it keeps it.
      const passwordOff = passwordLoginRefusal();
      if (passwordOff) return status(403, passwordOff);
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        return await startEnrollment(user, body.password);
      } catch (error) {
        if (error instanceof PasswordBudgetExceededError) {
          return refusePasswordBudget(set, error.wait);
        }
        if (!(error instanceof TwoFactorError)) throw error;
        if (error.code === "alreadyEnabled") {
          return status(409, { error: twoFactorErrorMessage(error.code) });
        }
        // NOTE: 400, not 401: a wrong password is not a dead session.
        return status(400, { error: twoFactorErrorMessage(error.code) });
      }
    },
    {
      body: t.Object({ password: CurrentPassword }),
      detail: {
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.auth.startTurningOnTwoStepVerification.enrollment",
              "Returns a new `secret` and its `otpauthUri` for the authenticator app’s QR code.",
            ),
            t.Object({ secret: t.String(), otpauthUri: t.String() }),
          ),
        }),
        ...doc(
          docText(
            "openapi.auth.startTurningOnTwoStepVerification.summary",
            "Start turning on two-step verification",
          ),
          docText(
            "openapi.auth.startTurningOnTwoStepVerification.description",
            "Starts two-step verification setup for an authenticator app. To activate it, finish with `POST /auth/2fa/enroll/confirm`.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
      },
      beforeHandle: jsonRequestOnly,
      response: {
        ...errors(400, 401, 403, 409, 415, 503),
        ...passwordBudgetErrors(),
      },
    },
  )
  .post(
    "/2fa/enroll/confirm",
    async ({ body, getAuthSession, status }) => {
      // NOTE: fazer-ai/projects#1032, as the template's #331. Two-step verification is checked with the
      // password, so with password sign-in off these answer 403. An account that already has it keeps it.
      const passwordOff = passwordLoginRefusal();
      if (passwordOff) return status(403, passwordOff);
      const session = await getAuthSession();
      if (!session) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        const result = await confirmEnrollment(
          session.user.id,
          session.pwd,
          body.code,
        );
        logger.info(
          { userId: session.user.id.toString() },
          "Two-step verification turned on",
        );
        return result;
      } catch (error) {
        if (!(error instanceof TwoFactorError)) throw error;
        // NOTE: the password changed while this ran, which revoked this
        // session: a 401 signs the client out, as it should.
        if (error.code === "sessionChanged") {
          return status(401, { error: twoFactorErrorMessage(error.code) });
        }
        if (error.code === "locked") {
          return status(403, { error: twoFactorErrorMessage(error.code) });
        }
        if (error.code === "alreadyEnabled") {
          return status(409, { error: twoFactorErrorMessage(error.code) });
        }
        return status(400, { error: twoFactorErrorMessage(error.code) });
      }
    },
    {
      body: t.Object({ code: t.String({ pattern: "^[0-9]{6}$" }) }),
      detail: {
        ...doc(
          docText(
            "openapi.auth.confirmTwoStepVerificationWithA.summary",
            "Confirm two-step verification with a code",
          ),
          docText(
            "openapi.auth.confirmTwoStepVerificationWithA.description",
            "Activates two-step verification after you confirm enrollment with a code from the authenticator app. Save the 10 recovery codes returned by this call, since they are shown only once. Change your password if you also need to sign out other sessions.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.twoFactor.success.confirmed",
              "Two-step verification is on. `recoveryCodes` is shown only here.",
            ),
            t.Object({ recoveryCodes: t.Array(t.String()) }),
          ),
        }),
      },
      beforeHandle: jsonRequestOnly,
      response: errors(400, 401, 403, 409, 415, 503),
    },
  )
  .post(
    "/2fa/disable",
    async ({ body, getAuthUser, set, status }) => {
      // NOTE: fazer-ai/projects#1032, as the template's #331. Two-step verification is checked with the
      // password, so with password sign-in off these answer 403. An account that already has it keeps it.
      const passwordOff = passwordLoginRefusal();
      if (passwordOff) return status(403, passwordOff);
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        await disableTwoFactor(user.id, body.password, body.code);
      } catch (error) {
        if (error instanceof PasswordBudgetExceededError) {
          return refusePasswordBudget(set, error.wait);
        }
        if (!(error instanceof TwoFactorError)) throw error;
        if (error.code === "locked") {
          return status(403, { error: twoFactorErrorMessage(error.code) });
        }
        return status(400, { error: twoFactorErrorMessage(error.code) });
      }
      logger.info(
        { userId: user.id.toString() },
        "Two-step verification turned off",
      );
      return { success: true };
    },
    {
      body: t.Object({
        password: CurrentPassword,
        code: Code,
      }),
      detail: {
        ...doc(
          docText(
            "openapi.auth.turnOffTwoStepVerification.summary",
            "Turn off two-step verification",
          ),
          docText(
            "openapi.auth.turnOffTwoStepVerification.description",
            "Turns off two-step verification after you verify your identity with your current password and an authenticator code or unused recovery code. This invalidates all recovery codes.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.twoFactor.success.disabled",
              "Two-step verification is off.",
            ),
            SuccessSchema,
          ),
        }),
      },
      beforeHandle: jsonRequestOnly,
      response: {
        ...errors(400, 401, 403, 415, 503),
        ...passwordBudgetErrors(),
      },
    },
  )
  .post(
    "/2fa/recovery-codes",
    async ({ body, getAuthUser, set, status }) => {
      // NOTE: fazer-ai/projects#1032, as the template's #331. Two-step verification is checked with the
      // password, so with password sign-in off these answer 403. An account that already has it keeps it.
      const passwordOff = passwordLoginRefusal();
      if (passwordOff) return status(403, passwordOff);
      const user = await getAuthUser();
      if (!user) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      try {
        return await regenerateRecoveryCodes(user.id, body.password, body.code);
      } catch (error) {
        if (error instanceof PasswordBudgetExceededError) {
          return refusePasswordBudget(set, error.wait);
        }
        if (!(error instanceof TwoFactorError)) throw error;
        if (error.code === "locked") {
          return status(403, { error: twoFactorErrorMessage(error.code) });
        }
        return status(400, { error: twoFactorErrorMessage(error.code) });
      }
    },
    {
      body: t.Object({
        password: {
          ...CurrentPassword,
          description: docText(
            "openapi.auth.generateNewRecoveryCodes.password",
            "Your current password.",
          ),
        },
        code: {
          ...Code,
          description: docText(
            "openapi.auth.generateNewRecoveryCodes.code",
            "A current authenticator code or an unused recovery code.",
          ),
        },
      }),
      detail: {
        ...doc(
          docText(
            "openapi.auth.generateNewRecoveryCodes.summary",
            "Generate new recovery codes",
          ),
          docText(
            "openapi.auth.generateNewRecoveryCodes.description",
            "Replaces the current set of recovery codes for two-step verification and invalidates the previous set. Save the 10 new codes returned by this call, since they are shown only once.",
          ),
        ),
        security: SESSION_COOKIE_ONLY,
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.twoFactor.success.recoveryCodes",
              "The new recovery codes, shown only here.",
            ),
            t.Object({ recoveryCodes: t.Array(t.String()) }),
          ),
        }),
      },
      beforeHandle: jsonRequestOnly,
      response: {
        ...errors(400, 401, 403, 415, 503),
        ...passwordBudgetErrors(),
      },
    },
  );
