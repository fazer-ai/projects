import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { signInExclusive, useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { isServerRedirect } from "@/client/lib/safeRedirect";
import type { ApiErrorPayload } from "@/client/lib/types";

type SignInResponse =
  | Awaited<ReturnType<typeof api.api.auth.google.post>>
  | Awaited<ReturnType<typeof api.api.auth.google.code.post>>;

interface UseGoogleSignInOptions {
  // NOTE: `code` is the server's, when it names one (`invalid_setup_token`, fazer-ai/projects#1110).
  onError: (message: string, code?: string) => void;
  // Where to land after a successful sign-in. Defaults to "/" for the page
  // (Setup) that has no post-login destination of its own; LoginPage
  // passes the validated `?redirect=` target.
  redirectTo?: string;
  // NOTE: fazer-ai/projects#650. The invite the screen is on its way to, which admits a new account
  // for its address with sign-up closed.
  inviteToken?: string | null;
}

// NOTE: fazer-ai/projects#851. The organization the setup screen names, both fields optional; the
// server reads it only for the first-run bootstrap.
type NewOrganizationBody = { name?: string; slug?: string };

interface UseGoogleSignInResult {
  pending: boolean;
  // NOTE: `setupToken` is only used by the first-run bootstrap (creating the
  // initial admin via Google from /setup); ignored once a user exists.
  signIn: (
    credential: string,
    setupToken?: string,
    organization?: NewOrganizationBody,
  ) => Promise<void>;
  // NOTE: the authorization code from the GIS code client (fazer-ai/projects#239), when the server
  // advertises `flow: "code"`. Same landing, same errors, same lock as `signIn`.
  signInWithCode: (
    code: string,
    setupToken?: string,
    organization?: NewOrganizationBody,
  ) => Promise<void>;
}

export function useGoogleSignIn({
  onError,
  redirectTo = "/",
  inviteToken = null,
}: UseGoogleSignInOptions): UseGoogleSignInResult {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { login } = useAuth();
  const [pending, setPending] = useState(false);
  // NOTE: Synchronous lock so two rapid credential callbacks cannot both pass
  // the guard before React commits the `pending` state update.
  const inFlightRef = useRef(false);

  const run = async (
    request: (signal: AbortSignal) => Promise<SignInResponse>,
  ) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setPending(true);
    try {
      // NOTE: a logout still on its way would clear the cookie this sign-in sets, so the sign-in runs
      // under the lock every logout takes, through `login` (Codex r38 and r42 on #437).
      const { data, error: apiError } = await signInExclusive(
        async (signal) => {
          const answer = await request(signal);
          if (!answer.error && answer.data?.user) login(answer.data.user);
          return answer;
        },
      );
      if (apiError) {
        const refusal = apiError.value as ApiErrorPayload | null;
        onError(
          refusal?.error ||
            t("auth.googleSignInFailed", "Google sign-in failed"),
          refusal?.code,
        );
        return;
      }
      if (data?.user) {
        // NOTE: A server destination (the MCP authorization endpoint) is followed by LoginPage
        // itself once `user` is set, with a full navigation (see `isServerRedirect`).
        if (!isServerRedirect(redirectTo)) {
          navigate(redirectTo, { replace: true });
        }
      }
    } catch {
      onError(t("auth.googleSignInFailed", "Google sign-in failed"));
    } finally {
      inFlightRef.current = false;
      setPending(false);
    }
  };

  const signIn = (
    credential: string,
    setupToken?: string,
    organization?: NewOrganizationBody,
  ) =>
    run((signal) =>
      api.api.auth.google.post(
        {
          credential,
          ...(setupToken ? { setupToken } : {}),
          ...(inviteToken ? { inviteToken } : {}),
          ...(organization ? { organization } : {}),
        },
        { fetch: { signal } },
      ),
    );

  // NOTE: `X-Requested-With` is what the server requires on this route, per Google's guidance for
  // the popup code flow: a custom header a cross-site form cannot send.
  const signInWithCode = (
    code: string,
    setupToken?: string,
    organization?: NewOrganizationBody,
  ) =>
    run((signal) =>
      api.api.auth.google.code.post(
        {
          code,
          ...(setupToken ? { setupToken } : {}),
          ...(inviteToken ? { inviteToken } : {}),
          ...(organization ? { organization } : {}),
        },
        {
          headers: { "x-requested-with": "XmlHttpRequest" },
          fetch: { signal },
        },
      ),
    );

  return { pending, signIn, signInWithCode };
}
