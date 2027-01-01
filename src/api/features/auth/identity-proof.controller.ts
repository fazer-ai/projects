import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { type Context, Elysia, t } from "elysia";
import { IdentityProofOptionsSchema } from "@/api/features/auth/auth.schemas";
import {
  type IdentityProof,
  IdentityProofError,
  identityProofOptions,
} from "@/api/features/auth/identity-proof.service";
import { refusePasswordBudget } from "@/api/features/auth/password-budget.service";
import { passwordLoginRefusal } from "@/api/features/auth/password-login";
import {
  ChallengeId,
  Credential,
} from "@/api/features/passkeys/passkeys.controller";
import { authPlugin } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import {
  docText,
  errors,
  jsonResponse,
  sessionDoc,
  successResponses,
} from "@/api/lib/openapi";
import { TWO_FACTOR_CODE_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: fazer-ai/projects#1216. The `proof` of a route that asks a browser session who it is. A
// function, not a constant: each route's schema is its own object in the document.
export const identityProofBody = () =>
  t.Optional(
    t.Object(
      {
        // NOTE: the current password, so no maximum, as on /auth/password.
        password: t.Optional(t.String()),
        code: t.Optional(t.String({ maxLength: TWO_FACTOR_CODE_MAX_LENGTH })),
        googleCredential: t.Optional(t.String({ maxLength: 8192 })),
        passkey: t.Optional(
          t.Object({ challengeId: ChallengeId, response: Credential }),
        ),
      },
      {
        description: docText(
          "openapi.identityProof.body",
          "Confirms who is asking, for a browser session only: `password` (with `code` when two-step verification is on), `googleCredential` or `passkey`. It can be left out within 5 minutes of signing in. An API key or an authorized app never sends it.",
        ),
      },
    ),
  );

// NOTE: the browser's own shape, whose envelope alone the schema checks.
export function identityProofOf(
  proof:
    | {
        password?: string;
        code?: string;
        googleCredential?: string;
        passkey?: { challengeId: string; response: unknown };
      }
    | undefined,
): IdentityProof | null {
  if (
    !proof ||
    (proof.password === undefined &&
      proof.googleCredential === undefined &&
      proof.passkey === undefined)
  )
    return null;
  return {
    ...proof,
    passkey: proof.passkey && {
      challengeId: proof.passkey.challengeId,
      response: proof.passkey.response as AuthenticationResponseJSON,
    },
  };
}

// NOTE: never a 401, which would sign the client out: the session is fine, the proof is not.
export function identityProofRefusal(
  error: unknown,
  set: Context["set"],
): { error: string; code: string } | null {
  if (!(error instanceof IdentityProofError)) return null;
  const answer = (status: number, message: string) => {
    set.status = status;
    return { error: message, code: `identity_${error.code}` };
  };
  switch (error.code) {
    case "required":
      return answer(
        403,
        translate(
          "errors.identityRequired",
          "Confirm it is you to continue. If this account has no way to do it here, sign out and sign in again.",
        ),
      );
    case "wrong_password":
      return answer(
        400,
        translate(
          "errors.currentPasswordIncorrect",
          "The current password is incorrect",
        ),
      );
    case "wrong_google":
      return answer(
        400,
        translate(
          "errors.identityWrongGoogle",
          "Google did not confirm it is you. Use the Google account linked to this one.",
        ),
      );
    case "wrong_passkey":
      return answer(
        400,
        translate(
          "errors.identityWrongPasskey",
          "The passkey did not confirm it is you. Use one of this account's.",
        ),
      );
    case "passkey_expired":
      return answer(
        400,
        translate(
          "errors.identityPasskeyExpired",
          "The time to confirm with the passkey ran out. Confirm again.",
        ),
      );
    case "wrong_code":
      return answer(
        400,
        translate(
          "errors.twoFactorCodeInvalid",
          "That code did not work. Use the current code from your app, or an unused recovery code.",
        ),
      );
    case "code_locked":
      return answer(
        403,
        translate(
          "errors.twoFactorLocked",
          "Too many wrong codes in the last day. Wait and try again later, or sign in with a passkey or Google if you have one.",
        ),
      );
    case "password_off":
      return answer(403, passwordLoginRefusal()?.error ?? "");
    case "password_limited": {
      const { response } = refusePasswordBudget(
        set,
        error.wait as NonNullable<typeof error.wait>,
      );
      return answer(429, response.error);
    }
  }
}

export const identityProofController = new Elysia({
  prefix: "/auth",
  tags: ["Auth"],
})
  .use(authPlugin)
  .get(
    "/identity-proof",
    async ({ getAuthSession, status }) => {
      const session = await getAuthSession();
      if (!session) {
        return status(401, {
          error: translate("errors.unauthorized", "Unauthorized"),
        });
      }
      return identityProofOptions(session.user.id, session.signIn);
    },
    {
      detail: {
        ...sessionDoc(
          docText(
            "openapi.identityProof.options.summary",
            "List the ways I can confirm it is me",
          ),
          docText(
            "openapi.identityProof.options.description",
            "Returns what this account can use to confirm who is asking before a deletion is scheduled or a passkey is added. With `recentSignIn` true, nothing else is needed for the next `recentSignInSeconds`.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.identityProof.options.result",
              "Returns `{ recentSignIn, recentSignInSeconds, password, twoFactor, google, passkey }`. `recentSignInSeconds` is 0 when the sign-in is not recent. A passkey confirms a deletion, not another passkey.",
            ),
            IdentityProofOptionsSchema,
          ),
        }),
      },
      response: errors(401, 503),
    },
  );
