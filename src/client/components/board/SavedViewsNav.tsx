import { Bookmark, TriangleAlert, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { NavLink } from "react-router";
import { useSavedViews } from "@/client/contexts/SavedViewsContext";
import { isIncomplete, savedViewHref } from "@/client/lib/savedViews";
import { cn, loadErrorMessage } from "@/client/lib/utils";

// The reader's saved views under the project tree. Nothing to show is nothing rendered: a view is
// made from a project's filters ("Save as view"), and an empty heading would only point at a
// feature from the wrong place. A FAILED load is not nothing, though: `SavedViewsProvider` fetches
// only on mount, with no retry on focus or task invalidation, so a load that fails here otherwise
// leaves every existing view unreachable from the sidebar (indistinguishable from having none)
// until a full page reload, even once connectivity returns (round 10 review).
export function SavedViewsNav({
  collapsed,
  onNavigate,
}: {
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const { data, error, reload } = useSavedViews();
  if (collapsed) return null;
  if (error) {
    return (
      <div className="flex flex-col items-start gap-1 px-2 pt-1 pb-2">
        <p className="px-2.5 text-xs text-text-muted" role="alert">
          {loadErrorMessage(
            t,
            error.status,
            t("views.nav.loadError", "Could not load your views."),
          )}
        </p>
        <button
          type="button"
          onClick={() => reload()}
          className="rounded-md px-2.5 py-1 text-xs text-accent transition-colors hover:bg-bg-tertiary"
        >
          {t("common.retry", "Retry")}
        </button>
      </div>
    );
  }
  if (!data || data.length === 0) return null;
  return (
    <nav aria-label={t("views.nav.title", "Views")} className="px-2 pt-1 pb-2">
      <h2 className="mb-1 truncate px-2.5 text-xs font-medium text-text-muted">
        {t("views.nav.title", "Views")}
      </h2>
      <ul className="flex flex-col gap-0.5">
        {data.map((view) => (
          <li key={view.id}>
            <NavLink
              to={savedViewHref(view)}
              onClick={onNavigate}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-3 rounded-md px-4 py-1.5 text-sm transition-colors hover:bg-bg-tertiary",
                  {
                    "bg-bg-hover text-text-primary": isActive,
                    "text-text-muted hover:text-text-primary": !isActive,
                  },
                )
              }
            >
              <Bookmark aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{view.name}</span>
              {isIncomplete(view) && (
                <TriangleAlert
                  role="img"
                  aria-label={t("views.incomplete.badge", "Incomplete")}
                  className="h-3.5 w-3.5 shrink-0 text-warning"
                />
              )}
              {view.shared && (
                <Users
                  role="img"
                  aria-label={t("views.shared", "Shared")}
                  className="h-3 w-3 shrink-0 text-text-muted"
                />
              )}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
