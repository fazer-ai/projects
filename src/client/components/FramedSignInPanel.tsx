import { useTranslation } from "react-i18next";
import { Button } from "./Button";

// NOTE: inside a frame Google's widget cannot be trusted to hand the credential back (it depends on
// the page around the frame), so the sign-in screens offer a new tab instead and follow the session
// once it exists (`useFramedSignIn`, docs in docs/csp.md). Shared by login and signup
// (fazer-ai/projects#632, Codex r2 on #642).
export function FramedSignInPanel({
  waiting,
  onOpen,
}: {
  waiting: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-3 text-center">
      <Button
        type="button"
        variant="secondary"
        className="w-full"
        onClick={onOpen}
      >
        {t("auth.framedSignIn", "Sign in to projects")}
      </Button>
      <p role="status" className="text-sm text-text-secondary">
        {waiting
          ? t(
              "auth.framedSignInWaiting",
              "Sign in on the tab that opened, then come back: this panel follows on its own.",
            )
          : t("auth.framedSignInHint", "Sign-in opens in a new tab.")}
      </p>
    </div>
  );
}
