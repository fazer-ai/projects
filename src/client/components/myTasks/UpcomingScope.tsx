import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { ScopeSwitch } from "@/client/components/myTasks/ScopeSwitch";
import { useMe } from "@/client/contexts/MeContext";
import { useDocumentTitle } from "@/client/hooks/useDocumentTitle";
import { useSearchedViewCount } from "@/client/hooks/useSearchedViewCount";
import {
  keepScopeGroup,
  myTaskFields,
  searchUpcomingTasks,
  UPCOMING_BOARD_DEFAULTS,
  UPCOMING_GROUP_BYS,
} from "@/client/lib/myTasks";
import { parseBoardQuery } from "@/client/lib/taskBoard";
import { upcomingFilter } from "@/shared/view-filters";

const UPCOMING_BASE = upcomingFilter();

// The Next 7 days scope of My tasks: the same board as All, over `GET /views/mine/upcoming`. It
// opens with one group per local day in my timezone, as the API groups them, every day on screen
// with its ghost row (a task created there is due that day).
export function UpcomingScope() {
  const { t } = useTranslation();
  const meId = useMe().me?.user.id;
  const [params] = useSearchParams();
  const { text } = parseBoardQuery(
    params,
    UPCOMING_BOARD_DEFAULTS,
    UPCOMING_GROUP_BYS,
  );
  // NOTE: narrowed by the board's search when there is one (fazer-ai/projects#255).
  const total = useSearchedViewCount("upcoming", text);
  const title = t("views.upcoming.title", "Next 7 days");
  useDocumentTitle(total === undefined ? title : `${title} (${total})`);
  return (
    <TaskBoard
      baseFilter={UPCOMING_BASE}
      defaults={UPCOMING_BOARD_DEFAULTS}
      load={searchUpcomingTasks}
      newTaskFields={(group) => myTaskFields(group, meId)}
      draftScope="mine:upcoming"
      keepGroup={keepScopeGroup}
      groupBys={UPCOMING_GROUP_BYS}
      personal
      showProject
      showReason
      emptyTitle={t("views.upcoming.empty", "A clear week ahead")}
      leading={<ScopeSwitch scope="upcoming" />}
    />
  );
}
