import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { ScopeSwitch } from "@/client/components/myTasks/ScopeSwitch";
import { MyReviewQueue } from "@/client/components/reviews/MyReviewQueue";
import { ReviewQueue } from "@/client/components/reviews/ReviewQueue";
import { useMe } from "@/client/contexts/MeContext";
import { useDocumentTitle } from "@/client/hooks/useDocumentTitle";
import { useSearchedViewCount } from "@/client/hooks/useSearchedViewCount";
import {
  inProgressStatusId,
  keepScopeGroup,
  myTaskFields,
  searchTodayTasks,
  TODAY_BOARD_DEFAULTS,
  TODAY_GROUP_BYS,
} from "@/client/lib/myTasks";
import { fillsPage, parseBoardQuery } from "@/client/lib/taskBoard";
import { cn } from "@/client/lib/utils";
import { todayFilter } from "@/shared/view-filters";

// NOTE: what "Save as view" stores from here is Today's own rule, the same filter the view reads.
const TODAY_BASE = todayFilter();

// The Today scope of My tasks: the same board as All (one toolbar, one Display, one ghost row
// behavior), over `GET /views/mine/today`. It opens in the buckets the API computes (and counts) in
// my timezone, with the reason on each row, which is exactly what the Today view reads: Today (the
// overdue bucket first, then the today bucket) and In progress, by the status alone.
export function TodayScope() {
  const { t } = useTranslation();
  const meId = useMe().me?.user.id;
  const title = t("views.today.title", "Today");
  const [params] = useSearchParams();
  const query = parseBoardQuery(params, TODAY_BOARD_DEFAULTS, TODAY_GROUP_BYS);
  // NOTE: Today's number is `todayTotal`, overdue + today + what waits on my review, as the
  // sidebar's (fazer-ai/projects#220), narrowed by the board's search when there is one (#255);
  // In progress is its own section and is not in it.
  const total = useSearchedViewCount("todayTotal", query.text);
  useDocumentTitle(total === undefined ? title : `${title} (${total})`);
  const fills = fillsPage(query.layout);
  return (
    <>
      <TaskBoard
        baseFilter={TODAY_BASE}
        defaults={TODAY_BOARD_DEFAULTS}
        load={searchTodayTasks}
        newTaskFields={(group, statuses) =>
          myTaskFields(group, meId, inProgressStatusId(statuses))
        }
        draftScope="mine:today"
        keepGroup={keepScopeGroup}
        groupBys={TODAY_GROUP_BYS}
        flatSections="bucket"
        personal
        showProject
        showReason
        leading={<ScopeSwitch scope="today" />}
        beforeGroups={<MyReviewQueue text={query.text} fills={fills} />}
      />
      {/* NOTE: fazer-ai/projects#259: what waits on my review (part of Today's number) is the first
          section, above the board's groups (#397), and what of mine waits on someone else
          (collapsed, counted apart) is under the board. Under a layout that fills the page each
          takes a bounded strip of it and scrolls on its own. The toolbar's search narrows them
          with the board; nothing else of it reaches them (docs/reviews.md has the table). They
          are read from `GET /views/reviews` only: the two lists `GET /views/mine/today` also
          answers are for a caller that reads Today in one request, and the board's read of it is
          narrowed by the board's own filter. */}
      <div
        className={cn("flex shrink-0 flex-col empty:hidden", {
          "max-h-[40dvh] overflow-y-auto": fills,
        })}
      >
        <ReviewQueue side="others" text={query.text} />
      </div>
    </>
  );
}
