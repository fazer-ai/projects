import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  CodeInput,
  type CodeInputHandle,
  FormField,
  Input,
} from "@/client/components";
import {
  signInExclusive,
  type User,
  useAuth,
} from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import type { ApiErrorPayload } from "@/client/lib/types";
import { TWO_FACTOR_CODE_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: the second step of a password sign-in. The password already checked
// out; what is left is a code from the authenticator app or one of the
// recovery codes. A 401 means the pending sign-in itself is gone (timed out,
// out of attempts, password changed), so the person goes back to the
// password, carrying the server's message. Ported from bunfire (fazer-ai/projects#633); the code
// goes under the lock every logout takes, with `login` inside it, as the password sign-in does.
export function TwoFactorStep({
  token,
  onSignedIn,
  onRestart,
}: {
  token: string;
  onSignedIn: (user: User) => void;
  onRestart: (message?: string) => void;
}) {
  const { t } = useTranslation();
  const { login } = useAuth();
  const labelId = useId();
  const [mode, setMode] = useState<"app" | "recovery">("app");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const inFlightRef = useRef(false);
  const codeInput = useRef<CodeInputHandle>(null);

  // NOTE: a rejected code clears the boxes while they are disabled, which
  // drops focus; it goes back to the first box once they are usable again,
  // so the next code can be typed straight away.
  useEffect(() => {
    if (mode === "app" && error && !pending) codeInput.current?.focus();
  }, [mode, error, pending]);

  const submit = async (value: string) => {
    if (inFlightRef.current || !value.trim()) return;
    inFlightRef.current = true;
    setPending(true);
    setError("");
    try {
      const { data, error: apiError } = await signInExclusive(
        async (signal) => {
          const answer = await api.api.auth.login["2fa"].post(
            { token, code: value.trim() },
            { fetch: { signal } },
          );
          if (!answer.error && answer.data?.user) login(answer.data.user);
          return answer;
        },
      );
      if (apiError || !data) {
        const message =
          (apiError?.value as ApiErrorPayload | null)?.error ||
          t("auth.genericError", "Something went wrong. Please try again.");
        if (apiError?.status === 401) {
          onRestart(message);
          return;
        }
        setCode("");
        setError(message);
        return;
      }
      onSignedIn(data.user);
    } catch {
      setError(
        t("auth.genericError", "Something went wrong. Please try again."),
      );
    } finally {
      inFlightRef.current = false;
      setPending(false);
    }
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit(code);
  };

  const switchMode = () => {
    setMode((current) => (current === "app" ? "recovery" : "app"));
    setCode("");
    setError("");
  };

  return (
    <form
      onSubmit={onSubmit}
      className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8"
    >
      <h1 className="mb-2 text-center text-2xl font-semibold text-text-primary">
        {t("auth.twoFactorTitle", "Two-step verification")}
      </h1>
      <p className="text-center text-sm text-text-secondary">
        {mode === "app"
          ? t(
              "auth.twoFactorAppHint",
              "Enter the 6-digit code from your authenticator app.",
            )
          : t(
              "auth.twoFactorRecoveryHint",
              "Enter one of the recovery codes you saved when you turned this on. Each one works once.",
            )}
      </p>

      {mode === "app" ? (
        <div className="space-y-2">
          <p id={labelId} className="sr-only">
            {t("auth.twoFactorCodeLabel", "Authentication code")}
          </p>
          <CodeInput
            ref={codeInput}
            value={code}
            onChange={(value) => {
              setCode(value);
              setError("");
            }}
            onComplete={(value) => void submit(value)}
            disabled={pending}
            error={!!error}
            autoFocus
            aria-labelledby={labelId}
          />
          {error && (
            <p role="alert" className="text-center text-sm text-error">
              {error}
            </p>
          )}
        </div>
      ) : (
        <FormField
          label={t("auth.twoFactorRecoveryLabel", "Recovery code")}
          error={error || null}
        >
          <Input
            value={code}
            autoFocus
            autoComplete="off"
            maxLength={TWO_FACTOR_CODE_MAX_LENGTH}
            disabled={pending}
            placeholder="xxxxx-xxxxx"
            onChange={(e) => {
              setCode(e.target.value);
              setError("");
            }}
          />
        </FormField>
      )}

      <Button
        type="submit"
        loading={pending}
        disabled={mode === "app" ? !/^\d{6}$/.test(code) : !code.trim()}
        className="w-full"
      >
        {t("auth.twoFactorVerify", "Verify")}
      </Button>

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <button
          type="button"
          className="text-accent hover:underline"
          onClick={switchMode}
          disabled={pending}
        >
          {mode === "app"
            ? t("auth.twoFactorUseRecovery", "Use a recovery code")
            : t("auth.twoFactorUseApp", "Use the code from the app")}
        </button>
        <button
          type="button"
          className="text-text-secondary hover:underline"
          onClick={() => onRestart()}
          disabled={pending}
        >
          {t("auth.twoFactorBack", "Back to sign in")}
        </button>
      </div>
    </form>
  );
}
