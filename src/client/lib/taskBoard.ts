import { api } from "@/client/lib/api";
import { GANTT_SCALES, type GanttScale } from "@/client/lib/gantt";
import {
  isTemporaryId,
  listTotal,
  serverPage,
} from "@/client/lib/offlineQueue";
import { byKind } from "@/client/lib/people";
import { addDays } from "@/client/lib/taskDates";
import {
  fromCopyIf,
  idempotencyHeaders,
  type Label,
  type Status,
  type Task,
  type TaskPatch,
  unwrap,
} from "@/client/lib/tasks";
import {
  columnStatusFor,
  defaultWorkflowOf,
  type StatusColumn,
  statusColumns,
} from "@/client/lib/workflows";
import {
  FILTER_TEXT_MAX_LENGTH,
  type FilterNode,
  type SortSpec,
} from "@/shared/filter-dsl";
import { treeOrder } from "@/shared/project-tree-order";
import { taskDay } from "@/shared/task-day";
import {
  DUE_GROUPS,
  type DueGroup,
  mineFilter,
  openFilter,
} from "@/shared/view-filters";

// The list, the board and the Gantt of a project (or of a saved view) are three layouts of ONE search: the same
// filter, the same sort, the same answer. This module holds what both read from the URL, the
// request they make, how the answer is split into groups, and what a drop onto a group asks the API
// to do. Nothing here decides which tasks match: that is `POST /tasks/search`.

export const BOARD_LAYOUTS = ["list", "kanban", "gantt"] as const;
export type BoardLayout = (typeof BOARD_LAYOUTS)[number];

// NOTE: the Kanban and the Gantt take the page's whole width and height, scrolling inside their own
// box (columns, a timeline); the list reads as a column of rows.
export function fillsPage(layout: BoardLayout): boolean {
  return layout !== "list";
}

// NOTE: the layout a saved view was stored with, one the board knows or the list.
export function savedLayout(layout: string | null | undefined): BoardLayout {
  return BOARD_LAYOUTS.find((known) => known === layout) ?? "list";
}

// NOTE: `due`, `bucket`, `day` and `project` group My tasks (fazer-ai/projects#84): `due`, `bucket`
// and `day` read the group the API gave each task (All's due group from `GET /views/mine`, Today's
// bucket from `GET /views/mine/today`, the day of Next 7 days from `GET /views/mine/upcoming`), so
// each only exists where the tasks come from there. Each page says which groupings it offers
// (`BOARD_GROUP_BYS` unless it passes its own), and a grouping it does not offer, from a URL or a
// saved view, opens as its default instead.
export const GROUP_BYS = [
  "status",
  "assignee",
  "priority",
  "label",
  "due",
  "bucket",
  "day",
  "project",
  "subproject",
] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

export const BOARD_GROUP_BYS: readonly GroupBy[] = [
  "status",
  "assignee",
  "priority",
  "label",
];

// NOTE: what a saved view can store (`SavedViewGroupBy` in the schema); saving a board grouped any
// other way saves it ungrouped.
export const SAVED_GROUP_BYS: readonly GroupBy[] = [
  ...BOARD_GROUP_BYS,
  "subproject",
];

// NOTE: `created` and `updated` are two keys, not one: the Display popover shows them together as
// "Recent" (with a choice between the two), but a URL from before it (`sort=created`,
// `sort=updated`) has to reopen in the order it always did, so neither may fold into the other.
export const BOARD_SORTS = [
  "manual",
  "due",
  "priority",
  "created",
  "updated",
  "title",
] as const;
export type BoardSort = (typeof BOARD_SORTS)[number];

export const SORT_DIRS = ["asc", "desc"] as const;
export type SortDir = (typeof SORT_DIRS)[number];

export const BOARD_SHOWS = ["open", "all"] as const;
export type BoardShow = (typeof BOARD_SHOWS)[number];

const SORT_FIELDS: Record<Exclude<BoardSort, "manual">, SortSpec["field"]> = {
  due: "dueAt",
  priority: "priority",
  created: "createdAt",
  updated: "updatedAt",
  title: "title",
};

// NOTE: the direction each key starts in, and the one the presets before #81 always sent, which is
// what keeps an old URL's order unchanged: soonest due first, most urgent first, newest first, A to Z.
const NATURAL_DIRS: Record<BoardSort, SortDir> = {
  manual: "asc",
  due: "asc",
  priority: "desc",
  created: "desc",
  updated: "desc",
  title: "asc",
};

export interface BoardQuery {
  layout: BoardLayout;
  show: BoardShow;
  mine: boolean;
  text: string;
  sort: BoardSort;
  // NOTE: meaningless under "manual", which sends no sort at all.
  dir: SortDir;
  // NOTE: the reader's own explicit choice (or the page's default), never layout-adjusted. Kanban
  // always has columns, so a caller rendering one reads a `null` here as "status" itself
  // (`effectiveGroupBy` in `TaskBoard.tsx`) rather than folding that fallback in here: folding it
  // here made an explicit `group=status` chosen in list indistinguishable from kanban's own
  // implicit default, so `writeBoardQuery` silently dropped it switching to kanban, and switching
  // back to list then read as ungrouped (round 12 review).
  group: GroupBy | null;
  // NOTE: the Gantt's time scale (#89). Kept in the URL only: a saved view stores its layout, not a
  // zoom level, so every page opens its Gantt by day.
  scale: GanttScale;
}

// NOTE: `kanbanGroup` is the grouping a page's Kanban opens in when it differs from its list's
// (fazer-ai/projects#737: My tasks lists by date, where a drop changes nothing, and opens its Kanban
// by status, where a drop moves the task). Unset, the Kanban opens in the list's grouping, or by
// status when the list has none.
export type BoardDefaults = Omit<BoardQuery, "text" | "scale"> & {
  kanbanGroup?: GroupBy;
};

// NOTE: the grouping a page opens in for a layout, when the URL does not name one.
export function defaultGroupFor(
  layout: BoardLayout,
  defaults: BoardDefaults,
): GroupBy | null {
  return layout === "kanban" && defaults.kanbanGroup !== undefined
    ? defaults.kanbanGroup
    : defaults.group;
}

export const PROJECT_BOARD_DEFAULTS: BoardDefaults = {
  layout: "list",
  show: "open",
  mine: false,
  sort: "manual",
  dir: "asc",
  group: null,
};

// NOTE: the direction a sort key has when the URL does not say: the page's own when the key is the
// page's own (a view saved with "due, latest first" keeps it), the key's natural one otherwise.
export function defaultDir(sort: BoardSort, defaults: BoardDefaults): SortDir {
  return sort === defaults.sort ? defaults.dir : NATURAL_DIRS[sort];
}

function oneOf<T extends string>(
  values: readonly T[],
  raw: string | null,
): T | undefined {
  return values.find((value) => value === raw);
}

// NOTE: An unknown value falls back to the default instead of failing: a URL is typed by people and
// kept in bookmarks, and a stale `?sort=` must still open the page.
export function parseBoardQuery(
  params: URLSearchParams,
  defaults: BoardDefaults,
  groupBys: readonly GroupBy[] = BOARD_GROUP_BYS,
): BoardQuery {
  const layout = oneOf(BOARD_LAYOUTS, params.get("layout")) ?? defaults.layout;
  const sort = oneOf(BOARD_SORTS, params.get("sort")) ?? defaults.sort;
  const rawGroup = params.get("group");
  const pageGroup = defaultGroupFor(layout, defaults);
  const fallback =
    pageGroup !== null && groupBys.includes(pageGroup) ? pageGroup : null;
  const group =
    rawGroup === "none" ? null : (oneOf(groupBys, rawGroup) ?? fallback);
  return {
    layout,
    show: oneOf(BOARD_SHOWS, params.get("show")) ?? defaults.show,
    // NOTE: verifier round (r39 review-loop) — a saved view's own defaults can turn this on
    // (`splitSavedFilter` below), so an absent `?mine=` has to fall back to the PAGE's default,
    // not to `false` outright, the same way `show`/`sort`/`group` already do; an explicit `mine=0`
    // still overrides a `true` default, which is why this is a tri-state read, not a truthiness
    // check on the raw param.
    mine: params.has("mine") ? params.get("mine") === "1" : defaults.mine,
    // NOTE: round 26 review (r39 review-loop) — `boardFilter` sends this straight as the DSL's
    // own `text` filter (`src/shared/filter-dsl.ts`), which refuses anything past
    // `FILTER_TEXT_MAX_LENGTH`: a task title itself allows up to 500 characters (`TITLE_MAX` in
    // ProjectPage.tsx), so pasting one whole, or a `?q=` bookmarked/shared before this cap
    // existed, sent an invalid filter and turned the board into a load-error screen instead of a
    // search. Clamped at the same boundary the input itself enforces.
    text: (params.get("q")?.trim() ?? "").slice(0, FILTER_TEXT_MAX_LENGTH),
    sort,
    dir: oneOf(SORT_DIRS, params.get("dir")) ?? defaultDir(sort, defaults),
    group,
    scale: oneOf(GANTT_SCALES, params.get("scale")) ?? "day",
  };
}

// NOTE: Writes what differs from the page's defaults and drops the rest, so a URL says only what
// the reader changed. `layout` is the exception: it is always written once chosen, since the link
// is how a layout is shared.
export function writeBoardQuery(
  params: URLSearchParams,
  query: BoardQuery,
  defaults: BoardDefaults,
): URLSearchParams {
  const next = new URLSearchParams(params);
  const set = (key: string, value: string | null) => {
    if (value === null) next.delete(key);
    else next.set(key, value);
  };
  set("layout", query.layout);
  set("show", query.show === defaults.show ? null : query.show);
  set("mine", query.mine === defaults.mine ? null : query.mine ? "1" : "0");
  set("q", query.text === "" ? null : query.text);
  set("sort", query.sort === defaults.sort ? null : query.sort);
  set(
    "dir",
    query.sort === "manual" || query.dir === defaultDir(query.sort, defaults)
      ? null
      : query.dir,
  );
  // NOTE: always the page's own default, never adjusted for the CURRENT layout — an explicit
  // `group=status` chosen in list must survive a round trip through kanban even though it matches
  // kanban's own implicit fallback there, or switching back to list loses it (round 12 review).
  // NOTE: on a page whose Kanban opens in a grouping of its own (`kanbanGroup`), the default depends on the
  // layout, so a grouping the URL already names is kept: dropped as "the default" of one layout, it
  // would read as the other layout's default on the way back.
  const kept = defaults.kanbanGroup !== undefined && params.has("group");
  set(
    "group",
    query.group === defaultGroupFor(query.layout, defaults) && !kept
      ? null
      : (query.group ?? "none"),
  );
  set("scale", query.scale === "day" ? null : query.scale);
  return next;
}

// NOTE: The quick filters narrow the page's own filter (the project, or the saved view's); "mine"
// and "open" are the views' own definitions (src/shared/view-filters.ts), so "my open tasks" here
// is the same question the Today and Inbox views ask, minus their archived-project rule
// (fazer-ai/projects#225): an archived project's board still lists its own tasks.
export function boardFilter(
  base: FilterNode | null,
  query: Pick<BoardQuery, "show" | "mine" | "text">,
): FilterNode | undefined {
  // NOTE: a base that is a conjunction gives its conjuncts, not itself (fazer-ai/projects#225, Codex
  // r2 on #249): My tasks' base is mine and outside archived projects, and nested it was saved as
  // `{ and: [{ and: [mine, active] }, open] }`, where `splitSavedFilter` below, which reads the top
  // level, no longer found mine: the saved view opened with "Only mine" off and no way to turn the
  // restriction off. Flat, it is `{ and: [mine, active, open] }`. A conjunct already there is not
  // added again, so Today's base, which is open already, is sent as it is.
  const all: FilterNode[] = [];
  if (base) all.push(...("and" in base ? base.and : [base]));
  if (query.show === "open") all.push(openFilter());
  if (query.mine) all.push(mineFilter());
  if (query.text !== "") {
    all.push({ field: "text", op: "contains", value: query.text });
  }
  const seen = new Set<string>();
  const parts = all.filter((part) => {
    const json = canonicalJson(part);
    if (seen.has(json)) return false;
    seen.add(json);
    return true;
  });
  if (parts.length === 0) return undefined;
  if (parts.length === 1) return parts[0];
  return { and: parts };
}

// NOTE: r28 review-loop — a saved filter round-trips through PostgreSQL JSONB, which does not
// preserve object key insertion order, so a plain `JSON.stringify` comparison against a freshly
// constructed `openFilter()`/`mineFilter()` can fail on a semantically identical fragment whose
// keys came back in a different order than the one the comparison literal happens to use.
// Recursively sorts object keys (arrays keep their own order, since it is meaningful there —
// `and`/`or` members) before stringifying, so the comparison is structural, not textual.
function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>)
        .map(([k, val]) => [k, sort(val)] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(entries);
    }
    return v;
  };
  return JSON.stringify(sort(value));
}

// NOTE: verifier round (r39 review-loop) — `boardFilter`'s own inverse. "Save as view" saves the
// board's FULL effective filter (`filter ?? baseFilter` in TaskBoard.tsx, i.e. `boardFilter(base,
// query)`), quick filters baked right in, not the custom filter alone. Reopening it with the quick
// filters read as neutral left the pills unpressed while the list was still filtered exactly as
// saved: a view saved as "open + mine" opened showing "Mostrar concluídas" off and "Só as minhas"
// on in the data but neither pill said so. Peels the exact `openFilter()`/`mineFilter()` fragments
// back off the top level of the saved tree and hands back whatever custom filter is left as the
// board's own base, so re-toggling a pill afterward does not double up or orphan a copy of it.
export function splitSavedFilter(filter: FilterNode | null): {
  base: FilterNode | null;
  show: BoardShow;
  mine: boolean;
} {
  if (filter === null) return { base: null, show: "all", mine: false };
  const parts = "and" in filter ? filter.and : [filter];
  const openJson = canonicalJson(openFilter());
  const mineJson = canonicalJson(mineFilter());
  const remaining: FilterNode[] = [];
  let show: BoardShow = "all";
  let mine = false;
  for (const part of parts) {
    const json = canonicalJson(part);
    if (json === openJson) show = "open";
    else if (json === mineJson) mine = true;
    else remaining.push(part);
  }
  const base =
    remaining.length === 0
      ? null
      : remaining.length === 1
        ? (remaining[0] as FilterNode)
        : { and: remaining };
  return { base, show, mine };
}

export function projectFilter(projectId: string): FilterNode {
  return { field: "project", op: "eq", value: projectId };
}

// NOTE: fazer-ai/projects#1236. A project and every subproject the reader sees, at any depth: the
// project page's board with "Include subprojects" on, and what a view saved from it keeps.
export function subtreeFilter(projectId: string): FilterNode {
  return {
    field: "project",
    op: "eq",
    value: projectId,
    includeChildren: true,
  };
}

// NOTE: the project whose subtree a filter is, when it is one: the filter is that project with its
// subprojects, alone or as one conjunct among others at the top level (a saved view's quick filters
// sit next to it). Anything else, two such projects included, names none, and a board over it
// offers no grouping by subproject.
export function subprojectRootOf(filter: FilterNode | null): string | null {
  if (filter === null) return null;
  const parts = "and" in filter ? filter.and : [filter];
  const roots = parts.flatMap((part) =>
    "field" in part &&
    part.field === "project" &&
    part.op === "eq" &&
    part.includeChildren === true
      ? [String(part.value)]
      : [],
  );
  return roots.length === 1 ? (roots[0] as string) : null;
}

// NOTE: the project page's "Include subprojects" switch lives in the URL as `sub=1`, off when absent,
// so a link to the board says whether the subprojects are in it.
export function readSubprojects(params: URLSearchParams): boolean {
  return params.get("sub") === "1";
}

export function writeSubprojects(
  params: URLSearchParams,
  on: boolean,
): URLSearchParams {
  const next = new URLSearchParams(params);
  if (on) next.set("sub", "1");
  else next.delete("sub");
  return next;
}

export function boardSort(
  { sort, dir }: Pick<BoardQuery, "sort" | "dir">,
  fallback?: SortSpec[] | null,
): SortSpec[] | undefined {
  // NOTE: a saved view with no sort round-trips through the API as `sort: []` (the server's own
  // default, never `null`), not `undefined` — `sortOfSpec` already reads an empty array as
  // "manual" for the picker, and this has to agree: an empty `fallback` is manual too, or
  // `[] ?? fallback` never falls through (an empty array is not nullish) and `TaskBoard`'s own
  // `sort === undefined` check for manual ordering reads it as a real sort, silently dropping drag
  // handles and reorder-on-drop for every view saved without one.
  if (sort !== "manual") return [{ field: SORT_FIELDS[sort], dir }];
  return fallback && fallback.length > 0 ? fallback : undefined;
}

// NOTE: The key and direction a saved sort corresponds to, so the page can show it as chosen and
// send it back unchanged; a sort no key describes (several fields, or `startAt`) is kept as it was
// saved, under "manual".
export function sortOfSpec(spec: readonly SortSpec[] | null): {
  sort: BoardSort;
  dir: SortDir;
} {
  const only = spec?.length === 1 ? spec[0] : undefined;
  const sort = only
    ? (Object.keys(SORT_FIELDS) as Exclude<BoardSort, "manual">[]).find(
        (key) => SORT_FIELDS[key] === only.field,
      )
    : undefined;
  if (!only || !sort) return { sort: "manual", dir: NATURAL_DIRS.manual };
  return { sort, dir: only.dir };
}

// NOTE: Whether any option of the Display popover (grouping, sort and its direction, show
// completed) differs from what the screen opens with, which is what the dot on its button says.
// The search, "only mine" and the layout have their own controls and do not count. Kanban always
// has columns, so there its implicit status grouping is its default, not a choice. The Gantt has no
// grouping (its rows nest subtasks instead), so a grouping carried over from the list does not count
// there, and its scale does, away from the day.
export function displayDiffers(
  query: BoardQuery,
  defaults: BoardDefaults,
): boolean {
  const columns = (group: GroupBy | null) =>
    query.layout === "kanban" ? (group ?? "status") : group;
  if (query.layout === "gantt") {
    if (query.scale !== "day") return true;
  } else if (
    columns(query.group) !== columns(defaultGroupFor(query.layout, defaults))
  ) {
    return true;
  }
  if (query.show !== defaults.show) return true;
  if (query.sort !== defaults.sort) return true;
  return query.sort !== "manual" && query.dir !== defaults.dir;
}

export const SEARCH_PAGE_SIZE = 200;
// NOTE: how many of a list's later pages are asked for at once.
const PAGE_CONCURRENCY = 4;

// NOTE: every page of a list, up to its total, however large (fazer-ai/projects#106: a ceiling of
// 1000 cut My tasks one task short of its own counter). The first page says the total; the rest go
// out a few at a time, one request per page, and come back in `pages`, in order. Two rules, one for
// each thing a page carries (Codex r2 and r3 on #107):
// - what to ask for follows the LARGEST total any page has reported: tasks added while the list is
//   read push its end further, and the pages past the first answer's end are read too;
// - what to show (the list's total, a group's count) is `latest`, the answer that ARRIVED last,
//   the empty page that ends the read included, even though that page adds no task to `pages`.
// A page that comes back empty (the list shrank while it was read) ends the reading there. Once a
// page fails, or `signal` is aborted, no further page is asked for: the requests in flight are
// cancelled and the read rejects.
export async function readAllPages<P>(
  read: (offset: number) => Promise<P>,
  size: (page: P) => { count: number; total: number },
  signal?: AbortSignal,
): Promise<{ pages: P[]; latest: P }> {
  signal?.throwIfAborted();
  const first = await read(0);
  const { count, total: firstTotal } = size(first);
  if (count === 0) return { pages: [first], latest: first };
  let latest = first;
  let total = firstTotal;
  const offsetOf = (index: number) => count + index * SEARCH_PAGE_SIZE;
  const rest: P[] = [];
  let next = 0;
  let ended = Number.POSITIVE_INFINITY;
  let failed = false;
  const worker = async () => {
    while (!failed && next < ended && offsetOf(next) < total) {
      const index = next++;
      try {
        signal?.throwIfAborted();
        const page = await read(offsetOf(index));
        rest[index] = page;
        latest = page;
        const reported = size(page);
        if (reported.count === 0) ended = Math.min(ended, index);
        total = Math.max(total, reported.total);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  const initial = Math.ceil(Math.max(0, total - count) / SEARCH_PAGE_SIZE);
  await Promise.all(
    Array.from({ length: Math.min(PAGE_CONCURRENCY, initial) }, worker),
  );
  return { pages: [first, ...rest.slice(0, Math.min(ended, next))], latest };
}

// NOTE: pages read at different moments can overlap when the list moved in between; a task is kept
// once, where it first came.
export function uniqueById<T extends { id: string }>(tasks: T[]): T[] {
  const seen = new Set<string>();
  return tasks.filter((task) => !seen.has(task.id) && !!seen.add(task.id));
}

export interface BoardTasks {
  tasks: Task[];
  total: number;
  // NOTE: the size of each group as the API counted it, for a load whose answer carries them (My
  // tasks' due groups). A group's header shows this rather than how many of its tasks were loaded.
  groupTotals?: { groupBy: GroupBy; counts: Record<string, number> };
  // NOTE: for a load whose tasks come in its own groups (Today's buckets, the days of Next 7 days),
  // the ids in the order of the board's sort across those groups, as the API put them. Grouped any
  // other way, or not at all, the board lists the tasks in this order, never in a bucket's.
  flatOrder?: string[];
}

type SearchBody = NonNullable<
  Parameters<typeof api.api.v1.tasks.search.post>[0]
>;

// NOTE: `signal` stops the paging (the reader left the list, or changed its filter, see
// `useResource`). Manual order goes as `sortOrder` itself: with no sort, a search with text is
// ranked by relevance (fazer-ai/projects#582), and a board under its search box keeps the order
// the reader drags.
const MANUAL: SortSpec[] = [{ field: "sortOrder", dir: "asc" }];

export async function searchBoardTasks(
  filter: FilterNode | undefined,
  sort: SortSpec[] | undefined,
  signal?: AbortSignal,
): Promise<BoardTasks> {
  const { pages, latest } = await readAllPages(
    async (offset) =>
      unwrap(
        await api.api.v1.tasks.search.post(
          {
            ...(filter ? { filter } : {}),
            sort: sort ?? MANUAL,
            limit: SEARCH_PAGE_SIZE,
            offset,
          } as SearchBody,
          { fetch: { signal } },
        ),
      ),
    (page) => serverPage(page),
    signal,
  );
  return fromCopyIf(
    {
      tasks: uniqueById(pages.flatMap((page) => page.data as Task[])),
      total: listTotal(pages.length > 0 ? pages : [latest], latest),
    },
    pages,
  );
}

export async function countProjectTasks(projectId: string): Promise<number> {
  const page = unwrap(
    await api.api.v1.tasks.search.post({
      filter: projectFilter(projectId),
      limit: 1,
    } as SearchBody),
  );
  return page.total;
}

export interface BoardPerson {
  id: string;
  handle: string;
  name: string | null;
  kind: Task["assignees"][number]["kind"];
  avatarUrl: string | null;
  ownerId?: string | null;
  owner?: Task["assignees"][number]["owner"];
}

export interface BoardGroup {
  // NOTE: unique within one grouping; also the droppable id of the column.
  key: string;
  groupBy: GroupBy;
  // NOTE: what a task dropped here gets: a status or label id, a person id, a priority, or `null`
  // for "none" (no assignee, no label, no priority).
  value: string | number | null;
  status?: Status;
  // NOTE: a status column of a board that spans workflows stands for one status per workflow that
  // has it (`statusColumns`): a task dropped there takes the one of its own workflow.
  statuses?: Status[];
  person?: BoardPerson;
  label?: Pick<Label, "id" | "title" | "color">;
  project?: Task["project"];
  // NOTE: a subproject column holds the tasks of these projects: the child and every project under
  // it (or the opened project alone, in its own column).
  projectIds?: string[];
  taskIds: string[];
}

// NOTE: a project of the tree, as much of it as the grouping by subproject reads.
export interface SubprojectNode {
  id: string;
  parentId: string | null;
  title: string;
  kind: Task["project"]["kind"];
  sortOrder: number;
}

export interface GroupContext {
  // NOTE: every workflow's statuses (`fetchStatuses`).
  statuses: readonly Status[];
  // NOTE: the workflow whose statuses come first and are columns even with nothing in them: the
  // project's on a project's board, the default workflow's elsewhere. The workflows of the tasks
  // listed follow it.
  workflowId?: string;
  // NOTE: the days of Next 7 days, in order, every one of them a group even with nothing in it.
  days?: readonly string[];
  // NOTE: the reader's personal project, which the project grouping lists first.
  personalProjectId?: string | null;
  // NOTE: orders the project groups by the title the reader sees.
  projectTitle?: (project: Task["project"]) => string;
  // NOTE: the opened project and the tree the reader sees, for the grouping by subproject.
  subprojects?: { rootId: string; nodes: readonly SubprojectNode[] };
}

// NOTE: the group a task of `GET /views/mine` came with; a task from anywhere else has none and
// reads as undated, which is why only My tasks offers the grouping.
export function dueOf(task: Task): DueGroup {
  return (task as Task & { due?: DueGroup }).due ?? "noDate";
}

// NOTE: the Today section and the day of Next 7 days a task came with, the same way. The Today page
// has two sections (fazer-ai/projects#220): Today, the API's overdue and today buckets together, and
// In progress, by the status alone.
export const TODAY_BUCKETS = ["today", "inProgress"] as const;
export type TodayBucket = (typeof TODAY_BUCKETS)[number];

export function bucketOf(task: Task): TodayBucket | undefined {
  return (task as Task & { bucket?: TodayBucket }).bucket;
}

// NOTE: whether a task of the Today group (My tasks' or the Today page's) is overdue, as the API
// marked it; those are listed first in the group (fazer-ai/projects#220).
export function overdueOf(task: Task): boolean {
  return (task as Task & { overdue?: boolean }).overdue === true;
}

export function dayOf(task: Task): string | undefined {
  return (task as Task & { day?: string }).day;
}

// NOTE: the due group, Today bucket and day a task's own dates imply, for a task no answer of the
// API placed (a write queued offline, `offlineQueue.ts`): they are read the way the views define
// them, on the reader's calendar. A bucket or a day the dates do not reach (a daily task due
// tomorrow is in no Today bucket) comes back undefined.
export function impliedGroups(
  task: Task,
  today: string,
  timeZone: string,
  days: readonly string[],
): { due: DueGroup; overdue: boolean; bucket?: TodayBucket; day?: string } {
  const dateOf = (iso: string | null) =>
    iso === null ? null : taskDay(iso, task, timeZone);
  const due = dateOf(task.dueAt);
  const start = dateOf(task.startAt);
  const overdue = due !== null && due < today;
  // NOTE: one "today" for My tasks' group and the Today page's section, as the API's
  // `todayTotalCondition` (fazer-ai/projects#220): due or started by today, overdue included.
  const isToday =
    (due !== null && due <= today) || (start !== null && start <= today);
  const windowEnd = addDays(today, 8);
  const dueGroup: DueGroup = isToday
    ? "today"
    : (due !== null && due < windowEnd) || (start !== null && start < windowEnd)
      ? "next7"
      : due === null
        ? "noDate"
        : "later";
  const bucket: TodayBucket | undefined = isToday
    ? "today"
    : task.status.category === "IN_PROGRESS"
      ? "inProgress"
      : undefined;
  const window = new Set(days);
  const inWindow = [
    { iso: task.dueAt, date: due },
    { iso: task.startAt, date: start },
  ]
    .filter(
      (item): item is { iso: string; date: string } =>
        item.iso !== null && item.date !== null && window.has(item.date),
    )
    .sort((a, b) => Date.parse(a.iso) - Date.parse(b.iso));
  // NOTE: a task overdue or in Today is not in Next 7 days at all (fazer-ai/projects#216).
  return {
    due: dueGroup,
    overdue,
    bucket,
    day: isToday ? undefined : inWindow[0]?.date,
  };
}

export const PRIORITY_COLUMNS = [5, 4, 3, 2, 1, 0] as const;

export function groupKey(groupBy: GroupBy, value: string | number | null) {
  return `${groupBy}:${value ?? "none"}`;
}

// NOTE: Every group the grouping can have is listed, empty ones too, so there is always a place to
// drop a task: every status, every priority, "no assignee" and each person, "no label" and each
// label. A task with two assignees (or labels) is in both groups. Within a group the tasks keep the
// search's order.
// NOTE: the overdue tasks ahead of the rest, each part in the order it came in: only the Today
// group has any, so every other group keeps the sort's order (fazer-ai/projects#220).
function overdueFirst(tasks: readonly Task[]): Task[] {
  return [
    ...tasks.filter((task) => overdueOf(task)),
    ...tasks.filter((task) => !overdueOf(task)),
  ];
}

// NOTE: the same partition on ids, for a drop (`planDrop`): only the due and bucket groupings show
// it, so only they plan against it.
function pinsOverdue(groupBy: GroupBy): boolean {
  return groupBy === "due" || groupBy === "bucket";
}

function overdueIdsFirst(
  ids: readonly string[],
  isOverdue: (id: string) => boolean,
): string[] {
  return [
    ...ids.filter((id) => isOverdue(id)),
    ...ids.filter((id) => !isOverdue(id)),
  ];
}

// NOTE: the labels API's order (`compareTitles` in tasks.service.ts): case-insensitive, then exact.
function compareText(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// NOTE: the label and assignee groups are the labels and people the tasks themselves carry (plus
// "none", kept empty as a place to drop a task), never the workspace directory: a project using two
// of forty labels shows two columns (#57). A label only on a completed task that the search hides is
// not in the result, so it gets no column either.
export function groupTasks(
  tasks: readonly Task[],
  groupBy: GroupBy,
  context: GroupContext,
): BoardGroup[] {
  const groups = new Map<string, BoardGroup>();
  const add = (group: Omit<BoardGroup, "key" | "taskIds" | "groupBy">) => {
    const key = groupKey(groupBy, group.value);
    if (!groups.has(key)) {
      groups.set(key, { ...group, key, groupBy, taskIds: [] });
    }
    return groups.get(key) as BoardGroup;
  };

  if (groupBy === "status") {
    const primary = context.workflowId ?? defaultWorkflowOf(context.statuses);
    const workflows = [
      ...new Set([
        ...(primary === undefined ? [] : [primary]),
        ...tasks.map((task) => task.status.workflowId),
      ]),
    ];
    const columns = statusColumns(context.statuses, workflows);
    const columnOf = new Map<string, StatusColumn>();
    for (const column of columns) {
      add({
        value: column.status.id,
        status: column.status,
        statuses: column.members,
      });
      for (const member of column.members) columnOf.set(member.id, column);
    }
    for (const task of tasks) {
      const column = columnOf.get(task.statusId);
      if (column) {
        add({ value: column.status.id }).taskIds.push(task.id);
        continue;
      }
      const status = { ...task.status, sortOrder: 0, isDefault: false };
      add({
        value: task.statusId,
        status: status as Status,
        statuses: [status as Status],
      }).taskIds.push(task.id);
    }
  } else if (groupBy === "priority") {
    for (const priority of PRIORITY_COLUMNS) add({ value: priority });
    for (const task of tasks)
      add({ value: task.priority }).taskIds.push(task.id);
  } else if (groupBy === "due") {
    for (const due of DUE_GROUPS) add({ value: due });
    for (const task of overdueFirst(tasks))
      add({ value: dueOf(task) }).taskIds.push(task.id);
  } else if (groupBy === "bucket") {
    for (const bucket of TODAY_BUCKETS) add({ value: bucket });
    for (const task of overdueFirst(tasks)) {
      const bucket = bucketOf(task);
      if (bucket) add({ value: bucket }).taskIds.push(task.id);
    }
  } else if (groupBy === "day") {
    for (const day of context.days ?? []) add({ value: day });
    for (const task of tasks) {
      const day = dayOf(task);
      if (day) add({ value: day }).taskIds.push(task.id);
    }
  } else if (groupBy === "project") {
    const title = context.projectTitle ?? ((project) => project.title);
    const projects = [
      ...new Map(tasks.map((task) => [task.project.id, task.project])).values(),
    ].sort(
      (a, b) =>
        Number(b.id === context.personalProjectId) -
          Number(a.id === context.personalProjectId) ||
        title(a).localeCompare(title(b)),
    );
    for (const project of projects) add({ value: project.id, project });
    for (const task of tasks)
      add({ value: task.projectId, project: task.project }).taskIds.push(
        task.id,
      );
  } else if (groupBy === "subproject") {
    groupBySubproject(tasks, context, add);
  } else if (groupBy === "assignee") {
    add({ value: null });
    const people = new Map(
      tasks.flatMap((task) => task.assignees.map((p) => [p.id, p] as const)),
    );
    // NOTE: "No assignee", then people, then agents, each by handle (fazer-ai/projects#211).
    for (const person of [...people.values()].sort(
      (a, b) =>
        byKind(a, b) ||
        compareText(a.handle, b.handle) ||
        compareText(a.id, b.id),
    ))
      add({ value: person.id, person });
    for (const task of tasks) {
      if (task.assignees.length === 0) {
        add({ value: null }).taskIds.push(task.id);
      }
      for (const person of task.assignees) {
        add({ value: person.id, person }).taskIds.push(task.id);
      }
    }
  } else {
    add({ value: null });
    const labels = new Map(
      tasks.flatMap((task) => task.labels.map((l) => [l.id, l] as const)),
    );
    for (const label of [...labels.values()].sort(
      (a, b) => compareText(a.title, b.title) || compareText(a.id, b.id),
    ))
      add({ value: label.id, label });
    for (const task of tasks) {
      if (task.labels.length === 0) add({ value: null }).taskIds.push(task.id);
      for (const label of task.labels) {
        add({ value: label.id, label }).taskIds.push(task.id);
      }
    }
  }
  return [...groups.values()];
}

// NOTE: fazer-ai/projects#1236. The opened project's own column, then one per child in the tree's
// order (the sidebar's), each holding its whole branch, an empty one too: a pipeline in subprojects
// reads in its own order, and an empty stage is still a place to drop a task. A task of a project
// the tree does not show (an archived subproject while archived ones are hidden) gets a column of
// its own after them rather than being left out.
function groupBySubproject(
  tasks: readonly Task[],
  context: GroupContext,
  add: (group: Omit<BoardGroup, "key" | "taskIds" | "groupBy">) => BoardGroup,
): void {
  const rootId = context.subprojects?.rootId;
  const nodes = context.subprojects?.nodes ?? [];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const asProject = (node: SubprojectNode): Task["project"] => ({
    id: node.id,
    title: node.title,
    kind: node.kind,
  });
  const columnOf = new Map<string, string>();
  const root = rootId === undefined ? undefined : byId.get(rootId);
  if (rootId !== undefined) {
    columnOf.set(rootId, rootId);
    add({
      value: rootId,
      ...(root ? { project: asProject(root) } : {}),
      projectIds: [rootId],
    });
    const branch = treeOrder(nodes).filter((item) =>
      item.ancestors.some((ancestor) => ancestor.id === rootId),
    );
    for (const { node, ancestors } of branch) {
      const index = ancestors.findIndex((ancestor) => ancestor.id === rootId);
      const child = ancestors[index + 1] ?? node;
      columnOf.set(node.id, child.id);
      const group = add({
        value: child.id,
        project: asProject(child),
        projectIds: [],
      });
      group.projectIds?.push(node.id);
    }
  }
  for (const task of tasks) {
    const column = columnOf.get(task.projectId);
    if (column !== undefined) {
      add({ value: column }).taskIds.push(task.id);
      continue;
    }
    add({
      value: task.projectId,
      project: task.project,
      projectIds: [task.projectId],
    }).taskIds.push(task.id);
  }
}

// NOTE: `POST /tasks/reorder` places the ids it gets as one block where the EARLIEST of them sits
// today, and leaves every other task where it is. The smallest block that puts `moved` at its new
// place without disturbing the group's other tasks is the stretch between where it sits now (among
// the group's tasks, in the project's order) and where it lands. Two ids is not enough in general:
// with a block of `[before, moved]`, a `moved` that sits earlier than `before` drags `before` up past
// the tasks in between.
export function reorderBlock(
  order: readonly string[],
  target: readonly string[],
  moved: string,
): string[] {
  const members = new Set(target);
  const before = order.filter((id) => members.has(id));
  const from = before.indexOf(moved);
  const to = target.indexOf(moved);
  if (from === -1 || to === -1) return [moved];
  return target.slice(Math.min(from, to), Math.max(from, to) + 1);
}

// NOTE: The order the server will hold after a reorder of `ids`, applied to the tasks on screen
// (the same rule as `planReorder` in tasks.rules.ts), so the optimistic list is the answer to come.
export function applyReorder(
  order: readonly string[],
  ids: readonly string[],
): string[] {
  const listed = new Set(ids);
  const anchor = order.findIndex((id) => listed.has(id));
  if (anchor === -1) return [...order];
  const rest = order.filter((id) => !listed.has(id));
  return [...rest.slice(0, anchor), ...ids, ...rest.slice(anchor)];
}

// NOTE: the groupings a drop cannot move a task between (see `planDrop`).
// NOTE: a subproject column is not one: a drop there moves the task to that project (`planDrop`).
export function fixedGroupBy(groupBy: GroupBy): boolean {
  return (
    groupBy === "due" ||
    groupBy === "bucket" ||
    groupBy === "day" ||
    groupBy === "project"
  );
}

export interface DropPlan {
  patch?: TaskPatch;
  // NOTE: a drop on another subproject's column moves the task there (fazer-ai/projects#1236).
  move?: { projectId: string };
  reorder?: { ids: string[] };
}

// NOTE: The status a task dropped in a status column takes: the column's status of the task's own
// workflow, undefined when its workflow has none like it.
export function dropStatus(task: Task, to: BoardGroup): Status | undefined {
  return columnStatusFor(
    to.statuses ?? (to.status ? [to.status] : undefined),
    task.status.workflowId,
  );
}

type DropArgs = Parameters<typeof planDrop>[0];

// NOTE: the ids between where the task was and where it was dropped, itself included.
function crossedBy(args: DropArgs): string[] {
  const { task, to, isOverdue } = args;
  // NOTE: fazer-ai/projects#220, Codex r1 on #235. Today lists its overdue tasks first whatever the
  // order (`overdueFirst`), so a drop is planned against that order, not the list's: otherwise a
  // move inside one part reads as no move at all and nothing is saved. A drop across the line (a
  // task due today dragged above an overdue one, or the reverse) lands at the edge of its own part,
  // which is where the partition shows it, so what is saved is what the reader sees.
  const pinned = isOverdue !== undefined && pinsOverdue(to.groupBy);
  const order = pinned ? overdueIdsFirst(args.order, isOverdue) : args.order;
  const targetOrder = pinned
    ? overdueIdsFirst(args.targetOrder, isOverdue)
    : args.targetOrder;
  return reorderBlock(order, targetOrder, task.id);
}

// NOTE: fazer-ai/projects#1488. For a drop `planDrop` found nothing in: a reorder inside a group,
// stopped because the server does not have the dragged task, or the one it was dragged past. The card
// goes back, and the board says why.
export function stoppedByUnsaved(args: DropArgs): boolean {
  if (!args.manual || args.from?.key !== args.to.key) {
    return false;
  }
  const crossed = crossedBy(args);
  return crossed.length > 1 && crossed.some(isTemporaryId);
}

// NOTE: What dropping `task` into `to` at `targetOrder` (the group's ids after the drop) asks of the
// API. Every grouping, status included, is a single-task PATCH of the field plus a position-only
// reorder when the place changed too (round 39 review, "adapt the board to taskMutations": the
// status branch used to fold both into one `/reorder` call carrying `statusId`, which moves EVERY
// listed id to that status -- completing or reopening each one like a PATCH would -- so a task merely
// swept into the block for repositioning got its real status forced along with it, the root cause of
// the family-sweep bug class rounds 17-20 patched one lock at a time. Sending `statusId` only ever as
// a single-task PATCH removes the sweep entirely: `reorderTasks` here never carries a status, so a
// swept id can only be repositioned, never re-statused, on every branch alike). `patchFields`
// (`taskMutations.ts`) is the caller's job for the patch half; this function only shapes the plan.
// Dropping on an assignee sets that person as the ONLY assignee (the board's column is who owns it
// now); dropping on a label swaps the label it was dragged from for this one and keeps the others;
// "none" clears the field. The manual order only exists under the manual sort, and `reorder` takes
// one project at a time, so the block keeps only the tasks of the moved task's project.
export function planDrop(args: {
  task: Task;
  from: BoardGroup | null;
  to: BoardGroup;
  targetOrder: readonly string[];
  order: readonly string[];
  manual: boolean;
  projectOf: (id: string) => string | undefined;
  // NOTE: whether a listed task is overdue (`overdueOf`), for the Today group's partition.
  isOverdue?: (id: string) => boolean;
}): DropPlan | null {
  const { task, from, to, manual, projectOf } = args;
  const sameGroup = from?.key === to.key;
  // NOTE: fazer-ai/projects#1488. A task the server does not have (waiting to be sent, or refused) has no
  // place to save, and its id would have the whole reorder refused.
  const block =
    manual && !isTemporaryId(task.id)
      ? crossedBy(args).filter(
          (id) => projectOf(id) === task.projectId && !isTemporaryId(id),
        )
      : [task.id];
  const moves = block.length > 1;

  // NOTE: a reorder call here NEVER carries a `statusId` (round 39), so a swept id on any branch
  // can only be repositioned, never re-statused.
  if (sameGroup) return moves ? { reorder: { ids: block } } : null;

  // NOTE: a task's due group, Today bucket and day are its dates (and status), and its project group
  // is where it lives; none is changed by a drop (the board offers no drag between those groups).
  if (fixedGroupBy(to.groupBy)) return null;

  // NOTE: fazer-ai/projects#1236. A move goes alone: its place in the destination is the one the
  // server gives a task moved in, and a reorder names one project at a time. A task already in the
  // column's branch (a grandchild's task back in its child's column) stays where it is.
  if (to.groupBy === "subproject") {
    if (to.value === null || to.projectIds?.includes(task.projectId)) {
      return null;
    }
    return { move: { projectId: String(to.value) } };
  }

  if (to.groupBy === "status") {
    // NOTE: the column's status of the task's own workflow; a column its workflow has nothing like
    // takes no drop.
    const target = dropStatus(task, to);
    if (target === undefined) return null;
    if (target.id === task.statusId && !moves) return null;
    const patch: TaskPatch = { statusId: target.id };
    return moves ? { patch, reorder: { ids: block } } : { patch };
  }

  let patch: TaskPatch;
  if (to.groupBy === "priority") {
    patch = { priority: Number(to.value) };
  } else if (to.groupBy === "assignee") {
    patch = { assigneeIds: to.value === null ? [] : [String(to.value)] };
  } else if (to.value === null) {
    patch = { labelIds: [] };
  } else {
    patch = {
      addLabelIds: [String(to.value)],
      ...(from?.value !== null && from?.value !== undefined
        ? { removeLabelIds: [String(from.value)] }
        : {}),
    };
  }
  return moves ? { patch, reorder: { ids: block } } : { patch };
}

// NOTE: The task as it will read once the drop's writes land, for the optimistic board.
export function applyDropToTask(
  task: Task,
  to: BoardGroup,
  from: BoardGroup | null,
): Task {
  if (to.groupBy === "status") {
    const target = dropStatus(task, to);
    if (!target) return task;
    const { id, workflowId, name, category, color } = target;
    return {
      ...task,
      statusId: id,
      status: { id, workflowId, name, category, color },
    };
  }
  if (to.groupBy === "priority") return { ...task, priority: Number(to.value) };
  if (to.groupBy === "subproject") {
    return to.project && to.value !== null
      ? { ...task, projectId: String(to.value), project: to.project }
      : task;
  }
  if (fixedGroupBy(to.groupBy)) return task;
  if (to.groupBy === "assignee") {
    return { ...task, assignees: to.person ? [to.person] : [] };
  }
  if (to.value === null) return { ...task, labels: [] };
  const kept = task.labels.filter(
    (label) => label.id !== from?.value && label.id !== to.value,
  );
  return to.label ? { ...task, labels: [...kept, to.label] } : task;
}

// NOTE: The group a task created in `group` takes its fields from, when it lands in `workflowId`:
// a status column over several workflows stands for its status of that workflow, and is undefined
// (no ghost row) when it has none, since its own status would be refused there. Any other group, or
// no workflow to go by, as it is.
export function groupInWorkflow(
  group: BoardGroup | null,
  workflowId: string | undefined,
): BoardGroup | null | undefined {
  if (group?.groupBy !== "status" || !group.statuses || !workflowId) {
    return group;
  }
  const own = columnStatusFor(group.statuses, workflowId);
  return own ? { ...group, value: own.id, status: own } : undefined;
}

// NOTE: whether `task`, as the server answered a drop's PATCH, is in `group`: the answer can put it
// somewhere else than where it was dropped (a recurring task dropped in a DONE column rolls to its
// next date and stays open, docs/recurrence.md), and that is where it is (#61, Codex r2).
export function taskInGroup(task: Task, group: BoardGroup): boolean {
  switch (group.groupBy) {
    case "status":
      // NOTE: a column over several workflows holds a status of each (`statuses`), and a task of
      // another workflow than the column's own is in it on its own status.
      return group.statuses
        ? group.statuses.some((status) => status.id === task.statusId)
        : task.statusId === group.value;
    case "priority":
      return task.priority === Number(group.value);
    case "assignee":
      return group.value === null
        ? task.assignees.length === 0
        : task.assignees.some((person) => person.id === group.value);
    case "label":
      return group.value === null
        ? task.labels.length === 0
        : task.labels.some((label) => label.id === group.value);
    case "subproject":
      return group.projectIds?.includes(task.projectId) ?? false;
    default:
      return group.taskIds.includes(task.id);
  }
}

export async function reorderTasks(ids: string[], statusId?: string) {
  return unwrap(
    await api.api.v1.tasks.reorder.post(
      { ids, ...(statusId ? { statusId } : {}) },
      idempotencyHeaders(),
    ),
  ).data;
}

// NOTE: What a task created from a group starts with, so it lands in the group it was created in.
export function createFields(group: BoardGroup | null): Partial<{
  statusId: string;
  priority: number;
  assigneeIds: string[];
  labelIds: string[];
}> {
  if (!group || group.value === null) return {};
  switch (group.groupBy) {
    case "status":
      return { statusId: String(group.value) };
    case "priority":
      return { priority: Number(group.value) };
    case "assignee":
      return { assigneeIds: [String(group.value)] };
    case "label":
      return { labelIds: [String(group.value)] };
    case "due":
    case "bucket":
    case "day":
    case "project":
    case "subproject":
      return {};
  }
}
