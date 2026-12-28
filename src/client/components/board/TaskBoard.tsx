import { DndContext, DragOverlay } from "@dnd-kit/core";
import {
  CalendarCheck2,
  CalendarClock,
  CalendarDays,
  CalendarOff,
  CalendarRange,
  ChartGantt,
  Columns3,
  FilterX,
  Flag,
  Folder,
  List,
  ListChecks,
  SearchX,
  Timer,
  UserRound,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { PersonAvatar } from "@/client/components/Avatar";
import { Button } from "@/client/components/Button";
import {
  BoardGroupList,
  DragLockedContext,
} from "@/client/components/board/BoardGroupList";
import { DisplayPopover } from "@/client/components/board/DisplayPopover";
import { GanttView } from "@/client/components/board/GanttView";
import { InlineNewTask } from "@/client/components/board/InlineNewTask";
import {
  SaveViewModal,
  type SaveViewPayload,
} from "@/client/components/board/SaveViewModal";
import {
  stickyHeadingCls,
  stickySectionStackCls,
} from "@/client/components/board/stickyHeading";
import { ToolbarSearch } from "@/client/components/board/ToolbarSearch";
import {
  type BoardDrop,
  type DropOutcome,
  useBoardDrag,
} from "@/client/components/board/useBoardDrag";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import {
  useModalController,
  useUnsavedChanges,
} from "@/client/components/Modal";
import { SegmentedControl } from "@/client/components/SegmentedControl";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { Tooltip } from "@/client/components/Tooltip";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { usePriorityLabel } from "@/client/components/tasks/TaskRow";
import { useTaskActions } from "@/client/components/tasks/useTaskActions";
import { useMe } from "@/client/contexts/MeContext";
import { useOptionalProjectTree } from "@/client/contexts/ProjectTreeContext";
import { usePublishStatuses } from "@/client/contexts/StatusesContext";
import { useLiveHold, useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useDayHeading } from "@/client/hooks/useDayHeading";
import { useDocumentTitle } from "@/client/hooks/useDocumentTitle";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useShortcut } from "@/client/hooks/useShortcut";
import { useToday } from "@/client/hooks/useToday";
import { RowsReadAt } from "@/client/lib/commentCounts";
import { type GanttEdit, ganttChange, taskSpan } from "@/client/lib/gantt";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import {
  applyDropToTask,
  applyReorder,
  BOARD_GROUP_BYS,
  BOARD_LAYOUTS,
  type BoardDefaults,
  type BoardGroup,
  type BoardQuery,
  type BoardTasks,
  boardFilter,
  boardSort,
  createFields,
  displayDiffers,
  dropStatus,
  fixedGroupBy,
  type GroupBy,
  groupInWorkflow,
  groupTasks,
  overdueOf,
  parseBoardQuery,
  planDrop,
  readSubprojects,
  SAVED_GROUP_BYS,
  type SubprojectNode,
  searchBoardTasks,
  stoppedByUnsaved,
  subtreeFilter,
  type TodayBucket,
  taskInGroup,
  writeBoardQuery,
  writeSubprojects,
} from "@/client/lib/taskBoard";
import {
  AheadFailedError,
  isTaskBusy,
  moveTaskTo,
  patchFields,
  readAfterReorders,
  reorderInProject,
} from "@/client/lib/taskMutations";
import {
  ApiError,
  createTask,
  fetchStatuses,
  type Status,
  type Task,
  type TaskCreate,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";
import { defaultWorkflowOf, statusesOfWorkflow } from "@/client/lib/workflows";
import type { FilterNode, SortSpec } from "@/shared/filter-dsl";

const SEARCH_DEBOUNCE_MS = 300;
const SKELETON_KEYS = ["board-0", "board-1", "board-2", "board-3"];
// NOTE: `sending` is the id of the create this draft's text went out with, or null. The answer
// only touches the draft while it still carries that id, so a draft opened or typed while the create
// was on its way is never cleared by it. `scope` is the board it belongs to (a project's id, or the
// page's own key when tasks are created by `newTaskFields`).
interface BoardDraft {
  key: string;
  // NOTE: on a project's board, the project the slot it was typed in creates in (fazer-ai/projects#1236,
  // Codex r1 to r3): the draft only ever shows, or is carried by an opened ghost row, where a create
  // lands in that same project, since the audiences of a parent and its sub-projects can differ.
  projectId?: string | null;
  title: string;
  focused: boolean;
  scope: string;
  sending: number | null;
}

// NOTE: the flat list is one group of its own, never written anywhere.
const FLAT_KEY = "all";
// NOTE: fazer-ai/projects#263, the toast a board raises while its last read failed.
const STALE_TOAST = "board-stale";
// t('board.stale', 'This list may be out of date: the latest update could not be loaded.')
const STALE_MESSAGE = {
  key: "board.stale",
  defaultValue:
    "This list may be out of date: the latest update could not be loaded.",
};
// t('board.staleHeld', 'This list may be out of date. It will be read again as soon as the server allows.')
const STALE_HELD_MESSAGE = {
  key: "board.staleHeld",
  defaultValue:
    "This list may be out of date. It will be read again as soon as the server allows.",
};
// t('common.retry', 'Retry')
const RETRY_LABEL = { key: "common.retry", defaultValue: "Retry" };

// t('board.group.dueToday', 'Today')
// t('board.group.dueNext7', 'Next 7 days')
// t('board.group.dueLater', 'Later')
// t('board.group.dueNoDate', 'No due date')
const DUE_TITLE_KEYS = {
  today: "board.group.dueToday",
  next7: "board.group.dueNext7",
  later: "board.group.dueLater",
  noDate: "board.group.dueNoDate",
} as const;

// t('views.today.today', 'Today')
// t('views.today.inProgress', 'In progress')
const BUCKET_TITLE_KEYS: Record<TodayBucket, string> = {
  today: "views.today.today",
  inProgress: "views.today.inProgress",
};

export function useGroupTitle(): (group: BoardGroup) => string {
  const { t } = useTranslation();
  const priorityLabel = usePriorityLabel();
  const projectTitle = useProjectTitle();
  const dayHeading = useDayHeading();
  const today = useToday();
  return (group) => {
    switch (group.groupBy) {
      case "due":
        // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
        return t(DUE_TITLE_KEYS[group.value as keyof typeof DUE_TITLE_KEYS]);
      case "bucket":
        // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
        return t(BUCKET_TITLE_KEYS[group.value as TodayBucket]);
      case "day":
        return dayHeading(String(group.value), today);
      case "project":
      case "subproject":
        return group.project ? projectTitle(group.project) : "";
      case "status":
        return group.status?.name ?? "";
      case "priority":
        return group.value === 0
          ? t("board.group.noPriority", "No priority")
          : priorityLabel(Number(group.value));
      case "assignee":
        return group.person
          ? (group.person.name ?? `@${group.person.handle}`)
          : t("board.group.noAssignee", "No assignee");
      case "label":
        return group.label?.title ?? t("board.group.noLabel", "No label");
    }
  };
}

const DUE_ICONS = {
  today: CalendarCheck2,
  next7: CalendarRange,
  later: CalendarClock,
  noDate: CalendarOff,
} as const;

const BUCKET_ICONS = {
  today: CalendarCheck2,
  inProgress: Timer,
} as const;

function GroupMark({ group }: { group: BoardGroup }) {
  if (group.groupBy === "bucket") {
    const Icon = BUCKET_ICONS[group.value as TodayBucket];
    return (
      <Icon
        aria-hidden="true"
        className={cn("h-3.5 w-3.5", {
          "text-success": group.value === "today",
          "text-text-muted": group.value === "inProgress",
        })}
      />
    );
  }
  if (group.groupBy === "day") {
    return (
      <CalendarDays
        aria-hidden="true"
        className="h-3.5 w-3.5 text-text-muted"
      />
    );
  }
  if (group.groupBy === "due") {
    const Icon = DUE_ICONS[group.value as keyof typeof DUE_ICONS];
    return (
      <Icon
        aria-hidden="true"
        className={cn("h-3.5 w-3.5", {
          "text-success": group.value === "today",
          "text-text-muted": group.value !== "today",
        })}
      />
    );
  }
  if (group.groupBy === "project" || group.groupBy === "subproject") {
    return (
      <Folder aria-hidden="true" className="h-3.5 w-3.5 text-text-muted" />
    );
  }
  if (group.groupBy === "assignee" && group.person) {
    return (
      <PersonAvatar
        name={group.person.name}
        handle={group.person.handle}
        kind={group.person.kind}
        avatarUrl={group.person.avatarUrl}
        owner={group.person.owner}
        size="xs"
      />
    );
  }
  if (group.groupBy === "assignee") {
    return <UserRound aria-hidden="true" className="h-4 w-4 text-text-muted" />;
  }
  if (group.groupBy === "priority") {
    const priority = Number(group.value);
    return (
      <Flag
        aria-hidden="true"
        className={cn("h-3.5 w-3.5", {
          "text-text-muted": priority <= 1,
          "text-info": priority === 2,
          "text-warning": priority === 3,
          "text-error": priority >= 4,
        })}
      />
    );
  }
  const color =
    group.groupBy === "status" ? group.status?.color : group.label?.color;
  return (
    <span
      aria-hidden="true"
      className={cn("h-2.5 w-2.5 shrink-0 rounded-full", {
        "border border-text-muted": !color,
      })}
      style={color ? { backgroundColor: color } : undefined}
    />
  );
}

function CountBadge({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <>
      <span
        aria-hidden="true"
        className="rounded-full bg-bg-hover px-1.5 text-xs text-text-secondary tabular-nums"
      >
        {count}
      </span>
      <span className="sr-only">
        {count === 0
          ? t("board.count.none", "no tasks")
          : t("board.count.tasks", "{{count}} tasks", { count })}
      </span>
    </>
  );
}

// NOTE: the rest goes on the button, so a `<Tooltip>` around it (Radix Slot: its handlers and its
// ref, which React 19 hands a function component as a prop) and an `aria-describedby` reach it.
function ToggleChip({
  pressed,
  children,
  ...props
}: Omit<ComponentProps<"button">, "type"> & {
  pressed: boolean;
  children: ReactNode;
}) {
  return (
    <button
      {...props}
      type="button"
      aria-pressed={pressed}
      className={cn(
        // NOTE: it gives way last in the toolbar, its label truncating: the search and the count
        // carry a far larger shrink weight, so they are down to their own minimums first.
        "h-8 min-w-0 truncate rounded-full border px-3 text-sm whitespace-nowrap transition-colors",
        {
          "border-accent bg-accent-soft text-text-primary": pressed,
          "border-border text-text-secondary hover:bg-bg-tertiary hover:text-text-primary":
            !pressed,
        },
      )}
    >
      {children}
    </button>
  );
}

function BoardSkeleton({ layout }: { layout: BoardQuery["layout"] }) {
  if (layout === "gantt") {
    return (
      <div className="flex flex-col gap-1.5">
        {SKELETON_KEYS.map((key, index) => (
          <div key={key} className="flex h-8 items-center gap-3">
            <Skeleton className="h-4 w-32 shrink-0" />
            <div style={{ paddingLeft: `calc(var(--spacing) * ${index * 6})` }}>
              <Skeleton className="h-5 w-24" />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (layout === "kanban") {
    return (
      <div className="flex gap-3 overflow-hidden">
        {SKELETON_KEYS.map((key) => (
          <div key={key} className="flex w-72 shrink-0 flex-col gap-2">
            <Skeleton className="h-5 w-24" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      {SKELETON_KEYS.map((key) => (
        <Skeleton key={key} className="h-8 w-full" />
      ))}
    </div>
  );
}

export interface TaskBoardProps {
  // NOTE: what every task on this page matches (the project, or the saved view's filter); the quick
  // filters narrow it.
  baseFilter: FilterNode | null;
  defaults: BoardDefaults;
  // NOTE: a saved view's own sort when no preset matches it: "manual" then means that sort.
  viewSort?: SortSpec[] | null;
  // NOTE: where a task created here goes; without it (or `newTaskFields`) the page offers no inline
  // creation.
  projectId?: string | null;
  // NOTE: the project's workflow, whose statuses are the columns of the status grouping even with
  // nothing in them; without it, the default workflow's.
  workflowId?: string;
  // NOTE: for a board that is not one project's (My tasks): what a task created from each group
  // (null for the flat list) starts with, or null where that group offers no ghost row.
  // `statuses` is the board's own list of the default workflow's statuses (where a task without a
  // project lands), reread with every live update, so a field taken from it (Today's In progress
  // status) is never one an admin has since changed or removed.
  newTaskFields?: (
    group: BoardGroup | null,
    statuses: readonly Status[],
  ) => Omit<TaskCreate, "title"> | null;
  // NOTE: the key the one draft is kept under when there is no `projectId`.
  draftScope?: string;
  // NOTE: list groups shown even with no task in them, header and ghost row (My tasks' Today, Next
  // 7 days and No due date, so the first task of the day can be created from the list). Every other
  // empty group stays hidden, as since #81.
  keepGroup?: (group: BoardGroup) => boolean;
  showProject: boolean;
  // NOTE: where the tasks come from, for a page whose tasks are a view rather than a search (My
  // tasks reads `GET /views/mine`, which gives each task its due group). The filter and sort are the
  // board's own, as they would go to `POST /tasks/search`.
  load?: (
    filter: FilterNode | undefined,
    sort: SortSpec[] | undefined,
    signal?: AbortSignal,
  ) => Promise<BoardTasks>;
  // NOTE: the groupings the Display popover offers; one the page does not offer opens as default.
  groupBys?: readonly GroupBy[];
  // NOTE: a page whose tasks are all mine and open (My tasks) has no "Only mine" chip and no "Show
  // completed" switch.
  personal?: boolean;
  // NOTE: what the toolbar starts with (My tasks' scope switch), on the same line.
  leading?: ReactNode;
  // NOTE: drawn between the toolbar and the groups, the first section of the page (My tasks' list
  // of what waits on my review, fazer-ai/projects#397).
  beforeGroups?: ReactNode;
  // NOTE: rows say why a task is on the page (Today's and Next 7 days' `reason`), as the views do.
  showReason?: boolean;
  // NOTE: what the page says when nothing is open and nothing is searched for (Next 7 days' "A
  // clear week ahead"), in place of the board's own words.
  emptyTitle?: string;
  // NOTE: fazer-ai/projects#1343. The board of a project that never had a task: its empty state says
  // there is none yet and invites the first, where one with only closed tasks says none is open.
  neverHadTasks?: boolean;
  // NOTE: fazer-ai/projects#1057. A page whose tab the board titles (a project, a saved view): its
  // name and the board's total, "Lançamento (12)", as My tasks' tabs read. Left out where the page
  // titles its own tab from a counter (My tasks, Today, Next 7 days).
  tabTitle?: string;
  // NOTE: fazer-ai/projects#1057. The sections a list with no grouping still splits into, each under
  // its own header and count (Today's "Today" and "In progress", by `bucket`): Today's number is
  // Today's section alone (#220), so one "Tasks" header over both would not be the tab's number.
  flatSections?: GroupBy;
  // NOTE: fazer-ai/projects#1236. A board over a project that has subprojects: `rootId` is that
  // project. `switchable` (the project page) offers "Include subprojects" in Display, off by default
  // and kept in the URL (`sub=1`), which widens the base filter to the whole subtree; without it (a
  // view saved that way) the base filter already is the subtree. Either way, while the subprojects
  // are in, the board offers the grouping by subproject.
  subprojects?: { rootId: string; switchable: boolean };
}

// NOTE: each group's tasks in the order `tasks` has them.
function inOrder(groups: BoardGroup[], tasks: readonly Task[]): BoardGroup[] {
  const rank = new Map(tasks.map((task, index) => [task.id, index]));
  return groups.map((group) => ({
    ...group,
    taskIds: [...group.taskIds].sort(
      (a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0),
    ),
  }));
}

// NOTE: its own component so the hook runs only where the page asked for it.
function BoardTabTitle({ name, total }: { name: string; total?: number }) {
  useDocumentTitle(total === undefined ? name : `${name} (${total})`);
  return null;
}

// The tasks of a project or of a saved view, as a list or as a board: one search, grouped on
// screen. Both layouts read the same answer, so they never disagree about which tasks there are,
// and the counts are counts of that answer. A drop is written through the API at once, shown ahead
// of the answer, and put back with a toast if the write fails; every write, here or anywhere (the
// WebSocket), rereads the search.
export function TaskBoard(props: TaskBoardProps) {
  return (
    <TaskListProvider>
      <Board {...props} />
    </TaskListProvider>
  );
}

function Board({
  baseFilter: ownBaseFilter,
  defaults,
  viewSort,
  projectId,
  workflowId,
  showProject: ownShowProject,
  load = searchBoardTasks,
  newTaskFields,
  draftScope,
  keepGroup,
  groupBys: ownGroupBys = BOARD_GROUP_BYS,
  personal = false,
  leading,
  beforeGroups,
  showReason = false,
  emptyTitle,
  neverHadTasks = false,
  tabTitle,
  flatSections,
  subprojects,
}: TaskBoardProps) {
  const { t } = useTranslation();
  const location = useLocation();
  const { showToast, dismissToast } = useToast();
  const { completeIntoStatus, patchStatus } = useTaskActions();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const subprojectsOn =
    subprojects !== undefined &&
    (!subprojects.switchable || readSubprojects(params));
  const groupBys = useMemo(
    () =>
      subprojectsOn ? [...ownGroupBys, "subproject" as const] : ownGroupBys,
    [subprojectsOn, ownGroupBys],
  );
  const baseFilter =
    subprojectsOn && subprojects.switchable
      ? subtreeFilter(subprojects.rootId)
      : ownBaseFilter;
  const showProject = ownShowProject || subprojectsOn;
  // NOTE: fazer-ai/projects#1343. `neverHadTasks` describes the project alone, so it speaks only while
  // the board reads that project alone, not its subtree (Codex r5 on #1344).
  const firstTask = neverHadTasks && !subprojectsOn;
  const projectTree = useOptionalProjectTree();
  const treeNodes = projectTree?.nodes;
  const subprojectContext = useMemo(
    () =>
      subprojectsOn && subprojects
        ? {
            rootId: subprojects.rootId,
            // NOTE: a merged project is a redirect, never a place for a task (the sidebar's
            // `buildProjectForest` leaves it out too): no column for it (Codex r1).
            nodes: (treeNodes ?? [])
              .filter((node) => !node.merged)
              .map(
                (node): SubprojectNode => ({
                  id: node.id,
                  parentId: node.parentId,
                  title: node.title,
                  kind: node.kind,
                  sortOrder: node.sortOrder,
                }),
              ),
          }
        : undefined,
    [subprojectsOn, subprojects, treeNodes],
  );
  const query = parseBoardQuery(params, defaults, groupBys);
  const personalProjectId = projectTree?.forest.inbox?.id ?? null;
  const projectTitle = useProjectTitle();
  const kanban = query.layout === "kanban";
  const gantt = query.layout === "gantt";
  // NOTE: `query.group` is the reader's raw choice (or the page's default), never layout-adjusted
  // (see the NOTE on `BoardQuery.group`). Kanban always has columns, so rendering one still needs a
  // concrete `GroupBy`; that fallback belongs here, at render time, not folded into the query
  // itself, or it becomes indistinguishable from an explicit choice and a round trip through kanban
  // silently erases it (round 12 review).
  // NOTE: the Gantt has no grouping: its rows nest subtasks under their parent instead, so a
  // grouping chosen in the list stays in the URL for the way back and is not applied here.
  const effectiveGroup: GroupBy | null = kanban
    ? (query.group ?? "status")
    : gantt
      ? null
      : query.group;
  // NOTE: the grouping the list draws: the Display's, or with none the page's `flatSections`. The
  // Display, a saved view and the other layouts keep reading `effectiveGroup`.
  const listGroup: GroupBy | null =
    effectiveGroup ?? (kanban || gantt ? null : (flatSections ?? null));
  // NOTE: `statuses` only feeds `groupTasks("status", …)`, which is exactly when it is a column
  // source (kanban's own default grouping): a board grouped by priority, assignee or label never
  // reads it, and must not be blocked by it failing.
  const needsStatuses = effectiveGroup === "status";
  const saveView = useModalController<SaveViewPayload>();
  const groupTitle = useGroupTitle();
  const today = useToday();
  const { timezone } = useMe();

  // NOTE: verifier round (r39 review-loop) — `useSearchParams`'s own functional-updater form
  // (`setParams(prev => ...)`) closes over the `searchParams` value from the render that DEFINED
  // it (react-router's `lib.js`: `nextInit(new URLSearchParams(searchParams))`, where
  // `searchParams` is a plain render-scoped variable, not a queue like React's own `setState`
  // updater). Two clicks in the same tick — "Mostrar concluídas" then "Só as minhas", or a layout
  // tab right after either — both close over the SAME pre-click URL, so the second `navigate()`
  // overwrites the URL from that stale base and the first click's own change never reaches it.
  // `latestParamsRef` is the fix: updated synchronously inside `update()` itself (not on a
  // render), so a second call in the same tick builds on the first's OWN result instead of on
  // react-router's stale closure — passed here as a plain object, not the functional form, or the
  // stale closure comes right back.
  const latestParamsRef = useRef(params);
  latestParamsRef.current = params;
  const update = useCallback(
    (patch: Partial<BoardQuery>) => {
      const next = writeBoardQuery(
        latestParamsRef.current,
        {
          ...parseBoardQuery(latestParamsRef.current, defaults, groupBys),
          ...patch,
        },
        defaults,
      );
      latestParamsRef.current = next;
      // NOTE: the fragment stays (Codex r3 on #356): `setSearchParams` drops it, and a debounced
      // search landing just after the project's Comments opened (`#comentarios`) closed the sheet
      // past its guard.
      navigate(
        { search: `?${next.toString()}`, hash: location.hash },
        { replace: true, state: location.state },
      );
    },
    [navigate, defaults, groupBys, location.hash, location.state],
  );

  const [draft, setDraft] = useState(query.text);
  useEffect(() => setDraft(query.text), [query.text]);
  useEffect(() => {
    if (draft.trim() === query.text) return;
    const timer = setTimeout(
      () => update({ text: draft.trim() }),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [draft, query.text, update]);
  // NOTE: a search still in its debounce is written at once when the fragment changes (the
  // project's Comments opening on `#comentarios`), while nothing in the sheet holds a draft yet. Left
  // to its timer, it replaced the entry under a draft's Back trap a moment later, and Back after
  // Discard reopened the thread (Codex r7 on #356).
  const pendingSearch = useRef<string | null>(null);
  pendingSearch.current = draft.trim() === query.text ? null : draft.trim();
  const hash = location.hash;
  const lastHash = useRef(hash);
  // NOTE: Codex r1 on #392. A navigation that changes the search along with the fragment
  // (`?q=new#comentarios`) leaves the draft one render behind it: that is the old search, not one
  // being typed, and writing it would undo the destination's.
  const lastText = useRef(query.text);
  useEffect(() => {
    const textMoved = lastText.current !== query.text;
    lastText.current = query.text;
    if (lastHash.current === hash) return;
    lastHash.current = hash;
    if (textMoved) return;
    const text = pendingSearch.current;
    if (text !== null) update({ text });
  }, [hash, query.text, update]);

  const filter = boardFilter(baseFilter, query);
  const sort = boardSort(query, viewSort);
  const manual = sort === undefined;
  const filterKey = JSON.stringify(filter ?? null);
  const sortKey = JSON.stringify(sort ?? null);
  // NOTE: read from inside `onDrop`'s async closure, across the `await`s a write takes, to tell
  // whether the reader is still on the SAME quick filter/sort a pending drop's optimistic guess and
  // rollback belong to — a plain closed-over `filterKey`/`sortKey` would only ever answer with the
  // value from the moment `onDrop` itself was (re)created, never the current one (round 18 review).
  const queryKeyRef = useRef(`${filterKey}:${sortKey}`);
  queryKeyRef.current = `${filterKey}:${sortKey}`;
  // NOTE: each read is live on its own (`useLiveResource`): it waits for the socket and is reread by
  // the socket's open only when it started before it. The label and assignee columns come from the
  // tasks themselves (#57), so no directory is read for them. `invalidate()` rereads every live read
  // and resolves once they have all settled, successfully or not (see `TasksLiveContext`); the list
  // shown is always whatever `board`'s own last successful read produced.
  const { invalidate } = useTasksLive();
  const board = useLiveResource(
    (signal) => readAfterReorders(() => load(filter, sort, signal)),
    [filterKey, sortKey],
  );
  // NOTE: always live, not only while grouped by status: `newTaskFields` reads it too. Its failure
  // still blocks the board only when the grouping needs it (the boundary below). The Kanban columns
  // come from `statuses`, not just `board`: a status-grouped board with no statuses has no columns
  // and no inline creation, open or populated.
  const statuses = useLiveResource(() => fetchStatuses(), []);
  usePublishStatuses(statuses.data);
  // NOTE: fazer-ai/projects#263. A reread that fails keeps the last list that loaded on screen (and
  // the counts the server gave with it, #224), which after a write is the list from before it, so
  // the board says so, in a toast: a notice above the list pushed every row down under the pointer
  // right after a click (56px at 390), and the next click landed on the row above. Retry is a full
  // round through `invalidate`, paced and held by a 429 like any other reread; a read that fails
  // again raises it again, and any read that lands takes it away. Retry does not: Radix closes a
  // toast whose action ran, and the list is no fresher for the click, so the notice goes straight
  // back up, saying the read waits for the server when a 429's hold is what delays it (the
  // verifier on #348 saw it gone for 7 s of a hold, the list still stale).
  const heldMs = useLiveHold();
  // NOTE: Codex r2 on #348. A Retry the hold delays waits for the board's own read, so the notice
  // keeps saying so until that read settles: `waitingFrom` is how many of the board's reads had
  // settled when it was pressed. Another read settling meanwhile (the statuses, still out when the
  // 429 came) raises the notice again, and must not bring Retry back over the queued read.
  const boardSettledNow = useRef(board.settled);
  boardSettledNow.current = board.settled;
  const waitingFrom = useRef<number | null>(null);
  const raiseStale = useCallback(
    function raise(waiting: boolean) {
      showToast(waiting ? STALE_HELD_MESSAGE : STALE_MESSAGE, "warning", {
        id: STALE_TOAST,
        persistent: true,
        action: waiting
          ? undefined
          : {
              label: RETRY_LABEL,
              onClick: () => {
                const held = heldMs() > 0;
                waitingFrom.current = held ? boardSettledNow.current : null;
                raise(held);
                void invalidate();
              },
            },
      });
    },
    [showToast, heldMs, invalidate],
  );
  const stale =
    (!!board.error && !!board.data) ||
    (needsStatuses && !!statuses.error && !!statuses.data);
  const staleShown = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each read that settles is a trigger, so a failed Retry raises the toast again
  useEffect(() => {
    if (!stale) {
      if (staleShown.current) dismissToast(STALE_TOAST);
      staleShown.current = false;
      return;
    }
    staleShown.current = true;
    if (waitingFrom.current !== board.settled) waitingFrom.current = null;
    raiseStale(waitingFrom.current !== null);
  }, [stale, board.settled, statuses.settled, raiseStale, dismissToast]);
  useEffect(
    () => () => {
      if (staleShown.current) dismissToast(STALE_TOAST);
    },
    [dismissToast],
  );
  // NOTE: the shown list is always `board`'s own last successful read (see `TaskListContext` for
  // why the earlier `hidden`/`kept` overlay was dropped): nothing here hides a row ahead of a
  // write's answer, or keeps one on screen past it either. A row's own in-flight state
  // (`completing`/`reopening`/`locked`, in `TaskRow`) is what covers the write itself.
  const loaded = board.data?.tasks;
  const loadGroup = board.data?.groupTotals?.groupBy;
  const flatOrder = board.data?.flatOrder;
  // NOTE: a load that comes in its own groups lists each group's tasks together; shown any other
  // way the tasks go in the sort's order across them, as the API gave it (`BoardTasks.flatOrder`).
  const tasks = useMemo(() => {
    const list = loaded ?? [];
    if (!flatOrder || effectiveGroup === loadGroup) return list;
    const rank = new Map(flatOrder.map((id, index) => [id, index]));
    return [...list].sort(
      (a, b) =>
        (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
        (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
    );
  }, [loaded, flatOrder, effectiveGroup, loadGroup]);
  const tasksById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );

  // NOTE: the one ghost row draft of this board (#81), kept here rather than in the field so it
  // survives every remount of the group it sits in: regrouping, sorting, filtering, a layout switch,
  // a reload, a live update that empties or creates groups. `key` is the slot it was last typed in;
  // where it shows after the list changes shape is `draftSlot` below. Tied to the project, so it
  // never follows the reader into another project's board.
  const [draftState, setDraftState] = useState<BoardDraft | null>(null);
  const scope = projectId ?? draftScope ?? "";
  const ghostDraft =
    draftState && draftState.scope === scope ? draftState : null;
  // NOTE: what a task created in `group` starts with, or null where no ghost row is offered.
  const fieldsFor = (
    group: BoardGroup | null,
  ): Omit<TaskCreate, "title"> | null => {
    const all = statuses.data ?? [];
    // NOTE: where the new task lands decides its workflow: the project's on a project board, the
    // default one (the personal project's) elsewhere. A status column over several workflows
    // creates on its status of that workflow, and offers no ghost row when it has none (Codex r2 on
    // #579): its own status would be refused as outside the workflow.
    const home = newTaskFields ? defaultWorkflowOf(all) : workflowId;
    const target = groupInWorkflow(group, home);
    if (target === undefined) return null;
    if (newTaskFields) {
      return newTaskFields(target, statusesOfWorkflow(all, home));
    }
    // NOTE: a subproject column creates in its own project (fazer-ai/projects#1236).
    // A saved view creates nowhere, so it offers no ghost row there either (Codex r1).
    if (target?.groupBy === "subproject" && target.value !== null) {
      return projectId ? { projectId: String(target.value) } : null;
    }
    return projectId ? { projectId, ...createFields(target) } : null;
  };
  const creates = projectId !== undefined || newTaskFields !== undefined;
  // NOTE: the native prompt only, not the page guard (fazer-ai/projects#29, Codex r1 on #162): the
  // draft is a one-line title, cheap to lose, and its Back trap sat under the task panel a row opens
  // (`/t/:id` is pushed above the page's sentinel), so Back left the panel, unsaved edits and all,
  // without the panel's own confirmation.
  useUnsavedChanges((ghostDraft?.title.trim() ?? "") !== "", {
    pageGuard: false,
  });

  const groups = useMemo((): BoardGroup[] => {
    const days =
      board.data?.groupTotals?.groupBy === "day"
        ? Object.keys(board.data.groupTotals.counts)
        : [];
    if (listGroup === null) {
      return [
        {
          key: FLAT_KEY,
          groupBy: "status",
          value: null,
          taskIds: tasks.map((task) => task.id),
        },
      ];
    }
    const grouped = groupTasks(tasks, listGroup, {
      days,
      statuses: statuses.data ?? [],
      workflowId,
      personalProjectId,
      projectTitle,
      subprojects: subprojectContext,
    });
    // NOTE: with no grouping the sections only split the list: each keeps the sort's order across
    // them (`flatOrder`), not a grouping's own (Today's overdue tasks first). A manual order keeps
    // the grouping's own, which is the order a drop is planned in (`planDrop` pins overdue first).
    return effectiveGroup === null && !manual
      ? inOrder(grouped, tasks)
      : grouped;
  }, [
    tasks,
    board.data?.groupTotals,
    listGroup,
    effectiveGroup,
    manual,
    statuses.data,
    workflowId,
    personalProjectId,
    projectTitle,
    subprojectContext,
  ]);

  // NOTE: #61, Codex r6. After a drop that did not end clean (a write refused, a reorder not sent or
  // discarded, a PATCH through with its reorder refused), what the board shows is not the server's
  // order, and putting a snapshot back would undo drops made since. So nothing is put back beyond the
  // failed task's own fields: the board is read again, and no drag starts until a read started after
  // that point has put its answer on screen (`DragLockedContext`). Not when the reload's promise
  // settles: a live reread (a socket event, a focus) aborts it, and it then settles having applied
  // nothing while the order on screen is still the rejected one (Codex r7). A read that fails applies
  // nothing either, so the drag stays off until one succeeds.
  const [reconciling, setReconciling] = useState(false);
  // NOTE: the lock as of now, for a drop: dnd-kit's `disabled` stops new drags only, and one already
  // under way when the reconciliation began ends on the order the board showed then (Codex r8).
  const reconcilingRef = useRef(false);
  const reconcileFrom = useRef(0);
  const reconcile = useCallback(() => {
    reconcileFrom.current = board.appliedNow();
    reconcilingRef.current = true;
    setReconciling(true);
    void board.reload();
  }, [board]);
  useEffect(() => {
    if (reconciling && board.applied > reconcileFrom.current) {
      reconcilingRef.current = false;
      setReconciling(false);
    }
  }, [reconciling, board.applied]);

  const onDrop = useCallback(
    async ({
      taskId,
      fromKey,
      toKey,
      targetOrder,
    }: BoardDrop): Promise<DropOutcome> => {
      const task = tasksById.get(taskId);
      const from = groups.find((group) => group.key === fromKey) ?? null;
      const to = groups.find((group) => group.key === toKey);
      if (!task || !to) return { kind: "failed" };
      // NOTE: a drop refused before any write says so on the screen too, not only in the region a
      // screen reader hears (fazer-ai/projects#1363). A card let go where it was asked for no move.
      const refuse = (): DropOutcome => {
        const inPlace =
          from?.key === to.key && targetOrder.join() === to.taskIds.join();
        if (inPlace) return { kind: "failed" };
        showToast(
          t("board.dropFailed", "Could not move “{{title}}”.", {
            title: task.title,
          }),
          "error",
          {
            description: t("board.dropRefusedHint", "Try again in a moment."),
          },
        );
        return { kind: "toasted" };
      };
      // NOTE: a drag that was under way when the board began to reconcile is dropped on an order the
      // server did not take: nothing is written, nothing is drawn ahead, so it goes back (Codex r8).
      if (reconcilingRef.current) return refuse();
      // NOTE: the drag handle disables itself for a busy row (`BoardGroupList.tsx`), but that is a
      // rendering choice, not a guarantee — a drag started just before the shared busy signal
      // appeared can still end here. The write below still goes through `taskMutations`'s own
      // per-task queue (`patchFields`), so a genuine race resolves in order rather than corrupting
      // anything; there is simply no reason to start a write already known to be superseded.
      if (isTaskBusy(task.id)) return refuse();
      // NOTE: round 39 review, "adapt the board to taskMutations" — `reorderTasks` below never
      // carries a `statusId` (see `planDrop`), so a task `reorderBlock` sweeps in for repositioning
      // can only be repositioned, never re-statused. That structurally removes the whole family-sweep
      // lock apparatus rounds 17-20 built here (`taskRowLock.ts`, an `isLocked` filter on the plan, a
      // lock held across the write, a busy-skip on the reorder response): a status change is now
      // always a single-task `patchFields` call, which already gives `task.id` the shared busy
      // signal every other write in the app uses, and never touches any OTHER id.
      // NOTE: a status column whose workflows have nothing like the task's status takes no drop
      // (`dropStatus`): the card goes back and a toast says why, never "moved" with no write. Not the
      // region alone, which only a screen reader gets (fazer-ai/projects#1353).
      if (
        to.groupBy === "status" &&
        from?.key !== to.key &&
        dropStatus(task, to) === undefined
      ) {
        showToast(
          t("board.dropFailed", "Could not move “{{title}}”.", {
            title: task.title,
          }),
          "error",
          {
            description: t(
              "board.columnNotInWorkflow",
              "The “{{column}}” column is not part of this task's workflow.",
              { column: to.status?.name ?? "" },
            ),
          },
        );
        return { kind: "toasted" };
      }
      const drop = {
        task,
        from,
        to,
        targetOrder,
        order: tasks.map((item) => item.id),
        manual,
        projectOf: (id: string) => tasksById.get(id)?.projectId,
        isOverdue: (id: string) => {
          const listed = tasksById.get(id);
          return listed !== undefined && overdueOf(listed);
        },
      };
      const plan = planDrop(drop);
      if (!plan) {
        if (stoppedByUnsaved(drop)) {
          showToast(
            t("board.dropFailed", "Could not move “{{title}}”.", {
              title: task.title,
            }),
            "error",
            {
              description: t(
                "board.unsavedStaysOnTop",
                "A task that is not saved yet stays at the top until it is.",
              ),
            },
          );
          return { kind: "toasted" };
        }
        return { kind: "moved", groupKey: to.key };
      }
      const dropQueryKey = queryKeyRef.current;
      // NOTE: a same-group reorder carries no `patch` from `planDrop` (only `reorder`), but
      // `applyDropToTask` doesn't know that: for an assignee/label-grouped board it unconditionally
      // sets the group's own value as if the task had just landed in it, wiping out its OTHER
      // assignees/labels until the next refresh overwrites the optimistic guess (round 7 review).
      const sameGroup = from?.key === to.key;
      board.setData((current) => {
        if (!current) return current;
        const moved = sameGroup ? task : applyDropToTask(task, to, from);
        let next = current.tasks.map((item) =>
          item.id === task.id ? moved : item,
        );
        if (plan.reorder) {
          const byId = new Map(next.map((item) => [item.id, item]));
          next = applyReorder(
            next.map((item) => item.id),
            plan.reorder.ids,
          ).flatMap((id) => byId.get(id) ?? []);
        }
        const reorder = plan.reorder;
        return {
          ...current,
          tasks: next,
          ...(current.flatOrder && reorder
            ? { flatOrder: applyReorder(current.flatOrder, reorder.ids) }
            : {}),
        };
      });
      // NOTE: the optimistic guess this function's caller applied above only updates the fields
      // its own group names — a status-column drop sets `statusId`/`status` but not `isOpen`,
      // which `applyDropToTask` never touches for any group, so a completed task dragged into an
      // open status column kept reading as closed until `invalidate()`'s own reread landed. A
      // status drop is now a single-task PATCH (round 39, see `planDrop`).
      // NOTE: fazer-ai/projects#378. An open task dropped in a DONE column is completed (or rolled)
      // by the server exactly as the checkbox does it (docs/recurrence.md), so it goes through the
      // same completion (`useTaskActions().completeIntoStatus`): bound to the occurrence on screen,
      // which the server refuses to roll once it is no longer current, and followed by the
      // checkbox's toast, Undo and "the task changed". Its failure is still the drop's own, below.
      // Any other status drop is the hook's `patchStatus`, which keeps the occurrence on screen for a
      // DONE target (Codex r1 on #377); a reorder inside a DONE column sends no status at all.
      // NOTE: set once the PATCH went through: a reorder that fails after it leaves the task in the
      // group it was dropped in, so the drop is not reported as put back (#61, Codex r1).
      let patched = false;
      try {
        // NOTE: fazer-ai/projects#1236. A move to another subproject goes alone (no reorder, see
        // `planDrop`). When the destination's workflow has another set of statuses, the server
        // gives the task its status of the same category there, and the toast says which.
        if (plan.move) {
          const saved = await moveTaskTo(task.id, plan.move.projectId);
          patched = true;
          if (saved.statusId !== task.statusId) {
            showToast(
              t(
                "board.movedToStatus",
                "Moved “{{title}}” to {{project}}, now in “{{status}}”.",
                {
                  title: task.title,
                  project: projectTitle(saved.project),
                  status: saved.status.name,
                },
              ),
              "info",
            );
          }
          void invalidate();
          if (!taskInGroup(saved, to)) {
            reconcile();
            return {
              kind: "moved",
              groupKey:
                groups.find((group) => taskInGroup(saved, group))?.key ?? null,
            };
          }
          return { kind: "moved", groupKey: to.key };
        }
        if (plan.patch) {
          const target = statuses.data?.find(
            (status) => status.id === plan.patch?.statusId,
          );
          const saved =
            target === undefined
              ? await patchFields(
                  task.id,
                  plan.patch,
                  undefined,
                  task.updatedAt,
                )
              : task.doneAt === null && target.category === "DONE"
                ? await completeIntoStatus(task, target.id)
                : await patchStatus(task, target);
          patched = true;
          // NOTE: the answer, not the guess, says where the task is: a recurring task dropped in
          // DONE rolls to its next date and stays open (docs/recurrence.md), so it is not in `to`.
          // Its place among `to`'s tasks means nothing then, so no reorder is sent: the task shows
          // as the answer has it, and the board waits for the reread (#61, Codex r2, r5, r6).
          if (!taskInGroup(saved, to)) {
            if (queryKeyRef.current === dropQueryKey) {
              board.setData((current) =>
                current
                  ? {
                      ...current,
                      tasks: current.tasks.map((item) =>
                        item.id === saved.id ? saved : item,
                      ),
                    }
                  : current,
              );
            }
            void invalidate();
            reconcile();
            return {
              kind: "moved",
              groupKey:
                groups.find((group) => taskInGroup(saved, group))?.key ?? null,
            };
          }
        }
        if (plan.reorder) {
          await reorderInProject(task.projectId, plan.reorder.ids);
        }
        // NOTE: the outcome is the write's, not the reread's: `invalidate` waits on every live read
        // (the counters, the other views, and the board's own read, which waits for the project's
        // reorders to settle, #150), and a slow one kept the drop from being read out at all
        // although it was saved (#61, Codex r2).
        void invalidate();
        return { kind: "moved", groupKey: to.key };
      } catch (error) {
        // NOTE: only while still on the query the drop began under: after a filter or sort change,
        // `useResource` already cleared `board.data` for the new query, and a `setData` here would
        // put a stale task in it and discard that query's read in flight (round 18 review). With the
        // PATCH refused, the task's own fields go back to what they were (its place waits for the
        // reread); with it through, the task is where it was dropped, which is what is on screen.
        if (!patched && queryKeyRef.current === dropQueryKey) {
          board.setData((current) =>
            current
              ? {
                  ...current,
                  tasks: current.tasks.map((item) =>
                    item.id === task.id ? task : item,
                  ),
                }
              : current,
          );
        }
        const reason =
          error instanceof AheadFailedError
            ? t(
                "board.reorderDiscarded",
                "An earlier move failed, so the board was put back as saved.",
              )
            : errorMessage(t, error, "");
        // NOTE: the toast is the one announcement of a drop that did not end clean, with the reason
        // (#61, Codex r6): a partial move says it moved and that its position was not saved, not
        // that it could not move (#61, Codex r1).
        showToast(
          patched
            ? t(
                "board.dropUnordered",
                "Moved “{{title}}”, but could not save its position.",
                { title: task.title },
              )
            : t("board.dropFailed", "Could not move “{{title}}”.", {
                title: task.title,
              }),
          "error",
          { description: reason },
        );
        reconcile();
        return { kind: "toasted" };
      }
    },
    [
      tasksById,
      groups,
      tasks,
      manual,
      board,
      invalidate,
      reconcile,
      showToast,
      t,
      statuses.data,
      completeIntoStatus,
      patchStatus,
      projectTitle,
    ],
  );

  // NOTE: a bar moved or stretched in the Gantt (#89): its dates are written at once and drawn ahead
  // of the answer, like a drop, and put back with a toast if the write fails. Only the dates go: a
  // recurring task moves its current occurrence and never its series (docs/recurrence.md).
  const onGanttEdit = useCallback(
    async (task: Task, edit: GanttEdit) => {
      if (isTaskBusy(task.id)) return;
      const change = ganttChange(task, edit, timezone);
      if (!change) return;
      const previous = board.data;
      const editQueryKey = queryKeyRef.current;
      board.setData((current) =>
        current
          ? {
              ...current,
              tasks: current.tasks.map((item) =>
                item.id === task.id ? change.preview : item,
              ),
            }
          : current,
      );
      try {
        await patchFields(task.id, change.patch, undefined, task.updatedAt);
        await invalidate();
      } catch (error) {
        if (queryKeyRef.current === editQueryKey) board.setData(() => previous);
        showToast(
          t(
            "board.gantt.editFailed",
            "Could not change the dates of “{{title}}”.",
            { title: task.title },
          ),
          "error",
          { description: errorMessage(t, error, "") },
        );
        void board.reload();
      }
    },
    [timezone, board, invalidate, showToast, t],
  );

  // NOTE: a due group, a Today bucket and a day are the task's dates and a project group is where it
  // lives: a drop changes none, so a task only moves within its own group there.
  const fixedGroups = listGroup !== null && fixedGroupBy(listGroup);
  // NOTE: fazer-ai/projects#1353. On a board across workflows a status column takes only the tasks
  // whose workflow has that status, so only those columns show as a place to drop. The group a task is
  // in always takes it: the ungrouped list is a status group with no status.
  const accepts = (taskId: string, groupKey: string) => {
    const task = tasksById.get(taskId);
    const to = groups.find((group) => group.key === groupKey);
    return (
      !task ||
      to?.groupBy !== "status" ||
      to.taskIds.includes(taskId) ||
      dropStatus(task, to) !== undefined
    );
  };
  const kanbanScroller = useRef<HTMLDivElement>(null);
  const drag = useBoardDrag({
    groups,
    allowCrossGroup: kanban && !fixedGroups,
    accepts,
    titleOfTask: (id) => tasksById.get(id)?.title ?? "",
    titleOfGroup: (key) => {
      const group = groups.find((item) => item.key === key);
      return group
        ? group.key === FLAT_KEY
          ? t("board.list.title", "Tasks")
          : groupTitle(group)
        : "";
    },
    onDrop,
    scrollerRef: kanbanScroller,
  });

  const total = board.data?.total ?? 0;
  const shown = board.data?.tasks.length ?? 0;
  const filtered = query.mine || query.text !== "";
  const draggableInList = manual;
  const activeTask = drag.activeTaskId
    ? tasksById.get(drag.activeTaskId)
    : undefined;

  // NOTE: a grouping the reader chose goes along to the other layout; the default one does not (the
  // board's columns by status are not the list's choice). Built off `latestParamsRef`, not the
  // render-scoped `params`, for the same reason `update` itself is (round 39 review/verifier): a
  // quick-filter click immediately followed by this switch must build on THAT click's own result,
  // not on the stale URL from before it.
  const switchLayout = (key: BoardQuery["layout"]) => {
    const next = new URLSearchParams(latestParamsRef.current);
    next.set("layout", key);
    const { layout, group } = parseBoardQuery(next, defaults, groupBys);
    update({ layout, group });
  };
  // NOTE: fazer-ai/projects#686. `v` goes to the next layout. It reads the layout from
  // `latestParamsRef` too, so two quick presses move two steps, and it is off while a card or a
  // bar of the Gantt is being moved, which the switch would unmount.
  const [ganttEditing, setGanttEditing] = useState(false);
  useShortcut(
    "v",
    () => {
      const now = parseBoardQuery(latestParamsRef.current, defaults, groupBys);
      const next = BOARD_LAYOUTS.indexOf(now.layout) + 1;
      switchLayout(BOARD_LAYOUTS[next % BOARD_LAYOUTS.length] ?? "list");
    },
    { enabled: drag.activeTaskId === null && !ganttEditing },
  );

  const openSaveView = () =>
    saveView.open({
      // NOTE: r30 review-loop — an unrestricted board (no base, both quick filters off) makes
      // `filter` undefined and `baseFilter` null; `{ and: [] }` is the DSL's own valid "no
      // restriction" node, since a bare `null` fails the endpoint's validator.
      filter: (filter ??
        baseFilter ?? { and: [] }) as SaveViewPayload["filter"],
      ...(sort ? { sort } : {}),
      groupBy: (effectiveGroup !== null &&
      SAVED_GROUP_BYS.includes(effectiveGroup)
        ? effectiveGroup
        : null) as SaveViewPayload["groupBy"],
      layout: query.layout,
    });

  // NOTE: one line at every width (#81): the layout switch, the search (an icon until it is used),
  // "only mine", the Display popover, and the count. When the panel is short of room (a phone, or a
  // desktop window beside a wide sidebar) the open search and the count give way first, then "only
  // mine" truncates; the layout switch and Display never shrink, so nothing leaves the panel. The
  // order comes from shrink weights, since flex shares the missing room by weight times width: the
  // search and the count carry 10000, so what reaches "only mine" before they are at their minimums
  // stays under a layout unit (at 100 it was a fraction of a pixel, enough for the browser to draw
  // its ellipsis on a phone), and a weight below 1 on "only mine" instead would hand out only that
  // fraction of the missing room at all.
  const mineRuleId = useId();
  const mineFull = t(
    "board.filters.mineFull",
    "Mine and unassigned ones I created",
  );
  const mineRule = t(
    "board.filters.mineNote",
    "Mine: assigned to you, or created by you or your agents with nobody assigned.",
  );
  const mineRuleShown = !!board.data && query.mine;
  const groupNoteId = useId();
  // NOTE: fazer-ai/projects#737. A Kanban grouped by date or by project has no handle on any card
  // (a drop would change neither), which on screen read as a board that does not drag; it says so.
  const dragOff = kanban && fixedGroups;
  const groupNote = !board.data
    ? null
    : dragOff
      ? effectiveGroup === "project"
        ? t(
            "board.dnd.offByProject",
            "Grouped by project, cards cannot be dragged between columns. Group by status to move tasks by dragging them.",
          )
        : t(
            "board.dnd.offByDate",
            "Grouped by date, cards cannot be dragged between columns. Group by status to move tasks by dragging them.",
          )
      : effectiveGroup === "assignee"
        ? t(
            "board.groupOverlap.assignee",
            "A task with more than one assignee is in each of their groups, so the groups can add up to more than the total.",
          )
        : effectiveGroup === "label"
          ? t(
              "board.groupOverlap.label",
              "A task with more than one label is in each of their groups, so the groups can add up to more than the total.",
            )
          : null;
  const toolbar = (
    <div
      role="toolbar"
      aria-label={t("board.toolbar", "Board controls")}
      className="flex min-w-0 flex-nowrap items-center gap-1.5"
    >
      {leading}
      <SegmentedControl
        hideLabels
        aria-label={t("board.layout.label", "Layout")}
        value={query.layout}
        options={[
          { value: "list", label: t("board.layout.list", "List"), icon: List },
          {
            value: "kanban",
            label: t("board.layout.kanban", "Kanban"),
            icon: Columns3,
          },
          {
            value: "gantt",
            label: t("board.layout.gantt", "Gantt"),
            icon: ChartGantt,
          },
        ]}
        onChange={switchLayout}
        shortcut={{
          key: "v",
          label: t("board.layout.next", "Next layout"),
        }}
      />
      <ToolbarSearch value={draft} onChange={setDraft} />
      {!personal && (
        <Tooltip content={mineRule}>
          {/* NOTE: fazer-ai/projects#226. The name says both halves of the rule, and so does the
              visible text from `sm` up (no ellipsis at 1280 or 1440); below it the text is the
              short "Mine", the first word of that name, so the name still contains what is seen.
              The complete rule, agents included, is the description and the tooltip. */}
          <ToggleChip
            pressed={query.mine}
            aria-label={mineFull}
            aria-describedby={mineRuleId}
            onClick={() => update({ mine: !query.mine })}
          >
            <span className="max-sm:hidden">{mineFull}</span>
            <span className="sm:hidden">{t("board.filters.mine", "Mine")}</span>
          </ToggleChip>
        </Tooltip>
      )}
      <DisplayPopover
        query={query}
        defaults={defaults}
        group={effectiveGroup}
        kanban={kanban}
        gantt={gantt}
        modified={
          displayDiffers(query, defaults) ||
          (subprojectsOn && !!subprojects?.switchable)
        }
        onChange={update}
        subprojects={
          subprojects?.switchable
            ? {
                on: subprojectsOn,
                onChange: (on) => {
                  const next = writeSubprojects(latestParamsRef.current, on);
                  latestParamsRef.current = next;
                  navigate(
                    { search: `?${next.toString()}`, hash: location.hash },
                    { replace: true, state: location.state },
                  );
                },
              }
            : undefined
        }
        onSaveView={openSaveView}
        groupBys={groupBys}
        showDoneOption={!personal}
        groupNoteId={groupNote ? groupNoteId : undefined}
      />
    </div>
  );

  // NOTE: where the draft shows now: the slot it was typed in when that slot still exists (an empty
  // list group included, which then stays on screen for it), or else the end of the first column,
  // the first list group with tasks, or the flat list. A draft that moves takes its text along but
  // not the old slot's fields: it creates with what the slot it now sits in implies.
  // NOTE: a sub-project's section stays on the list while empty, as its Kanban column does
  // (fazer-ai/projects#1236): the tree is the shape of the board.
  const keptGroups = kanban
    ? []
    : groups.filter(
        (group) =>
          group.groupBy === "subproject" || (keepGroup?.(group) ?? false),
      );
  // NOTE: a group's size, the API's when the load carries it (see `BoardTasks.groupTotals`), or
  // else how many of the answer's tasks it holds.
  const groupTotals = board.data?.groupTotals;
  const countOf = (group: BoardGroup, ids: readonly string[]) =>
    (groupTotals?.groupBy === group.groupBy
      ? groupTotals.counts[String(group.value)]
      : undefined) ?? ids.length;
  const draftSlot = ((): string | null => {
    if (!ghostDraft || !creates) return null;
    // NOTE: only a group that offers a ghost row can hold the draft (My tasks' Later offers none).
    const binds = (fields: Omit<TaskCreate, "title"> | null) =>
      fields !== null &&
      (ghostDraft.projectId === undefined ||
        fields.projectId === ghostDraft.projectId);
    const creatable = groups.filter((group) => binds(fieldsFor(group)));
    const flat = binds(fieldsFor(null)) ? FLAT_KEY : null;
    const known = creatable.some((group) => group.key === ghostDraft.key);
    if (kanban) return known ? ghostDraft.key : (creatable[0]?.key ?? null);
    if (listGroup === null) return flat;
    if (known) return ghostDraft.key;
    if (shown === 0 && keptGroups.length === 0) return flat;
    return (
      creatable.find((group) => (drag.columns[group.key] ?? []).length > 0)
        ?.key ??
      creatable.find((group) => keptGroups.includes(group))?.key ??
      creatable[0]?.key ??
      null
    );
  })();
  const draftInGroup = draftSlot !== null && draftSlot !== FLAT_KEY;
  const showFlat =
    listGroup === null ||
    (shown === 0 && !draftInGroup && keptGroups.length === 0);
  const showGroups =
    listGroup !== null && (shown > 0 || draftInGroup || keptGroups.length > 0);

  // NOTE: sends the draft. While its create is on its way the draft is read-only, stays where it
  // is and cannot be closed, and no other ghost row opens (they show "Creating task…"; the header's
  // New task and `n` still open the modal, which keeps its own title). So there is only ever the one
  // draft, and the answer lands on it: success clears it for the next title, a failure makes it
  // editable again with the text it was sent with.
  //
  // The draft keeps one Idempotency-Key while its title and fields stay the same (#67): the text
  // stays after a failure, and pressing Enter again is a retry of the same create, which the API
  // answers from its ledger if the first one landed with its answer lost. A success, a final 4xx or
  // a different title or column gets a new key.
  const sendSeq = useRef(0);
  const [draftKeys] = useState(() => new SubmissionKeys());
  const sendDraft = async (
    fields: Omit<TaskCreate, "title">,
    title: string,
  ) => {
    const id = ++sendSeq.current;
    const attempt = draftKeys.for(JSON.stringify([fields, title]));
    setDraftState((current) =>
      current ? { ...current, sending: id } : current,
    );
    try {
      await createTask({ ...fields, title }, attempt.key);
      attempt.finish(false);
      setDraftState((current) =>
        current?.sending === id
          ? { ...current, title: "", sending: null }
          : current,
      );
      await invalidate();
    } catch (error) {
      // NOTE: anything but a refusal the server wrote may have committed: a body cut while it was
      // read rejects with no `ApiError`, and an unreadable 2xx did arrive.
      attempt.finish(
        !(error instanceof ApiError) ||
          error.unreadable ||
          isRetryableIdempotentWriteStatus(error.status),
      );
      setDraftState((current) =>
        current?.sending === id ? { ...current, sending: null } : current,
      );
      // NOTE: a create whose answer was lost may still have committed: reread, so it shows up
      // rather than waiting on some other trigger (#103 r3).
      void invalidate();
      showToast(
        errorMessage(
          t,
          error,
          t("board.newTask.failed", "Could not create the task."),
        ),
        "error",
      );
    }
  };

  // NOTE: a project's board binds a draft to the project it was typed for, the switch off included,
  // since switching the sub-projects in later must not move it into a child (Codex r3). My tasks
  // (`newTaskFields`) moves a draft between projects on purpose and binds none.
  const boundProject = (fields: Omit<TaskCreate, "title">) =>
    newTaskFields ? undefined : fields.projectId;
  const draftProps = (slot: string, fields: Omit<TaskCreate, "title">) => {
    const here = draftSlot === slot && ghostDraft !== null;
    const sending = ghostDraft !== null && ghostDraft.sending !== null;
    return {
      open: here,
      title: here ? ghostDraft.title : "",
      autoFocus: here && ghostDraft.focused,
      busy: here && sending,
      blocked: !here && sending,
      onSubmit: (title: string) => void sendDraft(fields, title),
      onOpen: () =>
        setDraftState((current) => {
          // NOTE: never while a create is on its way: every other ghost row is `blocked` then, and
          // the draft's own row is the open field, not this button.
          const project = boundProject(fields);
          // NOTE: one draft per board: opening another ghost row moves the one being typed
          // there, text and all, rather than dropping it, but never into another project, where
          // it would be created for another audience (Codex r3): there the row opens empty.
          const mine =
            current &&
            current.scope === scope &&
            (current.projectId === undefined || current.projectId === project);
          return {
            key: slot,
            projectId: project,
            title: mine ? current.title : "",
            focused: true,
            scope,
            sending: null,
          };
        }),
      onTitleChange: (title: string) =>
        setDraftState((current) => ({
          key: slot,
          projectId: boundProject(fields),
          title,
          focused: current?.focused ?? true,
          scope,
          sending: current?.sending ?? null,
        })),
      onClose: () => {
        // NOTE: a draft closed without sending takes its kept key with it (#67, Codex r1): the same
        // title typed again later is a new task, not a retry of the one whose answer was lost.
        if (!sending) draftKeys.reset();
        setDraftState((current) =>
          current && current.sending !== null ? current : null,
        );
      },
      onFocusChange: (focused: boolean) =>
        setDraftState((current) =>
          current ? { ...current, focused } : current,
        ),
    };
  };

  const ghostRow = (group: BoardGroup | null, title: string | null) => {
    const fields = fieldsFor(group);
    return fields ? (
      <InlineNewTask
        variant="row"
        {...draftProps(group?.key ?? FLAT_KEY, fields)}
        label={t("board.newTask.label", "New task")}
        inputLabel={
          title === null
            ? t("board.newTask.input", "New task")
            : t("board.newTask.inColumn", "New task in {{column}}", {
                column: title,
              })
        }
      />
    ) : null;
  };

  // NOTE: fazer-ai/projects#1343. The board's empty answer is an empty state, like every other one;
  // a filter that matched nothing keeps its way out as the state's action.
  const emptyLine = shown === 0 && (
    <EmptyState
      compact
      icon={filtered ? SearchX : ListChecks}
      title={
        filtered
          ? t("board.empty.filteredTitle", "No task matches")
          : emptyTitle
            ? emptyTitle
            : query.show === "open" && !firstTask
              ? t("board.empty.openTitle", "No open tasks")
              : t("board.empty.title", "No tasks yet")
      }
      description={
        !filtered && !emptyTitle && firstTask
          ? t("board.empty.firstTask", "Create the first one with New task.")
          : undefined
      }
      action={
        filtered ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setDraft("");
              update({ mine: false, text: "" });
            }}
          >
            <FilterX aria-hidden="true" />
            {t("board.empty.clear", "Clear filters")}
          </Button>
        ) : undefined
      }
    />
  );

  // NOTE: fazer-ai/projects#1343. A list by day draws all its days with no task in them, a screenful
  // of zeros and New task rows: that already says there is nothing, and an empty state after them
  // starts below the fold. So it draws none. And where a list keeps several empty sections (the days,
  // the sub-projects, as many as the project has), a filter that matched nothing answers above them.
  const daysDrawn = keptGroups.some((group) => group.groupBy === "day");
  const answersAbove = filtered && keptGroups.length > 1;

  // NOTE: the board fills the page's height and each column scrolls on its own (#81), so a column's
  // header stays in view while its cards scroll. A page-level sticky header cannot do it: the
  // horizontal scroller is a scroll container on both axes, which is where `sticky` would stick,
  // and it never scrolls vertically. `relative` keeps the columns' absolutely placed pieces (the
  // counts' screen reader text) inside the scroller; without it they escape to the page and widen
  // it past the screen.
  // NOTE: fazer-ai/projects#1057. A board that draws no groups (the flat list, the Gantt) says how
  // many tasks it holds in a header over them, like a group's; the toolbar carries no count, which
  // sat loose among its controls and repeated the groups' chips. An empty board says so in its
  // empty line instead.
  const listHeader = (className?: string) =>
    shown > 0 && (
      <header
        data-list-header
        className={cn("flex h-8 items-center gap-2 px-1", className)}
      >
        <h3 className="min-w-0 truncate text-sm font-medium text-text-primary">
          {t("board.list.title", "Tasks")}
        </h3>
        <CountBadge count={total} />
      </header>
    );
  // NOTE: fazer-ai/projects#1343. A Gantt with no dated task is only its No date list, whose own
  // heading counts the same tasks.
  const undated =
    gantt && tasks.every((task) => taskSpan(task, timezone) === null);
  // NOTE: fazer-ai/projects#1057. With the toolbar's count gone, an empty answer says so in every
  // layout, a Kanban grouped by project or date included, which draws its columns from the tasks.
  // NOTE: fazer-ai/projects#1343. It comes last, under the groups and the New task rows, which stay
  // where they are when the board has tasks.
  const columns = gantt ? (
    shown === 0 ? (
      emptyLine
    ) : (
      <div className="flex min-h-0 flex-1 flex-col">
        {!undated && listHeader("shrink-0")}
        <GanttView
          tasks={tasks}
          scale={query.scale}
          today={today}
          timezone={timezone}
          showProject={showProject}
          onEdit={(task, edit) => void onGanttEdit(task, edit)}
          onEditingChange={setGanttEditing}
        />
      </div>
    )
  ) : kanban ? (
    <>
      {groups.length > 0 && (
        <div
          ref={kanbanScroller}
          data-board-columns
          // NOTE: fazer-ai/projects#1343. With no task the columns are as tall as their headers and New
          // task rows, and the empty state follows them.
          className={cn("relative flex gap-3 overflow-x-auto pb-2", {
            "min-h-0 flex-1": shown > 0,
            "shrink-0": shown === 0,
          })}
        >
          {groups.map((group, index) => {
            const title = groupTitle(group);
            const ids = drag.columns[group.key] ?? [];
            return (
              <section
                key={group.key}
                aria-label={title}
                data-column-index={index}
                data-drop-region
                className="flex max-h-full min-h-0 w-72 shrink-0 flex-col gap-1.5"
              >
                <header className="flex h-7 shrink-0 items-center gap-2 px-1">
                  <GroupMark group={group} />
                  <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">
                    {title}
                  </h3>
                  <CountBadge count={countOf(group, ids)} />
                </header>
                <div className="flex min-h-0 flex-col gap-1 overflow-y-auto">
                  <BoardGroupList
                    groupKey={group.key}
                    ids={ids}
                    tasksById={tasksById}
                    label={title}
                    draggable={!fixedGroups || manual}
                    showProject={showProject}
                    showReason={showReason}
                    layout="card"
                    dropTarget={
                      !fixedGroups &&
                      (drag.activeTaskId === null ||
                        accepts(drag.activeTaskId, group.key))
                    }
                    className="shrink-0"
                  />
                  {fieldsFor(group) !== null && (
                    <InlineNewTask
                      variant="row"
                      className="shrink-0 rounded-lg"
                      {...draftProps(
                        group.key,
                        fieldsFor(group) as Omit<TaskCreate, "title">,
                      )}
                      label={t("board.newTask.label", "New task")}
                      inputLabel={t(
                        "board.newTask.inColumn",
                        "New task in {{column}}",
                        { column: title },
                      )}
                    />
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {emptyLine}
    </>
  ) : (
    <div className={stickySectionStackCls}>
      {answersAbove && emptyLine}
      {/* NOTE: the flat list and the groups are two fixed slots, not one or the other: a ghost row
          being typed in stays mounted while the list changes shape under it (a live update
          filling an empty grouped list, or taking a group's last task away). */}
      {showFlat && (
        <div className="flex flex-col">
          {listHeader(stickyHeadingCls)}
          <BoardGroupList
            groupKey={FLAT_KEY}
            ids={drag.columns[FLAT_KEY] ?? []}
            tasksById={tasksById}
            label={t("board.list.title", "Tasks")}
            draggable={draggableInList}
            showProject={showProject}
            showReason={showReason}
            footer={ghostRow(null, null)}
            className={cn({ hidden: shown === 0 && !creates })}
          />
        </div>
      )}
      {showGroups &&
        groups.map((group) => {
          const ids = drag.columns[group.key] ?? [];
          if (
            ids.length === 0 &&
            countOf(group, ids) === 0 &&
            draftSlot !== group.key &&
            !keptGroups.includes(group)
          )
            return null;
          const title = groupTitle(group);
          return (
            <section
              key={group.key}
              aria-label={title}
              data-drop-region
              className="flex flex-col"
            >
              {/* NOTE: sticky and opaque like every section header (`stickyHeadingCls` in
                  stickyHeading.tsx explains the inset and the strip above it). */}
              <header
                className={cn(
                  stickyHeadingCls,
                  "flex h-8 items-center gap-2 px-1",
                )}
              >
                <GroupMark group={group} />
                <h3 className="min-w-0 truncate text-sm font-medium text-text-primary">
                  {title}
                </h3>
                <CountBadge count={countOf(group, ids)} />
              </header>
              <BoardGroupList
                groupKey={group.key}
                ids={ids}
                tasksById={tasksById}
                label={title}
                draggable={draggableInList}
                showProject={showProject}
                showReason={showReason}
                footer={ghostRow(group, title)}
              />
            </section>
          );
        })}
      {!daysDrawn && !answersAbove && emptyLine}
    </div>
  );

  return (
    // NOTE: in Kanban the board takes what the page leaves it, but never less than a useful height:
    // above that the page scrolls instead of the columns collapsing to nothing. The gap under the
    // toolbar is `--sticky-inset` for the same reason as between sections (#97): the first group
    // header's strip is that tall and sits right above it, so a smaller gap paints it over the
    // toolbar's bottom edge (#194). `layout-tests/layout.test.ts` catches it in a browser.
    // NOTE: the rows take a comment count read after `board`'s answer (fazer-ai/projects#313).
    <RowsReadAt value={board.readAt}>
      <div
        className={cn("flex flex-col gap-(--sticky-inset)", {
          "flex-1": kanban || gantt,
          "min-h-80": (kanban || gantt) && !beforeGroups,
          // NOTE: with a section above the groups the board is never shorter than the toolbar, the
          // section and the columns' own 20rem, or it would paint over what follows it (the list
          // under Today's board). Its min-content is exactly that because the columns' wrapper
          // has a definite height, not its cards' (Codex r2 on fazer-ai/projects#398).
          "min-h-min": (kanban || gantt) && !!beforeGroups,
        })}
      >
        {tabTitle !== undefined && (
          <BoardTabTitle name={tabTitle} total={board.data?.total} />
        )}
        {toolbar}
        {/* NOTE: fazer-ai/projects#1057. The toolbar's count was also what read the total out when a
            search or filter settled, with the focus still in the search field; that stays, out of
            sight, now that nothing on screen counts the whole board. */}
        <p data-board-total className="sr-only" aria-live="polite">
          {board.data
            ? total === 0
              ? t("board.total.none", "No tasks")
              : t("board.total.tasks", "{{count}} tasks", { count: total })
            : null}
        </p>
        {board.data && shown < board.data.total && (
          <p role="status" className="text-xs text-text-muted">
            {t(
              "board.truncated",
              "Showing the first {{shown}} of {{total}} tasks. Narrow the filters to see the rest.",
              { shown, total: board.data.total },
            )}
          </p>
        )}
        {/* NOTE: fazer-ai/projects#226. "Mine" is `mineFilter`, the same rule My tasks uses, which
          takes in the tasks I or my agents created with nobody assigned (`creator` `me` is the
          person and their agents in the API), so grouped by assignee they sit under "No assignee".
          The rule describes the toggle (`aria-describedby`, and its tooltip on hover and focus), so
          it is always rendered, visually hidden while the toggle is off and a line of its own while
          it is on. Spelled out on the toggle itself it was cut to "Minhas e as que criei ..." at 390
          and pushed the count out of the toolbar. */}
        {!personal && (
          <p
            id={mineRuleId}
            role={mineRuleShown ? "note" : undefined}
            className={cn("text-xs text-text-muted", {
              "sr-only": !mineRuleShown,
            })}
          >
            {mineRule}
          </p>
        )}
        {/* NOTE: fazer-ai/projects#226. A task with more than one assignee or label is in each of
          their groups, so the groups' chips, which count rows, can add up to more than the
          toolbar's count of tasks; said where it happens. Always on for these groupings, not only
          when some task is in two groups, so a live update never moves the rows under the pointer.
          It describes the Display trigger and its grouping control, so the keyboard reaches it.
          The Gantt draws no groups (`effectiveGroup` is null there). */}
        {groupNote && (
          <p
            id={groupNoteId}
            role="note"
            data-drag-off={dragOff || undefined}
            className="text-xs text-text-muted"
          >
            {groupNote}
          </p>
        )}
        {beforeGroups}
        {/* NOTE: where a drop that landed is read out, once its write settled (#61); one whose write
          failed is read out by its toast (Codex r6). Outside the DataBoundary, so
          a filter or sort changed while the write is on (the board loading again) does not unmount
          it and lose the announcement (Codex r1). */}
        <div className="sr-only" aria-live="polite" aria-atomic="true">
          {drag.announcement && (
            <span key={drag.announcement.n}>{drag.announcement.text}</span>
          )}
        </div>
        <DataBoundary
          loading={board.loading || (needsStatuses && statuses.loading)}
          error={
            (!!board.error && !board.data) ||
            (needsStatuses && !!statuses.error && !statuses.data)
          }
          errorStatus={
            board.error?.status ??
            (needsStatuses ? statuses.error?.status : undefined) ??
            null
          }
          errorLabel={t("board.loadError", "Could not load the tasks.")}
          onRetry={() => {
            if (!board.data) void board.reload();
            if (needsStatuses && !statuses.data) void statuses.reload();
          }}
          loadingLabel={t("board.loading", "Loading tasks…")}
          skeleton={<BoardSkeleton layout={query.layout} />}
        >
          <DndContext {...drag.dndProps}>
            <DragLockedContext.Provider value={reconciling}>
              {/* NOTE: with a section above the groups, the board's own useful height is its
                  columns' or chart's, not the page's: the section counts toward the page's
                  minimum, and with a review list over and under the board in Today they left the
                  columns nothing (Codex r1 on fazer-ai/projects#398). */}
              {beforeGroups && (kanban || gantt) ? (
                <div className="flex h-80 shrink-0 grow flex-col">
                  {columns}
                </div>
              ) : (
                columns
              )}
            </DragLockedContext.Provider>
            <DragOverlay>
              {activeTask ? (
                <div className="rounded-lg border border-border bg-bg-secondary px-3 py-1.5 text-sm text-text-primary shadow-lg">
                  {activeTask.title}
                </div>
              ) : null}
            </DragOverlay>
          </DndContext>
        </DataBoundary>
        <SaveViewModal modal={saveView} />
      </div>
    </RowsReadAt>
  );
}
