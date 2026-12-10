import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { LegalLinks as LegalLinksConfig } from "@/client/contexts/AuthContext";
import { cn } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#861. The terms of use and the privacy policy (`TERMS_URL`, `PRIVACY_URL`,
// carried by `/auth/me`). A link that is not set is not drawn, and with neither set nothing is, so a
// self-hosted install that never set them sees no change. Both open in a new tab: the person is in
// the middle of signing up or in.

const LINK_CLASS =
  "text-text-secondary underline underline-offset-2 hover:text-text-primary";

function ExternalLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={LINK_CLASS}
    >
      {children}
    </a>
  );
}

// NOTE: the sentence carries its links as `<terms>…</terms>` and `<privacy>…</privacy>`, so each
// language words the whole sentence and the link text itself. The text between the markers is drawn
// as text, never as markup.
const MARKER = /<(terms|privacy)>(.*?)<\/\1>/g;

function withLinks(
  sentence: string,
  links: Record<"terms" | "privacy", string | null>,
) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of sentence.matchAll(MARKER)) {
    const [whole, name, text] = match;
    const index = match.index ?? 0;
    if (index > last) parts.push(sentence.slice(last, index));
    const href = links[name as "terms" | "privacy"];
    parts.push(
      href ? (
        <ExternalLink key={`${name}-${index}`} href={href}>
          {text}
        </ExternalLink>
      ) : (
        text
      ),
    );
    last = index + whole.length;
  }
  if (last < sentence.length) parts.push(sentence.slice(last));
  return parts;
}

// NOTE: the line under the button that creates an account (sign-up by Google or password, and the
// first administrator's on /setup): agreeing by going on, no checkbox.
export function SignupConsent({
  legal,
  className,
}: {
  legal: LegalLinksConfig | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  const terms = legal?.termsUrl ?? null;
  const privacy = legal?.privacyUrl ?? null;
  if (!terms && !privacy) return null;
  const sentence =
    terms && privacy
      ? t(
          "auth.legal.consentBoth",
          "By creating an account, you agree to the <terms>Terms of Use</terms> and the <privacy>Privacy Policy</privacy>.",
        )
      : terms
        ? t(
            "auth.legal.consentTerms",
            "By creating an account, you agree to the <terms>Terms of Use</terms>.",
          )
        : t(
            "auth.legal.consentPrivacy",
            "By creating an account, you agree to the <privacy>Privacy Policy</privacy>.",
          );
  return (
    <p className={cn("text-center text-xs text-text-muted", className)}>
      {withLinks(sentence, { terms, privacy })}
    </p>
  );
}

// NOTE: the two links side by side, for the login screen's footer and Settings → About.
export function LegalLinks({
  legal,
  className,
}: {
  legal: LegalLinksConfig | undefined;
  className?: string;
}) {
  const { t } = useTranslation();
  const terms = legal?.termsUrl ?? null;
  const privacy = legal?.privacyUrl ?? null;
  if (!terms && !privacy) return null;
  return (
    <span
      className={cn(
        "inline-flex flex-wrap items-center gap-x-3 gap-y-1",
        className,
      )}
    >
      {terms && (
        <ExternalLink href={terms}>
          {t("auth.legal.terms", "Terms of Use")}
        </ExternalLink>
      )}
      {privacy && (
        <ExternalLink href={privacy}>
          {t("auth.legal.privacy", "Privacy Policy")}
        </ExternalLink>
      )}
    </span>
  );
}
