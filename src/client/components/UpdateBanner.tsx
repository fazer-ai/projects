import { CircleArrowUp, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "@/client/contexts/AuthContext";
import {
  dismissedUpdateVersion,
  dismissUpdateVersion,
  useUpdateStatus,
} from "@/client/lib/updateStatus";
import { isSafeHttpUrl } from "@/client/lib/utils";

// NOTE: tells the instance's operator (`users.role = ADMIN`; an organization's owner or admin is not
// one, docs/organizations.md) that a newer version of the server is out, with a
// link to its release. Not the "reload the page" notice of the service worker: this one asks for a
// server update. Dismissed, it stays away until the source announces a newer version.
export function UpdateBanner() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const update = useUpdateStatus(user?.role === "ADMIN");
  const [dismissed, setDismissed] = useState(dismissedUpdateVersion);

  if (!update?.latestVersion || dismissed === update.latestVersion) return null;
  const latest = update.latestVersion;
  const releaseUrl = isSafeHttpUrl(update.releaseUrl)
    ? update.releaseUrl
    : null;

  return (
    <section
      aria-label={t("updates.bannerLabel", "Server update")}
      className="flex items-start gap-2 border-b border-border bg-info-soft px-4 py-1.5 text-xs text-text-primary md:px-6"
    >
      {/* NOTE: a box one line of text tall, so the icon stays on the first line when the text wraps
          (fazer-ai/projects#1417). */}
      <span className="flex h-lh shrink-0 items-center text-info">
        <CircleArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 wrap-anywhere">
        {t(
          "updates.banner",
          "Version {{latest}} of the server is available. This instance runs {{current}}.",
          { latest: `v${latest}`, current: `v${update.currentVersion}` },
        )}
        {releaseUrl && (
          <>
            {" "}
            <a
              href={releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-accent hover:underline"
            >
              {t("updates.seeRelease", "See what's new")}
            </a>
          </>
        )}
      </span>
      <button
        type="button"
        onClick={() => {
          dismissUpdateVersion(latest);
          setDismissed(latest);
        }}
        className="inline-flex shrink-0 items-center gap-1 rounded text-text-muted hover:text-text-primary"
      >
        <X className="h-3.5 w-3.5" aria-hidden="true" />
        {t("updates.dismiss", "Dismiss")}
      </button>
    </section>
  );
}
