import { HardDrive, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useSessionOrganization } from "@/client/contexts/AuthContext";
import {
  dismissStorageNotice,
  storageDismissedAt,
  storageLevelOf,
  useOrganizationStorage,
  useOrganizationStorageRefresh,
} from "@/client/lib/organizationStorage";
import { TRASH_PATH } from "@/client/pages/TrashPage";
import { formatDecimalBytes } from "@/shared/bytes";
import { STORAGE_CRITICAL_PERCENT } from "@/shared/storage-thresholds";

// NOTE: fazer-ai/projects#843 (docs/attachments.md, "The notice before it is full"). From 95% of the
// organization's storage, its owners and admins see the use on every page, with the ways to free
// room. Dismissed, it stays away until the storage is full, or falls under 95% and climbs again.
export function StorageBanner() {
  const { t, i18n } = useTranslation();
  useOrganizationStorageRefresh();
  const storage = useOrganizationStorage();
  const slug = useSessionOrganization()?.slug ?? null;
  const level = storage ? storageLevelOf(storage) : null;
  // NOTE: only for the render after a click; what counts is what the browser kept.
  const [, setDismissals] = useState(0);

  useEffect(() => {
    if (slug && level !== null && level < STORAGE_CRITICAL_PERCENT)
      dismissStorageNotice(slug, level);
  }, [slug, level]);

  if (!slug || !storage || storage.allowedBytes === null || level === null)
    return null;
  if (level < STORAGE_CRITICAL_PERCENT || storageDismissedAt(slug) >= level)
    return null;

  const usage = {
    used: formatDecimalBytes(storage.usedBytes, i18n.language),
    allowed: formatDecimalBytes(storage.allowedBytes, i18n.language),
  };
  const link = "font-medium text-accent hover:underline";
  return (
    <section
      aria-label={t("storageNotice.label", "Organization storage")}
      className="flex items-start gap-2 border-b border-border bg-warning-soft px-4 py-1.5 text-xs text-text-primary md:px-6"
    >
      {/* NOTE: a box one line of text tall, so the icon stays on the first line when the text wraps
          (fazer-ai/projects#1417). */}
      <span className="flex h-lh shrink-0 items-center text-warning">
        <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 wrap-anywhere">
        {level >= 100
          ? t(
              "storageNotice.full",
              "The organization's storage is full: {{used}} of {{allowed}} in use. New attachments are refused until there is room. Nothing is deleted.",
              usage,
            )
          : t(
              "storageNotice.almostFull",
              "The organization's storage is almost full: {{used}} of {{allowed}} in use. At 100%, new attachments are refused. Nothing is deleted.",
              usage,
            )}{" "}
        <span className="inline-flex flex-wrap gap-x-3">
          <Link to="/settings/usage" className={link}>
            {t("storageNotice.seeUsage", "See the usage")}
          </Link>
          <Link to={TRASH_PATH} className={link}>
            {t("storageNotice.openTrash", "Open the trash")}
          </Link>
        </span>
      </span>
      <button
        type="button"
        onClick={() => {
          dismissStorageNotice(slug, level);
          setDismissals((n) => n + 1);
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded text-text-muted hover:text-text-primary"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
        {t("storageNotice.dismiss", "Dismiss")}
      </button>
    </section>
  );
}
