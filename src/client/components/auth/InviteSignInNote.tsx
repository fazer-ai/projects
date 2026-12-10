import { Mail } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "@/client/lib/api";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). On the sign-in on its way back to
// an invite, the address the invite is for, masked as its page shows it. The field is left empty and
// Google gets no `login_hint`: the page knows the address masked only, and the full one, in the field
// or in the hint Google's URL carries, would be handed to whoever holds the link. Nothing for a token
// no open invite has.
export function InviteSignInNote({ token }: { token: string }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setEmail(null);
    api.api.auth
      .invites({ token })
      .get()
      .then(({ data }) => {
        if (cancelled || !data || !("state" in data)) return;
        if (data.state === "open") setEmail(data.email);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (!email) return null;
  return (
    <div
      role="status"
      className="flex items-center gap-3 rounded-lg border border-border bg-bg-primary px-3 py-2 text-sm text-text-primary"
    >
      <Mail
        className="size-4 shrink-0 text-text-secondary"
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">
        {t(
          "invites.signInNote",
          "This invite is for {{email}}. Sign in with that address.",
          { email },
        )}
      </span>
    </div>
  );
}
