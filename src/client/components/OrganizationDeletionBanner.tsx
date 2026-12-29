import { TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useMe } from "@/client/contexts/MeContext";
import { useOrganizationDeletion } from "@/client/contexts/OrganizationDeletionContext";
import { formatDate } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#885 (docs/deletion.md). Every member of an organization whose deletion is
// scheduled sees the date on every page, with the way to the settings where an owner cancels it. A
// failed read keeps what was shown (the settings page shows the same state), except after a change that
// landed: what is known is from before it, so nothing is said until a read works (fazer-ai/projects#1587).
export function OrganizationDeletionBanner() {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const { state, loadError } = useOrganizationDeletion();

  if (!state?.deletion || loadError?.outdated) return null;
  const { deletion } = state;
  const date = formatDate(deletion.dueAt, i18n.language, timezone);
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
        {state.canManage && (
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
