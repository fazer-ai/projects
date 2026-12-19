import { Hourglass, UserCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { ToolbarSearch } from "@/client/components/board/ToolbarSearch";
import {
  type ScopeTab,
  ScopeTabs,
} from "@/client/components/myTasks/ScopeSwitch";
import { PageContainer } from "@/client/components/PageContainer";
import { ReviewQueue } from "@/client/components/reviews/ReviewQueue";
import { useViewCounts } from "@/client/contexts/TasksLiveContext";
import { useDocumentTitle } from "@/client/hooks/useDocumentTitle";
import { REVIEWS_PATHS, type ReviewSide } from "@/client/lib/reviews";
import { FILTER_TEXT_MAX_LENGTH } from "@/shared/filter-dsl";

const SEARCH_DELAY_MS = 250;

// The Reviews page (fazer-ai/projects#259): the two lists of review requests, each a page of its
// own behind a tab. "Waiting on me" is what the sidebar counts and what Today lists as "Waiting on
// my review"; "Waiting on others" is Today's collapsed "Waiting". They are the same lists, read
// and drawn by the same `ReviewQueue`, here with the page to themselves.
// NOTE: what its toolbar has, decided (docs/reviews.md): the two tabs and the search (`?q=`,
// narrowed by the API, kept across the tabs). No layout, grouping or sort: a request is listed
// oldest first, which is the order to answer them in. No "show completed" or "only mine": a
// request is on an open task, and whose it is is the tab.
export function ReviewsPage({ side }: { side: ReviewSide }) {
  const { t } = useTranslation();
  const counts = useViewCounts();
  const title = t("review.page.title", "Reviews");
  // NOTE: the page's number is the sidebar's, what waits on me, on either tab and under any search.
  useDocumentTitle(counts ? `${title} (${counts.awaitingReview})` : title);
  const [params, setParams] = useSearchParams();
  const text = (params.get("q") ?? "").trim().slice(0, FILTER_TEXT_MAX_LENGTH);
  // NOTE: what is typed reaches the address, and so the list, a moment after the last key, as on a
  // board; the address changing by itself (a link, Back) reaches the field at once.
  const [draft, setDraft] = useState(text);
  useEffect(() => setDraft(text), [text]);
  useEffect(() => {
    const next = draft.trim();
    if (next === text) return;
    const timer = setTimeout(() => {
      setParams(
        (current) => {
          const updated = new URLSearchParams(current);
          if (next === "") updated.delete("q");
          else updated.set("q", next);
          return updated;
        },
        { replace: true },
      );
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, text, setParams]);
  // NOTE: a tab's number is its whole list's (`GET /views/counts`), so it is shown only while
  // nothing narrows the list under it: with a search the one number on the page is the list's own
  // (fazer-ai/projects#252).
  // NOTE: the sidebar's Reviews mark for the reviews waiting on the reader, an hourglass for theirs
  // waiting on others.
  const tabs: ScopeTab[] = [
    {
      key: "me",
      to: REVIEWS_PATHS.me,
      icon: UserCheck,
      short: t("review.page.me", "Waiting on me"),
      full: t("review.page.me", "Waiting on me"),
      count: text === "" ? counts?.awaitingReview : undefined,
    },
    {
      key: "others",
      to: REVIEWS_PATHS.others,
      icon: Hourglass,
      short: t("review.page.others", "Waiting on others"),
      full: t("review.page.others", "Waiting on others"),
      count: text === "" ? counts?.waitingOnOthers : undefined,
    },
  ];
  return (
    <PageContainer size="wide" className="flex flex-col gap-3">
      <header className="flex min-w-0 items-baseline gap-2">
        <h1 className="shrink-0 text-lg font-semibold text-text-primary">
          {title}
        </h1>
      </header>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ScopeTabs tabs={tabs} current={side} />
        <ToolbarSearch value={draft} onChange={setDraft} />
      </div>
      <ReviewQueue side={side} text={text} page />
    </PageContainer>
  );
}
