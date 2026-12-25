import { TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { api } from "@/client/lib/api";
import { formatDate } from "@/client/lib/utils";

type BannerState = Extract<
  NonNullable<
    Awaited<ReturnType<typeof api.api.v1.organization.deletion.get>>["data"]
  >,
  { deletion: unknown }
>;

// NOTE: fired by the settings section after it schedules or cancels, so the banner follows at once.
export const ORGANIZATION_DELETION_CHANGED = "organization-deletion-changed";

export function announceOrganizationDeletionChanged(): void {
  window.dispatchEvent(new Event(ORGANIZATION_DELETION_CHANGED));
}

// NOTE: fazer-ai/projects#885 (docs/deletion.md). Every member of an organization whose deletion is
// scheduled sees the date on every page, with the way to the settings where an owner cancels it. Read
// on load, after this tab schedules or cancels, and whenever the tab comes back into view (another
// owner or the operator may have changed it meanwhile); a failed read keeps what was shown (the
// settings page shows the same state).
export function OrganizationDeletionBanner() {
  const { t, i18n } = useTranslation();
  const [shown, setShown] = useState<{
    deletion: NonNullable<BannerState["deletion"]>;
    canManage: boolean;
  } | null>(null);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data } = await api.api.v1.organization.deletion.get();
      if (requestId === requestIdRef.current && data && "deletion" in data)
        setShown(
          data.deletion
            ? { deletion: data.deletion, canManage: data.canManage }
            : null,
        );
    } catch {}
  }, []);

  useEffect(() => {
    void load();
    const reload = () => void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener(ORGANIZATION_DELETION_CHANGED, reload);
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      requestIdRef.current++;
      window.removeEventListener(ORGANIZATION_DELETION_CHANGED, reload);
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  if (!shown) return null;
  const { deletion } = shown;
  const date = formatDate(deletion.dueAt, i18n.language);
  // NOTE: who asked, as the settings view names them: the person while still a member, the support
  // team for an operator's request, or an owner who has since left.
  const text = deletion.requestedBy
    ? t(
        "organizations.deletion.bannerBy",
        "This organization will be deleted on {{date}}, with everything in it, at the request of {{name}}.",
        {
          date,
          name: deletion.requestedBy.name ?? `@${deletion.requestedBy.handle}`,
        },
      )
    : deletion.via === "operator"
      ? t(
          "organizations.deletion.bannerBySupport",
          "This organization will be deleted on {{date}}, with everything in it, scheduled by the support team at an owner's request.",
          { date },
        )
      : t(
          "organizations.deletion.bannerByFormer",
          "This organization will be deleted on {{date}}, with everything in it, at the request of an owner who has since left.",
          { date },
        );
  return (
    <section
      aria-label={t(
        "organizations.deletion.bannerLabel",
        "Organization deletion",
      )}
      className="flex items-start gap-2 border-b border-border bg-warning-soft px-4 py-1.5 text-xs text-text-primary md:px-6"
    >
      {/* NOTE: a box one line of text tall, so the icon stays on the first line when the text wraps
          (fazer-ai/projects#1417). */}
      <span className="flex h-lh shrink-0 items-center text-warning">
        <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1 wrap-anywhere">
        {text}
        {shown.canManage && (
          <>
            {" "}
            <Link
              to="/settings/organization"
              className="font-medium text-accent hover:underline"
            >
              {t("organizations.deletion.bannerLink", "See details")}
            </Link>
          </>
        )}
      </span>
    </section>
  );
}
