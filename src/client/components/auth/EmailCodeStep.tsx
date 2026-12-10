import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, CodeInput, type CodeInputHandle } from "@/client/components";
import { formatSeconds } from "@/client/hooks/useCountdown";

const CODE_LENGTH = 6;

// NOTE: fazer-ai/projects#1028, behind EMAIL_CODE_LOGIN_ENABLED since #1032. The step where a code mailed to the address is typed: the login screen's
// sign-in by code. The screen that owns it asks for the code (and
// counts down the resend) and spends it; this draws the boxes, the resend and the "change email".
// `onSubmit` answers the error to show under the boxes, or null when the code went through.
export function EmailCodeStep({
  email,
  title,
  submitLabel,
  submittingLabel,
  pending,
  resendRemaining,
  onSubmit,
  onResend,
  onChangeEmail,
}: {
  email: string;
  title: string;
  submitLabel: string;
  submittingLabel: string;
  pending: boolean;
  resendRemaining: number;
  onSubmit: (code: string) => Promise<string | null>;
  onResend: () => Promise<void>;
  onChangeEmail: () => void;
}) {
  const { t } = useTranslation();
  const codeInput = useRef<CodeInputHandle>(null);
  const labelId = useId();
  const messageId = useId();
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState("");
  const [resending, setResending] = useState(false);

  // NOTE: back to the first box after a wrong code, once the boxes are enabled again.
  useEffect(() => {
    if (codeError && !pending) codeInput.current?.focus();
  }, [codeError, pending]);

  const submit = async (candidate: string) => {
    if (pending || !/^\d{6}$/.test(candidate)) return;
    setCodeError("");
    const message = await onSubmit(candidate);
    if (message) {
      setCodeError(message);
      setCode("");
    }
  };

  const resend = async () => {
    if (resending || resendRemaining > 0) return;
    setResending(true);
    setCodeError("");
    try {
      await onResend();
    } finally {
      setResending(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void submit(code);
      }}
      className="space-y-4"
    >
      <h2
        id={labelId}
        className="text-center text-lg font-semibold text-text-primary"
      >
        {title}
      </h2>
      {/* NOTE: the server answers the same whether or not the address can sign in, and so does this. */}
      <p className="text-center text-sm text-text-secondary">
        {t(
          "auth.emailCode.description",
          "If {{email}} can sign in here, a 6-digit code is on its way. It expires in 15 minutes.",
          { email },
        )}{" "}
        {/* NOTE: Codex r1 on #1029. Off while a code is being checked: going back would not cancel the
        request, which could still sign in, or create, the address on screen a moment ago. */}
        <button
          type="button"
          className="font-medium text-accent hover:underline disabled:opacity-60"
          onClick={onChangeEmail}
          disabled={pending}
        >
          {t("auth.emailCode.changeEmail", "Change email")}
        </button>
      </p>
      <div>
        <CodeInput
          ref={codeInput}
          value={code}
          onChange={(next) => {
            setCode(next);
            if (codeError) setCodeError("");
          }}
          onComplete={(complete) => void submit(complete)}
          length={CODE_LENGTH}
          disabled={pending}
          error={!!codeError}
          autoFocus
          aria-labelledby={labelId}
          aria-describedby={codeError ? messageId : undefined}
        />
        {codeError && (
          <p
            id={messageId}
            role="alert"
            className="mt-2 text-center text-sm text-error"
          >
            {codeError}
          </p>
        )}
        <div className="mt-3 text-center text-sm">
          {resendRemaining > 0 ? (
            <span className="text-text-muted">
              {t("auth.emailCode.resendIn", "Send again in {{time}}", {
                time: formatSeconds(resendRemaining),
              })}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => void resend()}
              disabled={resending}
              className="font-medium text-accent hover:underline disabled:opacity-60"
            >
              {resending
                ? t("auth.emailCode.sending", "Sending...")
                : t("auth.emailCode.resend", "Send again")}
            </button>
          )}
        </div>
      </div>
      <Button
        type="submit"
        loading={pending}
        disabled={pending || !/^\d{6}$/.test(code)}
        className="w-full"
      >
        {pending ? submittingLabel : submitLabel}
      </Button>
    </form>
  );
}
