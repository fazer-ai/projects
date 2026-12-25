import { Building2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { Button } from "@/client/components/Button";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";

// NOTE: fazer-ai/projects#851 (docs/organizations.md, section 8.1). Right after a Cloud sign-up the
// organization is "My organization" at a friendly code (`lince-azul-42`); this card invites, once, to
// name it and leads to Settings → Organization, where the name, the address preview and the warning
// about the old address live. It has no field of its own. The server spends the offer when the card
// is asked for (`POST /organization/naming-offer`), so it never comes back, on this device or another,
// whatever the answer. Never a modal: it floats where the passkey offer does, and the page stays
// usable under it (#298's pattern).
export function NamingOffer() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { user, organization, organizationRole, organizationCreation } =
    useAuth();
  const [open, setOpen] = useState(false);
  const startedRef = useRef(false);
  const titleId = useId();

  const slug = organization?.slug ?? null;
  useEffect(() => {
    // NOTE: only on the Cloud, only for the owner, and once per mount: the server answers yes once.
    if (
      !user ||
      !slug ||
      !organizationCreation ||
      organizationRole !== "owner" ||
      startedRef.current
    )
      return;
    startedRef.current = true;
    void api.api.v1.organization["naming-offer"]
      .post()
      .then(({ data }) => {
        if (data && "offer" in data && data.offer) setOpen(true);
      })
      .catch(() => {});
  }, [user, slug, organizationCreation, organizationRole]);

  if (!open || !slug) return null;

  const close = () => setOpen(false);
  const goToSettings = () => {
    setOpen(false);
    navigate("/settings/organization");
  };

  // NOTE: in the stack of floating cards `Layout` draws, with the passkey offer: no timer, never
  // takes focus when it appears.
  return (
    <section
      aria-labelledby={titleId}
      data-floating-layer
      className="pointer-events-auto flex flex-col gap-3 rounded-lg border border-border-hover bg-bg-secondary p-3 shadow-lg"
    >
      <div className="flex items-start gap-2.5">
        <span className="flex h-lh shrink-0 items-center text-sm leading-snug text-accent">
          <Building2 className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2
            id={titleId}
            className="text-sm leading-snug font-medium text-text-primary"
          >
            {t("namingOffer.title", "Name your organization?")}
          </h2>
          <p className="mt-0.5 text-sm text-text-secondary">
            {t(
              "namingOffer.description",
              "Your organization has a temporary name and address. You can change them now or later in Settings → Organization.",
            )}
          </p>
        </div>
        <span className="flex h-lh shrink-0 items-center text-sm leading-snug">
          <button
            type="button"
            onClick={close}
            aria-label={t("namingOffer.close", "Close")}
            className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </span>
      </div>
      <div className="flex flex-wrap gap-2 pl-6.5">
        <Button variant="secondary" onClick={close}>
          {t("namingOffer.notNow", "Not now")}
        </Button>
        <Button variant="secondary" onClick={goToSettings}>
          {t("namingOffer.goToSettings", "Go to settings")}
        </Button>
      </div>
    </section>
  );
}
