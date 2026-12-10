import { ChevronRight, Hourglass, UserCheck } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { RowsReadAt } from "@/client/lib/commentCounts";
import { fetchReviews, type ReviewSide } from "@/client/lib/reviews";
import { cn } from "@/client/lib/utils";

const countCls =
  "rounded-full bg-bg-hover px-1.5 text-text-secondary text-xs tabular-nums";

// One of Today's two review lists (fazer-ai/projects#259), over `GET /views/reviews`: what waits on
// my review, listed open and part of Today's number, and what of mine waits on someone else,
// collapsed and counted apart. Which tasks each holds, and how many, are the API's.
// NOTE: a side with nothing in it draws nothing, and so does one that could not be read: the lists
// are an addition to Today, and Today's own board is what reports a failure to load.
// NOTE: a recurring task the approver completes here rolls to its next date and leaves the list
// with the request, as a one-off task does; the toast says when it comes back
// (fazer-ai/projects#547).
// NOTE: `text` is the search of the page the list is on (Today's toolbar): the list and the number
// by its title are narrowed by it, by the API, and a change of it reads again. What else Today's
// toolbar holds and whether it reaches these lists is in docs/reviews.md.
// NOTE: `page` is the same list as the body of a page of its own (the Reviews page): no heading
// (the page's tab names it), never collapsed, and it answers for itself, which a section added to
// Today does not: a placeholder while it loads, the failure with a way to try again, and a line
// saying that nothing waits, or that nothing matches the search. Everything else is one code: the
// read and the rows.
export function ReviewQueue({
  side,
  text = "",
  page = false,
}: {
  side: ReviewSide;
  text?: string;
  page?: boolean;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const listId = useId();
  const reviews = useLiveResource(
    (signal) => fetchReviews(side, text, signal),
    [side, text],
  );
  // NOTE: both sections fold (fazer-ai/projects#397); what waits on me starts open, what I wait on
  // starts folded.
  const [open, setOpen] = useState(side === "me");
  const tasks = reviews.data?.data ?? [];
  const nothing = tasks.length === 0;
  if (nothing && !page) return null;

  const title =
    side === "me"
      ? t("review.queue.me", "Waiting on my review")
      : t("review.queue.others", "Waiting on others' review");
  // NOTE: the icon of "under review" everywhere (the sidebar's Reviews, the mark on a row) for what
  // waits on me, and one of its family for what waits on someone else (fazer-ai/projects#397).
  const TitleIcon = side === "me" ? UserCheck : Hourglass;
  const icon = (
    <TitleIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
  );
  const total = reviews.data?.total ?? 0;
  const count = (
    <>
      <span aria-hidden="true" className={countCls}>
        {total}
      </span>
      <span className="sr-only">
        {total === 0
          ? t("board.count.none", "no tasks")
          : t("board.count.tasks", "{{count}} tasks", { count: total })}
      </span>
    </>
  );

  // NOTE: the rows take a comment count read after the list's own read (fazer-ai/projects#313).
  const rows = (
    <TaskListProvider>
      <RowsReadAt value={reviews.readAt}>
        <ul
          id={listId}
          aria-labelledby={titleId}
          className="relative overflow-hidden rounded-xl border border-border bg-bg-secondary"
        >
          {tasks.map((task) => (
            <TaskRow key={task.id} task={task} showProject />
          ))}
        </ul>
      </RowsReadAt>
    </TaskListProvider>
  );

  if (page) {
    return (
      <section
        aria-labelledby={titleId}
        data-review-queue={side}
        className="flex flex-col gap-2"
      >
        <h2 id={titleId} className="sr-only">
          {title}
        </h2>
        <DataBoundary
          loading={reviews.loading}
          error={reviews.error !== null && reviews.data === undefined}
          errorStatus={reviews.error?.status}
          onRetry={() => void reviews.reload()}
          isEmpty={nothing}
          empty={
            <EmptyState
              icon={UserCheck}
              title={
                text !== ""
                  ? t("review.page.noMatch", "No request matches the search")
                  : side === "me"
                    ? t(
                        "review.page.emptyMe",
                        "Nothing is waiting on your review",
                      )
                    : t(
                        "review.page.emptyOthers",
                        "Nothing of yours is waiting on someone else",
                      )
              }
            />
          }
        >
          {/* NOTE: the number by the list is the list's, narrowed with it (fazer-ai/projects#252);
              the page's own number, in its title and the sidebar, is not. */}
          <p data-review-count className="px-1 text-xs text-text-muted">
            {total === 0
              ? t("board.count.none", "no tasks")
              : t("board.count.tasks", "{{count}} tasks", { count: total })}
          </p>
          {rows}
        </DataBoundary>
      </section>
    );
  }

  return (
    <section
      aria-labelledby={titleId}
      data-review-queue={side}
      className="flex flex-col"
    >
      <header className="flex h-8 items-center gap-2 px-1">
        <h3 className="min-w-0">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen((value) => !value)}
            className={cn(
              "flex min-w-0 items-center gap-2 rounded-md text-sm font-medium transition-colors hover:text-text-primary",
              {
                "text-text-primary": side === "me",
                "text-text-secondary": side !== "me",
              },
            )}
          >
            <ChevronRight
              aria-hidden="true"
              className={cn("h-3.5 w-3.5 shrink-0 transition-transform", {
                "rotate-90": open,
              })}
            />
            {icon}
            <span id={titleId} className="min-w-0 truncate">
              {title}
            </span>
            {count}
          </button>
        </h3>
      </header>
      {open && rows}
    </section>
  );
}
