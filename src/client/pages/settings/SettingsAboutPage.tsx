import { ExternalLink } from "lucide-react";
import { useTranslation } from "react-i18next";
import { LegalLinks } from "@/client/components/LegalLinks";
import { useAuth } from "@/client/contexts/AuthContext";
import { DOCS_ORIGIN, DOCS_PATHS, docsUrl } from "@/client/lib/docs";
import { APP_NAME, APP_VERSION } from "@/client/lib/env";
import { EDITION } from "@/shared/edition";
import { AboutCreditSection } from "./AboutCreditSection";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: no Links section, like the sidebar footer since #236: the template's list
// pointed at the repository and the stack credits, which the team has no use for.
export function SettingsAboutPage() {
  const { t, i18n } = useTranslation();
  const { legal } = useAuth();
  const dev = t("settings.aboutDevBuild", "dev");
  // NOTE: one entry per edition, so a derived tree names its own and its license (docs/editions.md).
  const editionInfo = {
    saas: {
      name: t("settings.aboutEditionSaas", "Cloud"),
      license: t("settings.aboutLicenseSaas", "Proprietary"),
    },
    pro: {
      name: t("settings.aboutEditionPro", "Pro"),
      license: t("settings.aboutLicensePro", "EULA of the Pro edition"),
    },
    free: {
      name: t("settings.aboutEditionFree", "Free"),
      license: t("settings.aboutLicenseFree", "Apache License 2.0"),
    },
  }[EDITION];

  return (
    <>
      <SettingsSection
        title={t("settings.about", "About")}
        description={t("settings.aboutHint", "Details about this build.")}
      >
        <SettingsRow label={t("settings.aboutName", "Name")}>
          <span className="font-mono text-sm text-text-secondary">
            {APP_NAME || dev}
          </span>
        </SettingsRow>
        <SettingsRow label={t("settings.aboutVersion", "Version")}>
          <span className="font-mono text-sm text-text-secondary">
            {APP_VERSION || dev}
          </span>
        </SettingsRow>
        <SettingsRow label={t("settings.aboutEdition", "Edition")}>
          <span className="text-sm text-text-secondary">
            {editionInfo.name}
          </span>
        </SettingsRow>
        <SettingsRow label={t("settings.aboutLicense", "License")}>
          <span className="text-sm text-text-secondary">
            {editionInfo.license}
          </span>
        </SettingsRow>
        {/* NOTE: fazer-ai/docs#49. The documentation lives on docs.fazer.ai, in the interface's
            language; About and not the sidebar, which stays for what is used every day. */}
        <SettingsRow label={t("settings.aboutDocs", "Documentation")}>
          <a
            href={docsUrl(DOCS_PATHS.projects, i18n.language)}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-sm text-text-secondary hover:underline"
          >
            {new URL(DOCS_ORIGIN).host}
            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </SettingsRow>
        {/* NOTE: fazer-ai/projects#861. Only when TERMS_URL or PRIVACY_URL is set. */}
        {(legal?.termsUrl || legal?.privacyUrl) && (
          <SettingsRow label={t("settings.aboutLegal", "Terms and privacy")}>
            <LegalLinks legal={legal} className="text-sm" />
          </SettingsRow>
        )}
      </SettingsSection>
      <AboutCreditSection />
    </>
  );
}
