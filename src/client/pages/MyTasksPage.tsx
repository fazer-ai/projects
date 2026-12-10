import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { ScopeSwitch } from "@/client/components/myTasks/ScopeSwitch";
import { TodayScope } from "@/client/components/myTasks/TodayScope";
import { UpcomingScope } from "@/client/components/myTasks/UpcomingScope";
import { PageContainer } from "@/client/components/PageContainer";
import { MyReviewQueue } from "@/client/components/reviews/MyReviewQueue";
import { useMe } from "@/client/contexts/MeContext";
import { useDocumentTitle } from "@/client/hooks/useDocumentTitle";
import { useOfflineScreen } from "@/client/hooks/useOfflineScreen";
import { useSearchedViewCount } from "@/client/hooks/useSearchedViewCount";
import { useToday } from "@/client/hooks/useToday";
import {
  keepMyTasksGroup,
  MY_TASKS_BOARD_DEFAULTS,
  MY_TASKS_GROUP_BYS,
  MY_TASKS_SCOPE_BOARDS,
  type MyTasksScope,
  myTaskFields,
  searchMineTasks,
} from "@/client/lib/myTasks";
import { fillsPage, parseBoardQuery } from "@/client/lib/taskBoard";
import { longDate } from "@/client/lib/taskDates";
import { cn } from "@/client/lib/utils";
import type { FilterNode } from "@/shared/filter-dsl";
import { activeProjectFilter, mineFilter } from "@/shared/view-filters";

// NOTE: "open" comes from the board's own default (`show: "open"`), so what "Save as view" stores
// is open, mine and outside archived projects (fazer-ai/projects#225), the same filter
// `GET /views/mine` reads.
const MINE_BASE: FilterNode = { and: [mineFilter(), activeProjectFilter()] };

function AllScope() {
  const { t } = useTranslation();
  const meId = useMe().me?.user.id;
  const [params] = useSearchParams();
  const { text, layout } = parseBoardQuery(
    params,
    MY_TASKS_BOARD_DEFAULTS,
    MY_TASKS_GROUP_BYS,
  );
  // NOTE: narrowed by the board's search when there is one (fazer-ai/projects#255).
  const total = useSearchedViewCount("mine", text);
  const title = t("myTasks.title", "My tasks");
  useDocumentTitle(total === undefined ? title : `${title} (${total})`);
  return (
    <TaskBoard
      baseFilter={MINE_BASE}
      defaults={MY_TASKS_BOARD_DEFAULTS}
      load={searchMineTasks}
      newTaskFields={(group) => myTaskFields(group, meId)}
      draftScope="mine"
      keepGroup={keepMyTasksGroup}
      groupBys={MY_TASKS_GROUP_BYS}
      personal
      showProject
      showReason
      leading={<ScopeSwitch scope="all" />}
      beforeGroups={<MyReviewQueue text={text} fills={fillsPage(layout)} />}
    />
  );
}

// NOTE: Today's date beside the title, its own component so the turn of the day re-renders it
// (`useToday`) along with the buckets under it.
function TodayDate() {
  const { i18n } = useTranslation();
  const today = useToday();
  return (
    <p className="min-w-0 truncate text-sm text-text-muted first-letter:uppercase">
      {longDate(today, i18n.language)}
    </p>
  );
}

// My tasks (fazer-ai/projects#84): every open task of mine on one page, in three scopes with their
// own URLs, each the same board: "All" over `GET /views/mine`, grouped by due date, Today over
// `GET /views/mine/today` in its three buckets, and Next 7 days over `GET /views/mine/upcoming` by
// day, each unless the Display says otherwise.
export function MyTasksPage({ scope }: { scope: MyTasksScope }) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const board = MY_TASKS_SCOPE_BOARDS[scope];
  const { layout } = parseBoardQuery(params, board.defaults, board.groupBys);
  const kanban = fillsPage(layout);
  // NOTE: every scope (All, Today, Next 7 days), in list layout (the verifier and Codex r58 on #437).
  useOfflineScreen(layout === "list");

  return (
    <PageContainer
      size={kanban ? "full" : "wide"}
      className={cn("flex flex-col gap-3", { "h-full min-h-0": kanban })}
    >
      <header className="flex min-w-0 items-baseline gap-2">
        <h1 className="shrink-0 text-lg font-semibold text-text-primary">
          {t("myTasks.title", "My tasks")}
        </h1>
        {scope === "today" && <TodayDate />}
      </header>
      {scope === "all" && <AllScope />}
      {scope === "today" && <TodayScope />}
      {scope === "upcoming" && <UpcomingScope />}
    </PageContainer>
  );
}
