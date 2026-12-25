import { BookmarkX, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link, useParams, useSearchParams } from "react-router";
import {
  Badge,
  Card,
  DataBoundary,
  EmptyState,
  PageContainer,
  Skeleton,
} from "@/client/components";
import { IncompleteView } from "@/client/components/board/IncompleteView";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { useSavedViews } from "@/client/contexts/SavedViewsContext";
import { findSavedView, isIncomplete } from "@/client/lib/savedViews";
import {
  BOARD_GROUP_BYS,
  type BoardDefaults,
  fillsPage,
  type GroupBy,
  parseBoardQuery,
  savedLayout,
  sortOfSpec,
  splitSavedFilter,
  subprojectRootOf,
} from "@/client/lib/taskBoard";
import { cn } from "@/client/lib/utils";
import type { FilterNode, SortSpec } from "@/shared/filter-dsl";

// A saved view at `/views/:slug`: the project page's list and board over the view's own filter,
// opening in the layout, grouping and sort it was saved with (the URL still overrides them, the way
// it does on a project). The quick filters open pressed exactly as they were when the view was
// saved (`splitSavedFilter`), since "Save as view" bakes them into the stored filter itself.
export function SavedViewPage() {
  const { t } = useTranslation();
  const { slug = "" } = useParams();
  const [searchParams] = useSearchParams();
  const views = useSavedViews();
  const view = views.data
    ? findSavedView(views.data, slug, searchParams.get("id"))
    : undefined;

  if (views.data && !view) {
    return (
      <PageContainer>
        <Card className="p-0">
          <EmptyState
            icon={BookmarkX}
            title={t("views.page.notFound", "View not found")}
            description={t(
              "views.page.notFoundDescription",
              "It does not exist, was deleted, or belongs to someone else.",
            )}
            action={
              <Link
                to="/"
                className="rounded-lg border border-border bg-bg-tertiary px-4 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-bg-secondary"
              >
                {t("projects.page.goHome", "Go to the home page")}
              </Link>
            }
          />
        </Card>
      </PageContainer>
    );
  }

  const incomplete = !!view && isIncomplete(view);
  const savedSort = (view?.sort ?? null) as SortSpec[] | null;
  const split = splitSavedFilter((view?.filter as FilterNode) ?? null);
  const saved = sortOfSpec(savedSort);
  const defaults: BoardDefaults = {
    layout: savedLayout(view?.layout),
    show: split.show,
    mine: split.mine,
    sort: saved.sort,
    dir: saved.dir,
    group: (view?.groupBy ?? null) as GroupBy | null,
  };
  // NOTE: a view saved from a project's board with its subprojects in keeps them in its filter, and
  // with them the grouping by subproject (fazer-ai/projects#1236).
  const subprojectRoot = subprojectRootOf(split.base);
  const { layout } = parseBoardQuery(
    searchParams,
    defaults,
    subprojectRoot === null
      ? BOARD_GROUP_BYS
      : [...BOARD_GROUP_BYS, "subproject"],
  );

  return (
    <PageContainer
      size={fillsPage(layout) ? "full" : "wide"}
      className={cn("flex flex-col gap-3", {
        "h-full min-h-0": fillsPage(layout),
      })}
    >
      <DataBoundary
        loading={views.loading && !views.data}
        error={!!views.error && !views.data}
        errorStatus={views.error?.status ?? null}
        errorLabel={t("views.page.loadError", "Could not load the view.")}
        onRetry={() => void views.reload()}
        loadingLabel={t("views.page.loading", "Loading the view…")}
        skeleton={
          <div className="flex flex-col gap-3">
            <Skeleton className="h-7 w-64" />
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-48 w-full" />
          </div>
        }
      >
        {view && (
          <>
            <header className="flex min-w-0 items-center gap-2">
              <h1 className="min-w-0 truncate text-lg font-semibold text-text-primary">
                {view.name}
              </h1>
              {view.shared && (
                <Badge className="inline-flex shrink-0 items-center gap-1">
                  <Users aria-hidden="true" className="h-3 w-3" />
                  {t("views.shared", "Shared")}
                </Badge>
              )}
              {incomplete && (
                <Badge variant="warning" className="shrink-0">
                  {t("views.incomplete.badge", "Incomplete")}
                </Badge>
              )}
            </header>
            {incomplete ? (
              <IncompleteView key={view.id} view={view} />
            ) : (
              <TaskBoard
                key={view.id}
                baseFilter={split.base}
                defaults={defaults}
                viewSort={defaults.sort === "manual" ? savedSort : null}
                showProject
                tabTitle={view.name}
                subprojects={
                  subprojectRoot === null
                    ? undefined
                    : { rootId: subprojectRoot, switchable: false }
                }
              />
            )}
          </>
        )}
      </DataBoundary>
    </PageContainer>
  );
}
