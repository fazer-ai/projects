import { CheckCircle2, type LucideIcon, UserRoundX } from "lucide-react";
import { type ReactNode, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useParams, useSearchParams } from "react-router";
import { PersonAvatar } from "@/client/components/Avatar";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { EventTime } from "@/client/components/EventTime";
import {
  MY_TASKS_SCOPE_ICONS,
  type ScopeTab,
  ScopeTabs,
} from "@/client/components/myTasks/ScopeSwitch";
import { PageContainer } from "@/client/components/PageContainer";
import { Skeleton } from "@/client/components/Skeleton";
import { SwitchField } from "@/client/components/SwitchField";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { useMe } from "@/client/contexts/MeContext";
import { useDocumentTitle } from "@/client/hooks/useDocumentTitle";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { RowsReadAt } from "@/client/lib/commentCounts";
import {
  AGENTS_PARAM,
  fetchPersonCompleted,
  fetchPersonCounts,
  includesAgents,
  PERSON_SCOPE_BOARDS,
  PERSON_SCOPES,
  type PersonBoardScope,
  type PersonCounts,
  type PersonScope,
  personBoardLoad,
  personPath,
  personSearchFilter,
} from "@/client/lib/personPage";
import { fillsPage, parseBoardQuery } from "@/client/lib/taskBoard";
import { ApiError } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";
import {
  activeProjectFilter,
  assignedToFilter,
  todayFilter,
  UPCOMING_DEFAULT_DAYS,
  upcomingFilter,
} from "@/shared/view-filters";

// t('person.scope.today', 'Today')
// t('person.scope.upcoming', '7 days')
// t('person.scope.all', 'All')
// t('person.scope.completed', 'Completed')
// t('person.scope.todayLabel', 'Today')
// t('person.scope.upcomingLabel', 'Next 7 days')
// t('person.scope.allLabel', 'All tasks')
// t('person.scope.completedLabel', 'Completed in the last 7 days')
// NOTE: My tasks' marks for the scopes they share, and the done mark for the completed ones.
const SCOPE_ICONS: Record<PersonScope, LucideIcon> = {
  ...MY_TASKS_SCOPE_ICONS,
  completed: CheckCircle2,
};

const LABEL_KEYS: Record<PersonScope, { short: string; full: string }> = {
  today: { short: "person.scope.today", full: "person.scope.todayLabel" },
  upcoming: {
    short: "person.scope.upcoming",
    full: "person.scope.upcomingLabel",
  },
  all: { short: "person.scope.all", full: "person.scope.allLabel" },
  completed: {
    short: "person.scope.completed",
    full: "person.scope.completedLabel",
  },
};

// NOTE: each tab's number is the API's count of that list, for the reader: Today is `todayTotal`
// (overdue + today), as everywhere "Today" is counted.
function countOf(counts: PersonCounts, scope: PersonScope): number {
  if (scope === "today") return counts.todayTotal;
  return counts[scope];
}

// A person's page (fazer-ai/projects#248): what somebody is working on, as My tasks reads one's own.
// Today, Next 7 days and All are My tasks' boards over the person's tasks (the ones assigned to
// them, and to their agents when the switch is on), and Completed lists what they finished in the
// last 7 days. Every list and number is the API's, read with the reader's own access: a task in a
// project the reader cannot open is in none of them, and the page says so.
// NOTE: fazer-ai/projects#384. When a task was completed is an event, so it reads like every other
// event's time, relative with the exact time a hover, focus or tap away. The sentence is translated
// whole and cut where the time goes.
const TIME_SLOT = "\u2063";

function CompletedAt({ at }: { at: string }) {
  const { t } = useTranslation();
  const [before = "", after = ""] = t(
    "person.completed.at",
    "Completed {{when}}",
    {
      when: TIME_SLOT,
    },
  ).split(TIME_SLOT);
  return (
    <span className="whitespace-nowrap text-text-muted">
      {before}
      <EventTime at={at} />
      {after}
    </span>
  );
}

export function PersonPage({ scope }: { scope: PersonScope }) {
  const { t } = useTranslation();
  const { handle = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const meId = useMe().me?.user.id;
  const agents = includesAgents(params);
  // NOTE: every answer, a refusal included, carries the handle and the switch it was asked with.
  // `useResource` still holds the previous answer (and the previous error) on the first render
  // after either changes, and nothing but the answer itself can say whose it is: labelled with the
  // handle in the address, the previous person showed under the new URL, and stayed there when the
  // new read failed (Codex r1 on #252). So the read never rejects for an API error; it answers it.
  const summary = useLiveResource(
    async (signal) => {
      try {
        const answer = await fetchPersonCounts(handle, agents, signal);
        return { handle, agents, ok: true as const, ...answer };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return { handle, agents, ok: false as const, error };
      }
    },
    [handle, agents],
  );
  const answer =
    summary.data?.handle === handle && summary.data.agents === agents
      ? summary.data
      : undefined;
  // NOTE: the last good answer. For the same person and switch it stands in when a later reread
  // fails in passing (a live update on a bad connection, a 500, a 429 must not blank a page that
  // was fine). For the same person with the other switch it keeps the header on screen, and the
  // switch that was just pressed with the focus on it, while the lists under it wait for their own
  // answer. A 404 is not a failure in passing, it is the answer: the person changed handle or was
  // deactivated since, so what was kept of them goes and the page says not found (Codex r4 on
  // #252). A later reread that finds them again puts the page back.
  const kept = useRef<Extract<typeof answer, { ok: true }>>(undefined);
  if (answer?.ok) kept.current = answer;
  else if (answer?.error.status === 404 && kept.current?.handle === handle) {
    kept.current = undefined;
  }
  const current = answer?.ok
    ? answer
    : answer &&
        kept.current?.handle === handle &&
        kept.current.agents === agents
      ? kept.current
      : undefined;
  const shown =
    current ?? (kept.current?.handle === handle ? kept.current : undefined);
  const person = shown?.person;
  // NOTE: the read for what the address asks failed and nothing stands in for it: said where the
  // answer was awaited, with a retry, whether or not an earlier answer's header is still on screen.
  const refusal = answer && !answer.ok && !current ? answer.error : null;
  const failed =
    refusal !== null || (!answer && summary.error !== null && !summary.loading);
  const failedStatus = refusal?.status ?? summary.error?.status;
  const board = scope === "completed" ? null : PERSON_SCOPE_BOARDS[scope];
  const kanban =
    board !== null &&
    fillsPage(parseBoardQuery(params, board.defaults, board.groupBys).layout);
  const name = person ? person.name?.trim() || `@${person.handle}` : null;
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
  const scopeLabel = t(LABEL_KEYS[scope].full);
  const title = name
    ? `${name}: ${scopeLabel}`
    : t("person.page.title", "Person");
  // NOTE: the page's search (`?q=`, typed in the board's toolbar and carried from scope to scope by
  // the tabs) narrows the lists, so the numbers on the tabs and in the title are counted with it
  // too: beside a search that lists nothing they read 0, never the person's totals (the verifier
  // on #252). They are a read of their own, so typing does not touch the summary the board is
  // mounted on. While a new search's numbers are on their way the last ones stay, as the list's
  // rows do; with no answer for the search (it failed) the tabs carry no number rather than one
  // the lists do not add up to.
  const text = parseBoardQuery(
    params,
    PERSON_SCOPE_BOARDS.all.defaults,
    PERSON_SCOPE_BOARDS.all.groupBys,
  ).text;
  const searched = useLiveResource(
    async (signal) => ({
      handle,
      agents,
      text,
      counts: (
        await fetchPersonCounts(
          handle,
          agents,
          signal,
          personSearchFilter(text),
        )
      ).counts,
    }),
    [handle, agents, text],
    { enabled: text !== "" && current !== undefined },
  );
  const lastSearched = useRef<typeof searched.data>(undefined);
  if (
    searched.data?.handle === handle &&
    searched.data.agents === agents &&
    searched.data.text === text
  ) {
    lastSearched.current = searched.data;
  } else if (
    lastSearched.current &&
    (lastSearched.current.handle !== handle ||
      lastSearched.current.agents !== agents ||
      (lastSearched.current.text !== text && searched.error !== null))
  ) {
    lastSearched.current = undefined;
  }
  const counts =
    text === ""
      ? shown?.counts
      : current
        ? lastSearched.current?.counts
        : undefined;
  const count = counts ? countOf(counts, scope) : undefined;
  useDocumentTitle(count === undefined ? title : `${title} (${count})`);

  const tabs = PERSON_SCOPES.map(
    (key): ScopeTab => ({
      key,
      to: personPath(handle, key),
      icon: SCOPE_ICONS[key],
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      short: t(LABEL_KEYS[key].short),
      // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      full: t(LABEL_KEYS[key].full),
      ...(counts ? { count: countOf(counts, key) } : {}),
    }),
  );
  const scopeTabs = <ScopeTabs tabs={tabs} current={scope} />;

  const setAgents = (on: boolean) => {
    const next = new URLSearchParams(params);
    if (on) next.set(AGENTS_PARAM, "1");
    else next.delete(AGENTS_PARAM);
    setParams(next, { replace: true });
  };

  const missing = refusal?.status === 404;
  return (
    <PageContainer
      size={kanban ? "full" : "wide"}
      className={cn("flex flex-col gap-3", { "h-full min-h-0": kanban })}
    >
      <DataBoundary
        loading={!shown && !failed}
        error={failed && !shown && !missing}
        errorStatus={failedStatus}
        onRetry={() => void summary.reload()}
        isEmpty={missing}
        skeleton={<PersonSkeleton />}
        empty={
          <EmptyState
            icon={UserRoundX}
            title={t("person.page.notFound", "Person not found")}
            description={t(
              "person.page.notFoundHint",
              "Nobody active has the handle @{{handle}}.",
              { handle },
            )}
          />
        }
      >
        {person && shown && (
          <>
            <header className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex min-w-0 items-center gap-3">
                <PersonAvatar
                  name={person.name}
                  handle={person.handle}
                  kind={person.kind}
                  avatarUrl={person.avatarUrl}
                  owner={person.owner}
                  size="md"
                />
                <div className="flex min-w-0 flex-col">
                  <h1 className="truncate text-lg font-semibold text-text-primary">
                    {name}
                  </h1>
                  <p className="truncate text-xs text-text-muted">
                    {person.kind === "AGENT" && person.owner
                      ? t(
                          "person.page.agentOf",
                          "@{{handle}}, agent of {{owner}}",
                          {
                            handle: person.handle,
                            owner:
                              person.owner.name?.trim() ||
                              `@${person.owner.handle}`,
                          },
                        )
                      : `@${person.handle}`}
                  </p>
                </div>
              </div>
              {person.kind === "HUMAN" && (
                <SwitchField
                  className="ml-auto"
                  checked={agents}
                  onCheckedChange={setAgents}
                  label={t(
                    "person.page.includeAgents",
                    "Include their agents' tasks",
                  )}
                />
              )}
            </header>
            {person.id !== meId && (
              <p className="text-sm text-text-muted">
                {t(
                  "person.page.visibleOnly",
                  "The lists and the numbers show only what you can see: tasks in projects you cannot access are left out.",
                )}
              </p>
            )}
            {!current ? (
              <DataBoundary
                loading={!failed}
                error={failed}
                errorStatus={failedStatus}
                onRetry={() => void summary.reload()}
                skeleton={<Skeleton className="h-40 w-full" />}
              >
                {null}
              </DataBoundary>
            ) : scope === "completed" ? (
              <CompletedScope
                key={`${handle}:${agents}`}
                handle={handle}
                agents={agents}
                text={text}
                onClearSearch={() => {
                  const next = new URLSearchParams(params);
                  next.delete("q");
                  setParams(next, { replace: true });
                }}
                leading={scopeTabs}
              />
            ) : (
              <BoardScope
                key={`${handle}:${agents}:${scope}`}
                scope={scope}
                handle={handle}
                agents={agents}
                assigneeIds={current.assigneeIds}
                leading={scopeTabs}
              />
            )}
          </>
        )}
      </DataBoundary>
    </PageContainer>
  );
}

function PersonSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <Skeleton className="h-8 w-8 rounded-full" />
        <div className="flex flex-col gap-2">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-24" />
        </div>
      </div>
      <Skeleton className="h-8 w-72" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

// NOTE: My tasks' board with the person's routes behind it. No ghost row: a task created here would
// have to be somebody else's, in a project of the reader's choosing, and the page is for reading
// and acting on what exists. So no group is kept on screen empty either: My tasks keeps them for
// their ghost rows, and here an empty section or day would be a blank box. `personal` because every task here is open and the person's, so "Only
// mine" and "Show completed" would say nothing true. What "Save as view" stores is the search the
// scope is: open, assigned to these people, and in Today or in the next 7 days where that is it.
function BoardScope({
  scope,
  handle,
  agents,
  assigneeIds,
  leading,
}: {
  scope: PersonBoardScope;
  handle: string;
  agents: boolean;
  assigneeIds: readonly string[];
  leading: ReactNode;
}) {
  const load = useMemo(
    () => personBoardLoad(scope, handle, agents),
    [scope, handle, agents],
  );
  const idsKey = assigneeIds.join(",");
  // NOTE: the scope's own rule, as My tasks' scopes pass theirs (`todayFilter()`,
  // `upcomingFilter()`): the loader's route applies the dates either way, but "Save as view" stores
  // the board's filter and nothing else, so with only the assignees there it saved every open task
  // of the person from Today and from Next 7 days alike (Codex r1 on #252).
  const baseFilter = useMemo(() => {
    const whose = assignedToFilter(idsKey.split(","));
    if (scope === "today") return todayFilter(whose);
    if (scope === "upcoming")
      return upcomingFilter(UPCOMING_DEFAULT_DAYS, whose);
    // NOTE: All is My tasks' base with `whose` swapped: outside archived projects, like the two
    // scopes above (fazer-ai/projects#225).
    return { and: [whose, activeProjectFilter()] };
  }, [idsKey, scope]);
  const { defaults, groupBys } = PERSON_SCOPE_BOARDS[scope];
  return (
    <TaskBoard
      baseFilter={baseFilter}
      defaults={defaults}
      load={load}
      groupBys={groupBys}
      flatSections={scope === "today" ? "bucket" : undefined}
      personal
      showProject
      showReason
      leading={leading}
    />
  );
}

// NOTE: what the person finished, newest first, as the API orders it: a plain list of the same
// rows, so a task opens, reopens and moves from here as from any board. There is nothing to group,
// sort or search in a week of deliveries, so it has no toolbar of its own, only the scopes.
function CompletedScope({
  handle,
  agents,
  text,
  onClearSearch,
  leading,
}: {
  handle: string;
  agents: boolean;
  text: string;
  onClearSearch: () => void;
  leading: ReactNode;
}) {
  const { t } = useTranslation();
  const completed = useLiveResource(
    (signal) =>
      fetchPersonCompleted(handle, agents, signal, personSearchFilter(text)),
    [handle, agents, text],
  );
  const tasks = completed.data?.tasks ?? [];
  const label = t(
    "person.scope.completedLabel",
    "Completed in the last 7 days",
  );
  return (
    <TaskListProvider>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        {leading}
        {/* NOTE: this scope has no toolbar, and a search typed on another scope comes along in the
            address: it narrows this list like the others, so it is said here, with the way out. */}
        {text !== "" && (
          <p className="flex min-w-0 items-baseline gap-2 text-sm text-text-muted">
            <span className="truncate">
              {t("person.completed.searching", 'Search: "{{text}}"', { text })}
            </span>
            <button
              type="button"
              onClick={onClearSearch}
              className="shrink-0 rounded text-accent hover:underline"
            >
              {t("person.completed.clearSearch", "Clear search")}
            </button>
          </p>
        )}
      </div>
      <DataBoundary
        loading={completed.loading}
        error={completed.error !== null && !completed.data}
        errorStatus={completed.error?.status}
        onRetry={() => void completed.reload()}
        isEmpty={tasks.length === 0}
        skeleton={<Skeleton className="h-40 w-full" />}
        empty={
          <EmptyState
            icon={CheckCircle2}
            title={
              text !== ""
                ? t(
                    "person.completed.emptySearch",
                    "Nothing completed in the last 7 days matches the search",
                  )
                : t(
                    "person.completed.empty",
                    "Nothing completed in the last 7 days",
                  )
            }
          />
        }
      >
        <section aria-label={label} className="flex flex-col gap-2">
          <h2 className="flex items-baseline gap-2 text-sm font-medium text-text-secondary">
            {label}
            <span className="text-xs text-text-muted tabular-nums">
              {completed.data?.total ?? tasks.length}
            </span>
          </h2>
          <RowsReadAt value={completed.readAt}>
            <ul
              aria-label={label}
              className="relative overflow-hidden rounded-xl border border-border bg-bg-secondary"
            >
              {/* NOTE: a recurring task comes once per completion in the window (fazer-ai/projects
                #253), so the key is the delivery, and the date is that delivery's, not `doneAt`.
                Such a row is drawn done and acts on nothing (`delivered`): the task itself is open on
                its next date, and a click in a list of what is done must not complete it. */}
              {tasks.map((task) => (
                <TaskRow
                  key={`${task.id}:${task.completionId ?? "closed"}`}
                  task={task}
                  delivered={task.completionId !== null}
                  showProject
                  extra={<CompletedAt at={task.completedAt} />}
                />
              ))}
            </ul>
          </RowsReadAt>
        </section>
      </DataBoundary>
    </TaskListProvider>
  );
}
