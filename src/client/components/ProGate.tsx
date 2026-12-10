import { ExternalLink, Sparkles } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { buttonClasses } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import { PRO_INFO_URL } from "@/shared/edition";

// NOTE: docs/editions.md, section 6. A feature only the Pro edition has. Gating a new one is a member
// here and its title and body below, under `upgrade.<feature>`, in both catalogs.
export type ProFeature =
  | "guest"
  | "domainJoin"
  | "auditExport"
  | "projectRoles";

// NOTE: what the Free shows where a Pro feature would be: the feature's name, one sentence on what it
// does, and the shared call to action. Every edition carries the component, and only the Free draws
// it, always inside a `@free-only` block beside the real screen in a `@full-only` one (section 6), so
// the strip leaves the gate in the Free and the screen in the Pro. It decides nothing about access.
export function ProGate({ feature }: { feature: ProFeature }) {
  const { t } = useTranslation();
  const titleId = useId();
  const copy: Record<ProFeature, { title: string; body: string }> = {
    guest: {
      title: t("upgrade.guest.title", "Read-only guests"),
      body: t(
        "upgrade.guest.body",
        "Invite people who can see the work without changing it. Available in the Pro edition.",
      ),
    },
    domainJoin: {
      title: t("upgrade.domainJoin.title", "Automatic entry by e-mail domain"),
      body: t(
        "upgrade.domainJoin.body",
        "People with an address from your domain join the organization on their own when they sign up. Available in the Pro edition.",
      ),
    },
    auditExport: {
      title: t("upgrade.auditExport.title", "Exportable audit log"),
      body: t(
        "upgrade.auditExport.body",
        "Export who did what and when, for a review or an audit. Available in the Pro edition.",
      ),
    },
    projectRoles: {
      title: t("upgrade.projectRoles.title", "Per-project roles"),
      body: t(
        "upgrade.projectRoles.body",
        "Give each person a role in each project. Available in the Pro edition.",
      ),
    },
  };
  const { title, body } = copy[feature];

  return (
    <Card aria-labelledby={titleId} role="region" className="flex gap-3">
      <Sparkles
        className="mt-0.5 h-4 w-4 shrink-0 text-accent"
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-col gap-2">
        <h3 id={titleId} className="text-sm font-medium text-text-primary">
          {title}
        </h3>
        <p className="text-sm text-text-secondary">{body}</p>
        <a
          href={PRO_INFO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className={buttonClasses("secondary", "sm")}
        >
          {t("upgrade.cta", "See the Pro edition")}
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      </div>
    </Card>
  );
}
