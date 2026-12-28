import {
  ArrowRightLeft,
  Check,
  GitMerge,
  History,
  Link2,
  MessageSquare,
  Pencil,
  Plus,
  RotateCcw,
  SearchX,
  Trash2,
  X,
} from "lucide-react";
import {
  type ComponentPropsWithRef,
  createContext,
  type MutableRefObject,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { PersonAvatar } from "@/client/components/Avatar";
import { Button } from "@/client/components/Button";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { DataBoundary } from "@/client/components/DataBoundary";
import {
  blurredIntoDiscard,
  useConfirmDiscard,
} from "@/client/components/DiscardDialog";
import { EmptyState } from "@/client/components/EmptyState";
import { EventTime } from "@/client/components/EventTime";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import {
  useModalController,
  useRequestClose,
  useUnsavedChanges,
} from "@/client/components/Modal";
import { PersonCard } from "@/client/components/people/PersonCard";
import { Select } from "@/client/components/Select";
import { Skeleton } from "@/client/components/Skeleton";
import { Tabs } from "@/client/components/Tabs";
import { useToast } from "@/client/components/Toast";
import { AttachmentViewerProvider } from "@/client/components/tasks/AttachmentViewer";
import { LabelDot } from "@/client/components/tasks/LabelDot";
import {
  MergedNotice,
  useMergedRedirect,
} from "@/client/components/tasks/MergedNotice";
import {
  type MergeSource,
  MergeTaskDialog,
} from "@/client/components/tasks/MergeTaskDialog";
import { MoveTaskDialog } from "@/client/components/tasks/MoveTaskDialog";
import {
  NoAccessMark,
  NoAccessNotice,
} from "@/client/components/tasks/NoAccessNotice";
import {
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { TaskActivityFeed } from "@/client/components/tasks/TaskActivityFeed";
import { TaskAgentSessions } from "@/client/components/tasks/TaskAgentSessions";
import { TaskAttachments } from "@/client/components/tasks/TaskAttachments";
import { TaskComments } from "@/client/components/tasks/TaskComments";
import { TaskDatesField } from "@/client/components/tasks/TaskDatesField";
import { TaskFollowers } from "@/client/components/tasks/TaskFollowers";
import {
  TaskLinks,
  useLinkedTaskDraft,
  useQueuedLinks,
} from "@/client/components/tasks/TaskLinks";
import { TaskRecurrence } from "@/client/components/tasks/TaskRecurrence";
import { TaskReminders } from "@/client/components/tasks/TaskReminders";
import { TaskReview } from "@/client/components/tasks/TaskReview";
import { usePriorityLabel } from "@/client/components/tasks/TaskRow";
import {
  type FieldSave,
  type Pick,
  useFailedPicks,
  useUnsavedToast,
  useVisit,
} from "@/client/components/tasks/unsavedToasts";
import { useTaskActions } from "@/client/components/tasks/useTaskActions";
import { useMe } from "@/client/contexts/MeContext";
import { useStatuses } from "@/client/contexts/StatusesContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useAutoGrow } from "@/client/hooks/useAutoGrow";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { usePastedFiles } from "@/client/hooks/usePastedFiles";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useShortcut } from "@/client/hooks/useShortcut";
import { offerCommentsCount } from "@/client/lib/commentCounts";
import {
  clearConfirmedTasks,
  confirmedSession,
  confirmedTasks,
  confirmedVersions,
  lastShownTasks,
} from "@/client/lib/confirmedTasks";
import {
  DEEP_LINK_SECTIONS,
  revealElement,
  useDeepLink,
} from "@/client/lib/deepLink";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import {
  isQueuedResult,
  isTemporaryId,
  realIdOf,
  sameTaskId,
  useQueuedWrites,
  useRealIdOf,
} from "@/client/lib/offlineQueue";
import {
  beginTick,
  tickFailed,
  tickLanded,
  usePendingTick,
} from "@/client/lib/pendingTicks";
import { searchPeopleIn } from "@/client/lib/people";
import { occurrenceIdentity } from "@/client/lib/taskDates";
import { matchTaskPath } from "@/client/lib/taskLinks";
import {
  deleteTaskIntent,
  getTaskSnapshot,
  patchFields,
  reopenTask,
  sameOutside,
  toggleDescriptionCheckbox,
  useTaskBusy,
} from "@/client/lib/taskMutations";
import { taskReadSettled, taskReadStarted } from "@/client/lib/taskParts";
import {
  ApiError,
  ChecklistConflictError,
  copyReadStamp,
  createLabel,
  fetchLabels,
  fetchTaskRead,
  isBehindWrite,
  restoreTask,
  type Task,
  type TaskPatch,
} from "@/client/lib/tasks";
import { toastTask } from "@/client/lib/toastTitle";
import { cn, errorMessage } from "@/client/lib/utils";
import { statusesOfWorkflow } from "@/client/lib/workflows";
import { type ChecklistItem, toggleChecklistItem } from "@/shared/checklist";
import { isErasedHandle } from "@/shared/handles";
import { parseId } from "@/shared/ids";
import {
  LABEL_TITLE_MAX_LENGTH,
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";

// What the task panel shows: every field of the task, each edited in place and saved on its own
// with a partial PATCH (only what changed, with its own Idempotency-Key).

export const PRIORITIES = [0, 1, 2, 3, 4, 5] as const;

// NOTE: the comment saves of the open panel, kept by its host above the part a Discard mounts
// afresh (`TaskPanel`), so a save on its way and a later edit of the same comment stay in order.
export const CommentSaveQueues = createContext<{
  queue: MutableRefObject<Map<string, Promise<unknown>>>;
  keys: MutableRefObject<Map<string, { key: string; body: string }>>;
} | null>(null);

export function TaskPanelSkeleton() {
  const { t } = useTranslation();
  return (
    <div role="status" className="flex flex-col gap-6">
      <span className="sr-only">{t("task.panel.loading", "Loading task")}</span>
      <Skeleton className="h-7 w-3/4" />
      <div className="grid grid-cols-[8rem_1fr] gap-x-4 gap-y-3">
        {["status", "due", "assignees", "labels"].map((row) => (
          <div key={row} className="contents">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-4 w-40" />
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-11/12" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  );
}

function NotFound() {
  const { t } = useTranslation();
  return (
    <EmptyState
      icon={SearchX}
      title={t("task.panel.notFound", "Task not found")}
      description={t(
        "task.panel.notFoundDescription",
        "It may have been deleted, or the link is wrong.",
      )}
    />
  );
}

interface ShownTask {
  task: Task;
  asOf: number;
}

export function resetConfirmedTasksForTests(): void {
  clearConfirmedTasks();
}

export function TaskPanelBody({ taskId }: { taskId: string }) {
  // NOTE: a task created offline opens on its temporary id (fazer-ai/projects#434).
  const valid = parseId(taskId) !== null || isTemporaryId(taskId);
  // NOTE: fazer-ai/projects#297. The task travels with when the read that brought it started: its
  // counts are only as new as that (`taskParts.ts`). The two are one value, so whatever puts a task
  // on screen puts its own `asOf` with it, and a read `useResource` discards (a newer read, a save's
  // `setData`) moves neither (Codex r2 on #312).
  // NOTE: a live read of its own (`useLiveResource`): on a deep link (`/t/:id`) it waits for the
  // socket, at most `LIVE_WAIT_MS`, so the socket's open does not read the task a second time (the
  // verifier on #312; the boards' reads do the same since #102 and #113).
  // NOTE: what the panel shows now, and the newest version a save of it was answered with, read
  // when a reread lands.
  const shownRef = useRef<ShownTask | undefined>(undefined);
  // NOTE: per task: a save of A answered after the panel moved to B is not B's (Codex r14 on #437).
  const confirmedRef = useRef(confirmedVersions);
  const session = confirmedSession();
  // NOTE: the id each failed read asked for, temporary or the server's, by its error: a late answer the
  // screen dropped (a newer read, another task) says nothing about the one shown
  // (fazer-ai/projects#1366).
  const failedAs = useRef(new WeakMap<object, string>());
  const resource = useLiveResource<ShownTask>(
    async () => {
      const askedAs = realIdOf(taskId);
      const asOf = taskReadStarted(taskId);
      try {
        const { task, fromCopy } = await fetchTaskRead(taskId);
        // NOTE: a copy older than the task on screen (a save answered, then the reread found no
        // connection) does not take back what the server confirmed (Codex r12 on #437).
        const shown = shownRef.current;
        const confirmed = confirmedRef.current.get(task.id);
        const newest =
          confirmed !== undefined && confirmed > (shown?.task.updatedAt ?? "")
            ? confirmed
            : shown?.task.updatedAt;
        // NOTE: a task from the copy yields to the newest of what this tab confirmed: the task on
        // screen (Codex r12 on #437), what a save left it as, kept past the panel (Codex r28 and r30
        // on #437), and the shared snapshot any write that answered with the whole task leaves
        // (Complete, a recurrence roll, a board's edit, Codex r40 on #437). Weighed all at once, by
        // version, so a reread never trades a newer one for an older one (Codex r44 and r45 on #437).
        const saved = confirmedTasks.get(task.id);
        const shared = getTaskSnapshot(task.id);
        const candidates: { version: string; pick: () => ShownTask }[] = [];
        // NOTE: the shared snapshot first, so it wins a tie: it is the whole task a write answered
        // with, where a merged save holds only its own fields (Codex r47 on #437).
        if (shared)
          candidates.push({
            version: shared.updatedAt,
            pick: () => ({ task: shared, asOf }),
          });
        if (shown && shown.task.id === task.id)
          candidates.push({
            // NOTE: a merged save does not carry its version; with no saved task to stand for it,
            // the version the save was answered with does.
            version: saved
              ? shown.task.updatedAt
              : (newest ?? shown.task.updatedAt),
            pick: () => shown,
          });
        if (saved && confirmed !== undefined)
          candidates.push({
            version: confirmed,
            pick: () => ({ task: saved, asOf }),
          });
        if (fromCopy) {
          // NOTE: a copy read before a write this tab saw confirmed loses a tie too: a recurrence
          // write leaves the task's version as it was (Codex r51 on #437).
          const behind = isBehindWrite(task);
          let best: (typeof candidates)[number] | undefined;
          for (const candidate of candidates)
            if (
              (candidate.version > task.updatedAt ||
                (behind && candidate.version === task.updatedAt)) &&
              (!best || candidate.version > best.version)
            )
              best = candidate;
          if (best) {
            taskReadSettled(taskId, asOf, false);
            return best.pick();
          }
        }
        if (
          !fromCopy &&
          !(confirmed !== undefined && confirmed > task.updatedAt)
        ) {
          confirmedTasks.delete(task.id);
          confirmedRef.current.delete(task.id);
        }
        // NOTE: a task from the offline copy is not a current read of its counts (Codex r7 on #437).
        taskReadSettled(taskId, asOf, !fromCopy);
        // NOTE: a count from the copy is not offered as a fresh one (Codex r11 on #437).
        if (!fromCopy) offerCommentsCount(taskId, task.commentsCount, asOf);
        return { task, asOf };
      } catch (error) {
        if (error instanceof ApiError) failedAs.current.set(error, askedAs);
        // NOTE: a failure voids the zeros, and the sections then read their parts, each once a 429's
        // hold is over (`useAfterHold`, Codex r5 on #312).
        taskReadSettled(taskId, asOf, false);
        throw error;
      }
    },
    [taskId],
    { enabled: valid, parts: { detailOf: taskId } },
  );
  shownRef.current = resource.data;
  if (resource.data)
    lastShownTasks.set(resource.data.task.id, resource.data.task);
  // NOTE: another tab, a teammate or an agent may change the task while it is open; the fields
  // follow (the live read is reread on every round), and a draft being typed is kept (the editors
  // hold their own state).
  // NOTE: a ref, not a closed-over value: `TaskDetail`'s `save` starts its PATCH under whichever
  // `taskId` was current at that render, and its `onSaved` callback below is captured in that SAME
  // closure, so reading the `taskId` PROP directly here would still see the id from THEN, not from
  // now, once the response arrives after the panel has switched tasks. A ref updated on every render
  // is read at call time instead (measured: without the ref, a stale response for A still passed
  // `saved.id === taskId` because `taskId` inside the closure was itself frozen at "A" — the mutation
  // battery's own m69 caught this, round 2 review).
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;

  const redirecting = useMergedRedirect(
    taskId,
    resource.data?.task.id === taskId ? resource.data.task.mergedInto : null,
    // NOTE: a task from the offline copy is as old as the read the copy kept (fazer-ai/projects#1415).
    copyReadStamp(resource.data?.task) ?? resource.data?.asOf,
  );
  // NOTE: fazer-ai/projects#1241. A task found merged on its first read shows the skeleton until the
  // redirect lands. One already on screen stays mounted: a draft in it is the discard guard's to ask
  // about, and unmounting would drop it first.
  const shownUnmerged = useRef<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  if (resource.data?.task.id === taskId && !redirecting)
    shownUnmerged.current = taskId;

  // NOTE: Codex r3 on #1359. A task created offline whose create the server refused reads as not found
  // from then on. While that create is kept in the queue, to be tried again or discarded, the panel
  // stays, and so does what was being written in it. Sent again and accepted, the create leaves the
  // queue before the task is read under its number: until then the 404 is the temporary id's.
  const createKept = useQueuedWrites().some(
    (write) => write.kind === "create" && write.taskId === taskId,
  );
  const realId = useRealIdOf(taskId);
  const notFoundYet =
    createKept ||
    (resource.error !== null &&
      failedAs.current.get(resource.error) !== realId);
  const missing =
    resource.error?.status === 404 && !(notFoundYet && resource.data);

  if (!valid || missing) return <NotFound />;
  if (redirecting && shownUnmerged.current !== taskId)
    return <TaskPanelSkeleton />;
  return (
    <>
      <MergedNotice
        taskId={taskId}
        loaded={!resource.loading && resource.data?.task.id === taskId}
        onUndoing={setUndoing}
      />
      <DataBoundary
        loading={resource.loading}
        error={!!resource.error && !resource.data}
        errorStatus={resource.error?.status}
        onRetry={() => void resource.reload()}
        skeleton={<TaskPanelSkeleton />}
      >
        {/* NOTE: fazer-ai/projects#1241. While the undo is in flight the task cannot be edited: it is
          about to leave for the task the undo brings back, and a draft begun now would go with it. */}
        {resource.data && (
          <div inert={undoing} aria-busy={undoing} className="contents">
            <TaskDetail
              task={resource.data.task}
              countsAsOf={resource.data.asOf}
              // NOTE: `TaskDetail` is not remounted per task (this panel keeps the same instance across
              // `/t/:id` changes), so a save started against A can still be in flight after the panel has
              // switched to B. `resource`'s own `seq` guard only protects reads (`reload`); `setData` is a
              // direct write with no notion of which task it is for, so it would otherwise splice A's
              // response into B's fields. The response itself carries the truth: only apply it while it is
              // still the task this instance shows (round 2 review).
              //
              // NOTE: `merge` (not the response itself) is what `TaskDetail` hands up, because it already
              // decided WHICH keys of that response are still current for their own field (round 19
              // review, see `mergeKeys`/`FIELD_KEYS` below); resolving it against the LATEST `resource.data`
              // here, through `setData`'s own functional form, is what keeps a field this write never
              // touched from being clobbered by whatever `resource.data` looked like back when this
              // write's closure captured it (a live reread, or another field's OWN more recent save,
              // could both have moved it since).
              //
              // NOTE: a merged task keeps the `asOf` it had. A save's answer brings at most the completions
              // count (`COMPLETION_KEYS`) and leaves the others as they were read, so the older stamp is
              // the one true of every count; and the write that brought it marked the part changed
              // (`changingPart`), so its own count is not trusted alone either way.
              onSaved={(responseId, merge, version, queued) => {
                // NOTE: a save answered for an earlier session lays nothing (Codex r48 on #437).
                if (session !== confirmedSession()) return;
                const confirmed = confirmedRef.current.get(responseId);
                if (
                  !queued &&
                  version &&
                  !(confirmed !== undefined && confirmed >= version)
                )
                  confirmedRef.current.set(responseId, version);
                // NOTE: at once, not at the next render: the save's reread starts before it.
                const shown = shownRef.current;
                if (shown && responseId === taskIdRef.current)
                  shownRef.current = {
                    task: merge(shown.task),
                    asOf: shown.asOf,
                  };
                const left =
                  confirmedTasks.get(responseId) ??
                  lastShownTasks.get(responseId);
                const base =
                  shown && shown.task.id === responseId
                    ? shownRef.current?.task
                    : left && merge(left);
                // NOTE: a write the queue kept is not a save the server confirmed: it shows, and is not
                // held over a later read, which shows it while it waits (Codex r78 on #438).
                if (base && !queued) confirmedTasks.set(responseId, base);
                resource.setData((current) =>
                  current && sameTaskId(responseId, taskIdRef.current)
                    ? { task: merge(current.task), asOf: current.asOf }
                    : current,
                );
              }}
            />
          </div>
        )}
      </DataBoundary>
    </>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <>
      {htmlFor ? (
        <label htmlFor={htmlFor} className="pt-1.5 text-sm text-text-secondary">
          {label}
        </label>
      ) : (
        <span className="pt-1.5 text-sm text-text-secondary">{label}</span>
      )}
      <div className="min-w-0">{children}</div>
    </>
  );
}

// NOTE: a PATCH of `statusId` moving a task into or out of DONE goes through the same completion
// service path as `complete()`/`reopen()` (docs/recurrence.md: "every way into DONE... rolls a
// recurring task through one service path"), so its response carries the same completion fields a
// roll or an undo can move (`doneAt`, `recurrence`, the rolled dates, `updatedAt`). `status` and
// `completion` share this exact list so a status-change response is trusted for all of them, not
// just `statusId`/`status` themselves; discarding the rest let a status change into DONE roll a
// recurring task's dates on the server while the panel kept showing the old ones (round 20 review).
const COMPLETION_KEYS = [
  "completionsCount",
  // NOTE: Codex r22 on #392. Whether an approval closed the task moves with its completion.
  "lastApproval",
  "doneAt",
  "doneById",
  "statusId",
  "status",
  "startAt",
  "dueAt",
  "allDay",
  "recurrence",
  "updatedAt",
  // NOTE: the description travels with `updatedAt` (Codex r14 on #459): a pending tick's override is
  // weighed against the revision the panel holds, so a revision moved without its description would
  // read as newer than the tick and show the description from before it.
  "description",
  "descriptionFormat",
  "descriptionText",
  "mentionUserIds",
] as const satisfies readonly (keyof Task)[];

// NOTE: what `mergeKeys` never takes from an answer older than the task held.
const REVISION_KEYS: ReadonlySet<keyof Task> = new Set<keyof Task>([
  "updatedAt",
  "description",
  "descriptionFormat",
  "descriptionText",
  "mentionUserIds",
]);

// NOTE: which `Task` keys a `save()`/`toggleDone()` call for a given field actually owns, so a
// stale response only ever gets to overwrite the keys IT touched, never the whole object (round 19
// review; round 25 replaced the per-key sequence tracking with a single per-task write queue, see
// `mergeKeys` below).
const FIELD_KEYS = {
  title: ["title"],
  // NOTE: `updatedAt` moves with the description (Codex r12 on #459): a pending tick's override is
  // weighed against it (`usePendingTick`), so an edit saved after a tick must carry its own revision
  // or the older tick would keep showing over it.
  description: [
    "description",
    "descriptionFormat",
    "descriptionText",
    "mentionUserIds",
    "updatedAt",
  ],
  status: COMPLETION_KEYS,
  priority: ["priority"],
  dates: ["startAt", "dueAt", "allDay"],
  assignees: ["assignees"],
  labels: ["labels"],
  completion: COMPLETION_KEYS,
} as const satisfies Record<string, readonly (keyof Task)[]>;
type FieldGroup = keyof typeof FIELD_KEYS;

function TaskDetail({
  task,
  countsAsOf,
  onSaved,
}: {
  task: Task;
  countsAsOf: number | undefined;
  // NOTE: `responseId` is the id the RESPONSE itself carries (not `task.id`, which `TaskDetail` is
  // not remounted per task and so still closes over whatever id it was called under): the outer
  // panel is what knows whether that response still belongs to the task currently shown, and only
  // it can refuse a stale one from a task the panel has since left (round 2 review, unchanged by
  // the round 19 per-field merge below).
  // NOTE: `version`, the `updatedAt` the save's answer carried: the panel remembers the newest
  // version the server confirmed, which the merged fields alone do not carry (Codex r13 on #437).
  onSaved: (
    responseId: string,
    merge: (current: Task) => Task,
    version?: string,
    // NOTE: the write was kept by the offline queue, not saved yet.
    queued?: boolean,
  ) => void;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { showToast } = useToast();
  const { invalidate } = useTasksLive();
  const actions = useTaskActions();
  const requestClose = useRequestClose();
  const navigate = useNavigate();
  const move = useModalController<Task>();
  const mergeInto = useModalController<MergeSource>();
  const realId = useRealIdOf(task.id);
  const confirm = useModalController<ConfirmPayload>();
  const priorityLabel = usePriorityLabel();
  const statuses = useStatuses();
  // NOTE: the statuses this task can take: its workflow's, which is its project's.
  const ownStatuses = useMemo(
    () => statusesOfWorkflow(statuses.data ?? [], task.status.workflowId),
    [statuses.data, task.status.workflowId],
  );
  const statusId = useId();
  const priorityId = useId();
  // NOTE: every write below (title, description, status, priority, dates, assignees, labels,
  // complete, reopen) goes through `taskMutations.ts`, the SINGLE client-side path for a task write
  // (round 31 review, team decision): this component no longer holds a queue, a completion lock or
  // an idempotency key of its own, since a per-instance copy of any of those could serialize this
  // PANEL's writes against itself but never against the SAME task's still-visible row (rounds 25-30
  // closed one shape of that gap at a time, each still leaving room for the next caller to
  // reintroduce its own copy). `busy` is read from the module too (`useTaskBusy`), so the panel
  // shows busy for ANY write to this task, including one the row issued.
  const busy = useTaskBusy(task.id);
  const [tab, setTab] = useState("comments");
  // NOTE: TaskDetail is not remounted per task (TaskPanelHost keeps the same instance across `/t/:id`
  // changes), so the comment composer's draft is lifted here rather than left inside <TaskComments>:
  // switching the Links or Activity tab unmounts it, and a draft that lived only in its own state
  // would go with it. Reset on a task switch, the same render-phase pattern TaskPanelHost uses for
  // `shownId`.
  const [commentsTaskId, setCommentsTaskId] = useState(task.id);
  const [newCommentDraft, setNewCommentDraft] = useState("");
  // NOTE: lifted alongside the drafts, for the same reason: a submission still in flight when the
  // user switches to Links or Activity must not lose its lock, or the same draft can be posted
  // again (with a fresh idempotency key) once the tab-switch remount's fresh, local `posting` lets
  // the composer look enabled again (round 5 review).
  const [postingComment, setPostingComment] = useState(false);
  // NOTE: lifted for the same reason `draft`/`posting` are: a retry of the SAME draft after a
  // response that never arrived must reuse its key, and that key has to survive the same
  // tab-switch-and-back remount the draft already survives, or a component-local `useRef` dies
  // with it and the retry mints a fresh key anyway (round 19 review, a gap in round 18's own fix).
  const [pendingCommentKey, setPendingCommentKey] = useState<
    { key: string; body: string } | undefined
  >(undefined);
  // NOTE: lifted for the same reason `pendingCommentKey` is: a comment edit's own save-queue
  // (`TaskComments`' `dispatchEdit`) needs to survive the SAME tab-switch remount, or a second edit
  // issued after that remount is dispatched with no memory of the first one still in flight,
  // reaching the server out of order (round 21 review).
  // NOTE: and it outlives a Discard too, which mounts this body afresh (Codex r17 on #392): a save
  // still on its way is not a draft, so the panel keeps its queues (`CommentSaveQueues`).
  const kept = useContext(CommentSaveQueues);
  const ownEditQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const commentEditQueueRef = kept?.queue ?? ownEditQueueRef;
  // NOTE: lifted for the same reason `commentEditQueueRef` is: an edit's retry-key retention
  // (round 36 review, finding 1 -- `editComment` used to mint a fresh key on every save, unlike
  // every other retriable write) needs to survive the same tab-switch remount.
  const ownEditKeysRef = useRef<Map<string, { key: string; body: string }>>(
    new Map(),
  );
  const commentEditKeysRef = kept?.keys ?? ownEditKeysRef;
  const [editingCommentDrafts, setEditingCommentDrafts] = useState<
    Record<string, string>
  >({});
  // NOTE: `<TaskComments>` unmounts on every tab switch (only its lifted state above survives), so
  // its own `useUnsavedChanges` calls unmount with it and stop protecting a draft the moment the
  // user leaves the Comments tab. Reporting dirtiness up here, from the lifted state, is what keeps
  // it registered regardless of which tab is showing (round 2 review). A comment being edited is
  // dirty only once its text diverges from what editing started with, mirroring `<CommentItem>`'s own
  // `editing && draft !== comment.body`; the original is captured the first time each id appears
  // here, since this component has no access to the comment list `<TaskComments>` fetches.
  const editingCommentOriginalsRef = useRef<Record<string, string>>({});
  // NOTE: a functional update, resolved against the CURRENT map (via `setEditingCommentDrafts`'s
  // own functional form), not the `editingCommentDrafts` this render closed over: two comments
  // saving at different speeds must not have the slower one's resolution overwrite the faster one's
  // still-open edit with a stale snapshot of the whole map (round 5 review).
  const updateEditingCommentDrafts = (
    next:
      | Record<string, string>
      | ((current: Record<string, string>) => Record<string, string>),
  ) => {
    setEditingCommentDrafts((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      const originals = editingCommentOriginalsRef.current;
      // NOTE: Codex r2 on #488. A reply draft moved to its root's server id (fazer-ai/projects#458)
      // keeps the original it had, so its unsent text still counts as unsaved.
      const left = Object.keys(current).filter((id) => !(id in resolved));
      for (const id of Object.keys(resolved)) {
        const value = resolved[id];
        if (value !== undefined && !(id in current)) {
          const from = left.find(
            (old) =>
              old.startsWith("reply:") &&
              id.startsWith("reply:") &&
              current[old] === value &&
              old in originals,
          );
          originals[id] =
            from === undefined ? value : (originals[from] as string);
        }
      }
      for (const id of Object.keys(originals)) {
        if (!(id in resolved)) delete originals[id];
      }
      return resolved;
    });
  };
  if (task.id !== commentsTaskId) {
    setCommentsTaskId(task.id);
    // NOTE: a task created offline getting the server's id is the same task (Codex r10 on #438).
    if (!sameTaskId(task.id, commentsTaskId)) {
      setNewCommentDraft("");
      setPostingComment(false);
      setPendingCommentKey(undefined);
      setEditingCommentDrafts({});
      editingCommentOriginalsRef.current = {};
    }
  }
  // NOTE: the description editor keeps its key when a task created offline gets the server's id, so
  // its unsaved text and its guard stay (Codex r100 on #438).
  const [descriptionKey, setDescriptionKey] = useState(task.id);
  if (!sameTaskId(task.id, descriptionKey)) setDescriptionKey(task.id);
  useUnsavedChanges(
    newCommentDraft.trim() !== "" ||
      Object.entries(editingCommentDrafts).some(
        ([id, v]) => v !== editingCommentOriginalsRef.current[id],
      ),
  );

  // NOTE: merges only the keys `field` owns from `response` onto the current state, never the
  // whole response. Since `enqueue` guarantees only ONE write is ever in flight for this task, a
  // response is always merged in exactly the order it was issued, so there is no need for round
  // 19's per-key sequence-number tracking anymore: nothing else could have landed out of order.
  // The keys still matter because a live WebSocket reread can update OTHER fields between two of
  // this task's own writes, and those must not be clobbered by a response that never touched them.
  const mergeKeys = (
    current: Task,
    response: Task,
    keys: readonly (keyof Task)[],
  ): Task => {
    const merged = { ...current };
    // NOTE: fazer-ai/projects#454 (Codex r13 to r15 on #459). The description and the revision it
    // belongs to are never taken from an answer older than the task this panel holds: a reread can
    // bring someone else's newer edit while a write of this tab is still out, and a pending tick's
    // override is weighed against that revision (`usePendingTick`).
    const older =
      Date.parse(response.updatedAt) < Date.parse(current.updatedAt);
    for (const key of keys) {
      if (key === "updatedAt") continue;
      if (older && REVISION_KEYS.has(key)) continue;
      (merged as Record<string, unknown>)[key] = (
        response as unknown as Record<string, unknown>
      )[key];
    }
    // NOTE: the answer's version only when the rest of it is what the panel shows: one that carries
    // someone else's change to a field not merged here is not a version this panel showed, and an
    // edit made on it would overwrite that change (Codex r37 on #438).
    // NOTE: and never an older one (#459).
    if (!older && sameOutside(current, response, keys))
      merged.updatedAt = response.updatedAt;
    return merged;
  };

  const send = async (patch: TaskPatch, field: FieldGroup): Promise<void> => {
    const response = await patchFields(
      task.id,
      patch,
      undefined,
      task.updatedAt,
    );
    onSaved(
      response.id,
      (current) => mergeKeys(current, response, FIELD_KEYS[field]),
      response.updatedAt,
      isQueuedResult(response),
    );
    void invalidate();
  };

  const toldUpdateFailed = (err: unknown) =>
    showToast(
      errorMessage(
        t,
        err,
        t("task.actions.updateFailed", "Could not update the task"),
      ),
      "error",
    );

  const save = async (
    patch: TaskPatch,
    field: FieldGroup,
  ): Promise<boolean> => {
    try {
      await send(patch, field);
      return true;
    } catch (err) {
      toldUpdateFailed(err);
      return false;
    }
  };

  // NOTE: fazer-ai/projects#1366. A save whose failure its field tells, with a way to try again
  // (unsavedToasts.ts). A plain toast is for a text whose field is gone by then: it was dropped.
  const visit = useVisit(task.id);
  const saveTyped = async (
    patch: TaskPatch,
    field: FieldGroup,
  ): Promise<FieldSave> => {
    const here = visit();
    try {
      await send(patch, field);
      return { saved: true };
    } catch (err) {
      if (here()) return { saved: false, why: errorMessage(t, err, "") };
      toldUpdateFailed(err);
      return { saved: false, why: null };
    }
  };
  // NOTE: a pick is sent again on the task it was made on, whatever the panel shows by then: as it is now
  // while that task is still the one shown, or as it was last seen.
  const latest = useRef({ task, send });
  latest.current = { task, send };
  const current = () =>
    sameTaskId(latest.current.task.id, task.id)
      ? latest.current
      : { task, send };
  const savePicked = async (
    patch: TaskPatch,
    field: FieldGroup,
  ): Promise<FieldSave> => {
    try {
      await current().send(patch, field);
      return { saved: true };
    } catch (err) {
      return { saved: false, why: errorMessage(t, err, "") };
    }
  };
  const pickStatus = useFailedPicks(
    task,
    "status",
    (pick) => pick.value === task.statusId,
  );
  const pickPriority = useFailedPicks(
    task,
    "priority",
    (pick) => pick.value === String(task.priority),
  );

  // NOTE: neither branch checks a completion lock anymore (round 35, team decision -- see
  // decisions[]): the server is what decides whether a reopen is eligible (a completion still on
  // record, with the dates the roll gave it) and whether a completion is a genuine new one or a
  // no-op replay of one already recorded (`docs/recurrence.md`: the recurrence rule's own
  // `rollSeq`). Reopening ineligible answers 422, which lands in the catch
  // below with the server's own message, same as any other failed write; `invalidate()` there
  // rereads so this panel picks up whatever changed since the completion it tried to undo.
  const toggleDone = async () => {
    try {
      if (task.doneAt) {
        const response = await reopenTask(task.id);
        onSaved(
          response.id,
          (current) => mergeKeys(current, response, FIELD_KEYS.completion),
          response.updatedAt,
          isQueuedResult(response),
        );
        void invalidate();
      } else {
        await actions.complete(task);
      }
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.actions.updateFailed", "Could not update the task"),
        ),
        "error",
      );
      void invalidate();
    }
  };

  // NOTE: fazer-ai/projects#272. A status change goes through `actions.changeStatus`, which makes a
  // move into DONE the same completion the checkbox makes (toast, Undo, reread); the answer is
  // merged here like any field's.
  const changeStatus = async (statusId: string) => {
    const status = statuses.data?.find((item) => item.id === statusId);
    const occurrence = occurrenceIdentity(task);
    await pickStatus(
      [
        {
          key: "status",
          value: statusId,
          what: t("task.unsaved.status", "Status not saved: {{value}}.", {
            value: status?.name ?? "",
          }),
        },
      ],
      async () => {
        let failure: FieldSave = { saved: true };
        await actions.changeStatus(
          current().task,
          { id: statusId, category: status?.category ?? "" },
          (response) =>
            onSaved(
              response.id,
              (current) => mergeKeys(current, response, FIELD_KEYS.status),
              response.updatedAt,
              isQueuedResult(response),
            ),
          (err) => {
            failure = { saved: false, why: errorMessage(t, err, "") };
          },
          // NOTE: the one it was picked on: a retry never completes the next date of a repeating task.
          occurrence,
        );
        return failure;
      },
    );
  };
  const changePriority = (priority: number) =>
    pickPriority(
      [
        {
          key: "priority",
          value: String(priority),
          what: t("task.unsaved.priority", "Priority not saved: {{value}}.", {
            value:
              priority === 0
                ? t("task.priority.none", "No priority")
                : priorityLabel(priority),
          }),
        },
      ],
      () => savePicked({ priority }, "priority"),
    );

  const remove = () =>
    confirm.open({
      title: t("task.delete.title", "Delete this task?"),
      message: t(
        "task.delete.message",
        '"{{title}}" goes to the trash, with its comments and links.',
        { title: task.title },
      ),
      confirmLabel: t("task.delete.confirm", "Delete"),
      danger: true,
      onConfirm: async () => {
        try {
          await deleteTaskIntent(task.id);
        } catch (err) {
          showToast(
            errorMessage(
              t,
              err,
              t("task.delete.failed", "Could not delete the task"),
            ),
            "error",
          );
          throw err;
        }
        // NOTE: fazer-ai/projects#387. Undo brings the task back from the trash, whole.
        const deletedId = task.id;
        showToast(
          t("task.delete.done", "Deleted {{task}}", {
            task: toastTask(task),
          }),
          "success",
          {
            stack: true,
            action: {
              label: t("common.undo", "Undo"),
              onClick: () =>
                void restoreTask(deletedId).then(
                  () => {
                    showToast(
                      t("task.delete.restored", "Task restored"),
                      "success",
                    );
                    void invalidate();
                  },
                  (err: unknown) =>
                    showToast(
                      errorMessage(
                        t,
                        err,
                        t("task.actions.undoFailed", "Could not undo"),
                      ),
                      "error",
                    ),
                ),
            },
          },
        );
        void invalidate();
        requestClose();
      },
    });

  // NOTE: fazer-ai/projects#340. The place the address points at (`#c-<id>`, `#descricao`,
  // `#revisao`), answered once per navigation (`useDeepLink`) and only by the task it names: this
  // component outlives a switch between tasks, and the old one stays on screen until the new one is
  // read. A comment is the thread's to find (it may be pages away, `TaskComments`); the description
  // and the review block are on screen already. What is not there opens at the top with a notice.
  const { me, meSettled = true } = useMe();
  const detailRef = useRef<HTMLDivElement>(null);
  // NOTE: fazer-ai/projects#1242. `s` anywhere in the panel opens the Links tab on a new subtask's
  // row. `n` is the quick capture's and `c`/`p` a row's; this one is scoped to the panel, so it
  // never answers outside it.
  const [subtaskRequested, setSubtaskRequested] = useState(false);
  useShortcut(
    "s",
    (event) => {
      event.preventDefault();
      setTab("links");
      setSubtaskRequested(true);
    },
    { scope: detailRef },
  );
  const onSubtaskStarted = useCallback(() => setSubtaskRequested(false), []);
  // NOTE: the Links section's creation row, kept here like the comment draft: the section unmounts
  // on every tab switch (fazer-ai/projects#1242, Codex r1).
  const linkedTaskDraft = useLinkedTaskDraft(task.id);
  const queuedLinks = useQueuedLinks(task.id);
  const { request: deepLink, resolve: resolveDeepLink } = useDeepLink();
  // NOTE: compared as ids, not as text: `/t/001` is task 1 (Codex r1 on #356).
  const linkPath = deepLink ? matchTaskPath(deepLink.pathname) : null;
  const linkId = linkPath === null ? null : parseId(linkPath);
  const linkHere =
    deepLink && linkId !== null && linkId === parseId(task.id)
      ? deepLink
      : null;
  const linkKey = linkHere?.key;
  const linkKind = linkHere ? (linkHere.target?.kind ?? "invalid") : undefined;
  const myHandle = me?.user.handle;
  // NOTE: a link whose place is gone opens at the top, as the notice says, even on a panel already
  // scrolled down (Codex r12 on #356).
  const toPanelTop = useCallback(() => {
    const detail = detailRef.current;
    if (!detail) return;
    detail.scrollIntoView({ block: "start" });
    // NOTE: the holdout verifier on #356. The panel's scroller pads its content, so bringing the
    // body into view still left it 16 px down; the top is the scroller's own 0, where the panel
    // opens without a fragment.
    for (let node = detail.parentElement; node; node = node.parentElement) {
      if (node.scrollHeight > node.clientHeight) {
        node.scrollTop = 0;
        break;
      }
    }
  }, []);
  useEffect(() => {
    if (linkKey === undefined || linkKind === undefined) return;
    if (linkKind === "comment") {
      setTab("comments");
      return;
    }
    if (linkKind === "comments") {
      setTab("comments");
      resolveDeepLink(linkKey);
      return;
    }
    if (linkKind === "invalid") {
      resolveDeepLink(linkKey);
      toPanelTop();
      showToast(
        t("deepLink.notFound", "That link points to nothing here."),
        "info",
      );
      return;
    }
    // NOTE: the description lands on the reader's own mention, so it waits for who the reader is: on
    // a cold link the task can arrive before `/me`, and resolving then left the mention unreached
    // (Codex r9 on #356).
    if (linkKind === "description" && myHandle === undefined && !meSettled) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      resolveDeepLink(linkKey);
      const section = detailRef.current?.querySelector<HTMLElement>(
        DEEP_LINK_SECTIONS[linkKind],
      );
      // NOTE: an approved, canceled or stalled request lands on the review block like any other review
      // event (the table in fazer-ai/projects#340; the holdout verifier on #356): on an open task that
      // block is there, with "Request review" once the request ended, and a task closed by an
      // approval keeps who approved it there. Only a task with no block (closed some other way)
      // opens at the top with the notice.
      if (!section) {
        toPanelTop();
        showToast(
          t("deepLink.reviewGone", "This task has no review request now."),
          "info",
        );
        return;
      }
      // NOTE: a mention in the description lands on the reader's own mention when it is there.
      const mention =
        linkKind === "description" && myHandle
          ? [...section.querySelectorAll<HTMLElement>("[data-mention]")].find(
              (node) =>
                node.dataset.mention?.toLowerCase() === myHandle.toLowerCase(),
            )
          : undefined;
      revealElement(mention ?? section);
    });
    return () => cancelAnimationFrame(frame);
  }, [
    linkKey,
    linkKind,
    meSettled,
    myHandle,
    resolveDeepLink,
    showToast,
    t,
    toPanelTop,
  ]);
  const commentReveal =
    linkHere?.target?.kind === "comment"
      ? { key: linkHere.key, commentId: linkHere.target.commentId }
      : null;
  const onCommentRevealed = (key: string, found: boolean | null) => {
    resolveDeepLink(key);
    if (found === false) {
      toPanelTop();
      showToast(t("deepLink.commentGone", "That comment was removed."), "info");
    }
  };

  return (
    // NOTE: the viewer of the task's files (fazer-ai/projects#268), opened from the attachments section
    // and from the images of the description and the comments.
    <AttachmentViewerProvider>
      {/* NOTE: which task the panel finished loading, for the layout check to wait on instead of a
          fixed ceiling per open (fazer-ai/projects#316). */}
      {/* NOTE: fazer-ai/projects#1410. Two columns by the room this body has, not by a prop: expanded on
          a wide window gives it, the side panel never does. One DOM for both, so nothing typed is
          remounted by the switch. */}
      <div className="@container">
        <div
          ref={detailRef}
          className="mx-auto flex max-w-[100rem] flex-col gap-6 @6xl:grid @6xl:grid-cols-[minmax(0,1fr)_24rem] @6xl:grid-rows-[auto_1fr] @6xl:gap-x-8"
          data-task-loaded={task.id}
        >
          <div className="flex min-w-0 flex-col gap-6">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-start gap-3">
                <TitleField
                  task={task}
                  onSave={(title) => saveTyped({ title }, "title")}
                />
              </div>
              <CreatedLine task={task} />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant={task.doneAt ? "secondary" : "primary"}
                loading={busy}
                onClick={() => void toggleDone()}
              >
                {task.doneAt ? (
                  <>
                    <RotateCcw className="h-4 w-4" aria-hidden="true" />
                    {t("task.panel.reopen", "Reopen")}
                  </>
                ) : (
                  <>
                    <Check className="h-4 w-4" aria-hidden="true" />
                    {t("task.panel.complete", "Complete")}
                  </>
                )}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => move.open(task)}
              >
                <ArrowRightLeft className="h-4 w-4" aria-hidden="true" />
                {t("task.row.move", "Move to…")}
              </Button>
              {/* NOTE: fazer-ai/projects#1361. A merge goes by the tasks' numbers, and this one has none
              until it reaches the server. */}
              {!isTemporaryId(realId) && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    mergeInto.open({
                      id: realId,
                      title: task.title,
                    })
                  }
                >
                  <GitMerge className="h-4 w-4" aria-hidden="true" />
                  {t("task.panel.mergeInto", "Merge into…")}
                </Button>
              )}
              <Button size="sm" variant="danger" onClick={remove}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {t("task.delete.confirm", "Delete")}
              </Button>
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-6 @6xl:col-start-2 @6xl:row-span-2 @6xl:row-start-1 @6xl:border-l @6xl:border-border @6xl:pl-8">
            <div className="grid grid-cols-[7.5rem_1fr] items-start gap-x-4 gap-y-3">
              <Field label={t("task.fields.project", "Project")}>
                {/* NOTE: react-router's own navigation never runs through the modal's discard guard (it
              has no route awareness), so an in-app click here would otherwise unmount an unsaved
              edit (description, recurrence, a comment draft) with no confirmation, even though the
              panel reports it dirty for every other exit. Same funnel as TaskLinks.tsx's own linked
              task and MarkdownView.tsx's internal links: guard the ordinary click, but let a
              modified one (new tab, new window) through untouched (round 4 review). */}
                <Link
                  to={`/p/${task.project.id}`}
                  onClick={(event) => {
                    if (
                      event.defaultPrevented ||
                      event.button !== 0 ||
                      event.metaKey ||
                      event.ctrlKey ||
                      event.shiftKey ||
                      event.altKey
                    ) {
                      return;
                    }
                    event.preventDefault();
                    requestClose(() => navigate(`/p/${task.project.id}`));
                  }}
                  className="inline-block pt-1.5 text-sm text-text-primary hover:underline"
                >
                  {projectTitle(task.project)}
                </Link>
              </Field>
              <Field
                label={t("task.fields.status", "Status")}
                htmlFor={statusId}
              >
                <div className="max-w-64">
                  <Select
                    id={statusId}
                    value={task.statusId}
                    disabled={!statuses.data || busy}
                    onChange={(e) => void changeStatus(e.target.value)}
                  >
                    {(ownStatuses.length > 0 ? ownStatuses : [task.status]).map(
                      (status) => (
                        <option key={status.id} value={status.id}>
                          {status.name}
                        </option>
                      ),
                    )}
                  </Select>
                </div>
              </Field>
              <Field
                label={t("task.fields.priority", "Priority")}
                htmlFor={priorityId}
              >
                <div className="max-w-64">
                  <Select
                    id={priorityId}
                    value={String(task.priority)}
                    onChange={(e) =>
                      void changePriority(Number(e.target.value))
                    }
                  >
                    {PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        {p === 0
                          ? t("task.priority.none", "No priority")
                          : priorityLabel(p)}
                      </option>
                    ))}
                  </Select>
                </div>
              </Field>
              <TaskDatesField
                task={task}
                onPatch={(patch) => saveTyped(patch, "dates")}
              />
              <Field label={t("task.fields.assignees", "Assignees")}>
                <AssigneesField
                  task={task}
                  onPatch={(patch) => savePicked(patch, "assignees")}
                />
              </Field>
              <Field label={t("task.fields.labels", "Labels")}>
                <LabelsField
                  task={task}
                  onPatch={(patch) => savePicked(patch, "labels")}
                />
              </Field>
            </div>

            <TaskReview task={task} onChanged={invalidate} />

            <TaskRecurrence
              task={task}
              onChanged={invalidate}
              countAsOf={countsAsOf}
            />

            {/* NOTE: keyed by the task (Codex r2 on #827): the panel outlives a switch between tasks, and
            a form opened on one must not save onto the next. */}
            <TaskReminders
              key={`reminders:${task.id}`}
              task={task}
              confirm={confirm}
            />
          </div>

          <div className="flex min-w-0 flex-col gap-6">
            {/* NOTE: keyed by the task (Codex r1 on #459): the panel outlives a switch between tasks, and a
            tick still on the wire for one must not show its description on the next. */}
            <DescriptionField
              key={descriptionKey}
              task={task}
              onSave={(description) => save({ description }, "description")}
              onToggled={(response) => {
                onSaved(response.id, (current) =>
                  mergeKeys(current, response, FIELD_KEYS.description),
                );
                void invalidate();
              }}
              onToggleFailed={() => void invalidate()}
            />

            <TaskAttachments
              taskId={task.id}
              count={task.attachmentsCount}
              countAsOf={countsAsOf}
            />

            {/* NOTE: fazer-ai/projects#1033. Keyed by the task, like the reminders: a removal confirmed
            on one task must not reach the next one's list. */}
            <TaskAgentSessions
              key={`agent-sessions:${task.id}`}
              taskId={task.id}
              confirm={confirm}
            />

            {/* NOTE: fazer-ai/projects#1337. One block: `<Tabs>` renders the tab list and the panel as
            siblings, and this column's gap between sections would land between them, on top of the
            panel's own padding. */}
            <div>
              <Tabs
                aria-label={t(
                  "task.panel.sections",
                  "Conversation and history",
                )}
                value={tab}
                onChange={setTab}
                items={[
                  {
                    key: "comments",
                    label: t("task.comments.title", "Comments"),
                    icon: MessageSquare,
                    badge: task.commentsCount,
                  },
                  {
                    key: "links",
                    label: t("task.links.title", "Links"),
                    icon: Link2,
                    badge: task.linksCount + queuedLinks.length,
                  },
                  {
                    key: "activity",
                    label: t("task.activity.title", "Activity"),
                    icon: History,
                  },
                ]}
                panelClassName="pt-4"
              >
                {tab === "comments" && (
                  <TaskComments
                    taskId={task.id}
                    projectId={task.projectId}
                    count={task.commentsCount}
                    countAsOf={countsAsOf}
                    draft={newCommentDraft}
                    onDraftChange={setNewCommentDraft}
                    editingDrafts={editingCommentDrafts}
                    onEditingDraftsChange={updateEditingCommentDrafts}
                    posting={postingComment}
                    onPostingChange={setPostingComment}
                    pendingKey={pendingCommentKey}
                    onPendingKeyChange={setPendingCommentKey}
                    editQueueRef={commentEditQueueRef}
                    editKeysRef={commentEditKeysRef}
                    reveal={commentReveal}
                    onRevealed={onCommentRevealed}
                  />
                )}
                {tab === "links" && (
                  <TaskLinks
                    taskId={task.id}
                    task={task}
                    draft={linkedTaskDraft}
                    subtaskRequested={subtaskRequested}
                    onSubtaskStarted={onSubtaskStarted}
                  />
                )}
                {tab === "activity" && (
                  <TaskActivityFeed
                    taskId={task.id}
                    taskTimezone={task.timezone}
                  />
                )}
              </Tabs>
            </div>

            <TaskFollowers
              key={`followers:${task.id}`}
              taskId={task.id}
              followers={task.followers}
              asOf={countsAsOf}
            />
          </div>

          <MoveTaskDialog modal={move} />
          <MergeTaskDialog modal={mergeInto} projectId={task.projectId} />
          <ConfirmDialog modal={confirm} />
        </div>
      </div>
    </AttachmentViewerProvider>
  );
}

// NOTE: fazer-ai/projects#418. Who created the task and when, right under the title: the only other
// trace was "created the task" at the end of the activity feed. Metadata, not a field: the creator
// opens their card, as a mention does (an agent's card names its owner), and the exact time is a
// popover, which a tap opens too, where a tooltip would not.
// NOTE: the sentence is translated whole and cut at the name, so a locale may put the name anywhere.
const CREATOR_SLOT = "\u2063";

function CreatedLine({ task }: { task: Task }) {
  const { t } = useTranslation();
  // NOTE: fazer-ai/projects#969 (docs/portability.md 4.5). An imported task whose author is nobody here
  // shows that author, from the archive, in place of whoever ran the import: a name, not a person of
  // this organization, so it opens no card.
  const imported = task.importedAuthor;
  if (imported)
    return (
      <p
        data-task-created
        data-imported-author
        className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-text-muted"
      >
        <PersonAvatar name={imported.name} handle={imported.name} size="sm" />
        <span className="min-w-0 break-words">
          {imported.source
            ? t(
                "task.panel.createdByImported",
                "Created by {{name}}, imported from {{source}}",
                { name: imported.name, source: imported.source },
              )
            : t(
                "task.panel.createdByImportedNoSource",
                "Created by {{name}}, imported",
                { name: imported.name },
              )}
        </span>
        <span aria-hidden="true">·</span>
        <EventTime
          at={task.createdAt}
          label={t("task.panel.createdAt", "Created at")}
        />
      </p>
    );
  const creator = task.createdBy;
  const person = {
    handle: creator.handle,
    name: creator.name ?? null,
    kind: creator.kind,
    avatarUrl: creator.avatarUrl ?? null,
  };
  const [before = "", after = ""] = t(
    "task.panel.createdBy",
    "Created by {{name}}",
    { name: CREATOR_SLOT },
  ).split(CREATOR_SLOT);
  return (
    <p
      data-task-created
      className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-text-muted"
    >
      <PersonCard person={person} tabStop={false} className="rounded-full">
        <PersonAvatar
          name={person.name}
          handle={creator.handle}
          kind={creator.kind}
          avatarUrl={person.avatarUrl}
          owner={creator.owner ?? null}
          size="sm"
        />
      </PersonCard>
      <span className="min-w-0 break-words">
        {before}
        <PersonCard person={person} className="text-text-secondary">
          {isErasedHandle(creator.handle)
            ? (creator.name ?? t("people.erased", "Deleted account"))
            : `@${creator.handle}`}
        </PersonCard>
        {after}
      </span>
      <span aria-hidden="true">·</span>
      <EventTime
        at={task.createdAt}
        label={t("task.panel.createdAt", "Created at")}
      />
    </p>
  );
}

function TitleField({
  task,
  onSave,
}: {
  task: Task;
  onSave: (title: string) => Promise<FieldSave>;
}) {
  const { t } = useTranslation();
  const [taskId, setTaskId] = useState(task.id);
  const [draft, setDraft] = useState(task.title);
  // NOTE: a ref, not state: it must never itself be a dependency of the effect below. Flipping it
  // to `false` synchronously in `commit()` (well before `onSave` resolves and `task.title` follows)
  // must not, on its own, re-run that effect and resync `draft` from a `task.title` that has not
  // caught up yet, which is what a `[task.title, touched]` dependency list did (measured on the
  // sibling field, TaskDatesField, in round 1 review: it dropped the second of two dates writes).
  const touchedRef = useRef(false);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const [saving, setSaving] = useState(false);
  // NOTE: fazer-ai/projects#1366. The title whose save failed and why. It stays in the field: leaving the
  // field unchanged does not send it again, and closing the panel asks first, as for any unsaved text.
  const [failed, setFailed] = useState<{ title: string; why: string } | null>(
    null,
  );
  const visit = useVisit(task.id);
  useAutoGrow(fieldRef, draft);
  // NOTE: switching to a DIFFERENT task always replaces the draft, touched or not (this is a fresh
  // entity, not an update to the one being edited). Reset happens during render, the same pattern
  // TaskPanelHost uses for `shownId`, so the very first paint of the new task shows its own title.
  if (task.id !== taskId) {
    setTaskId(task.id);
    if (!sameTaskId(task.id, taskId)) {
      setDraft(task.title);
      setFailed(null);
      touchedRef.current = false;
    }
  }
  // NOTE: a live update to THIS task's title (another tab, a teammate, an agent) must not clobber an
  // uncommitted edit; only resync while the field is clean.
  useEffect(() => {
    if (!touchedRef.current) setDraft(task.title);
  }, [task.title]);
  const dirty = draft !== task.title;
  // NOTE: the saved title caught up with the one that failed (it landed though it was answered as failed,
  // or someone typed the same): nothing is unsaved, and the next text is not said to have failed.
  useEffect(() => {
    if (dirty || !failed) return;
    touchedRef.current = false;
    setFailed(null);
  }, [dirty, failed]);
  useUnsavedChanges(dirty);

  const discard = () => {
    setDraft(task.title);
    setFailed(null);
    touchedRef.current = false;
  };
  const commit = async (again = false) => {
    const title = draft.trim();
    if (!title || title === task.title) return discard();
    if (!again && failed?.title === title) return;
    // NOTE: pressing Try again leaves the field, which sends a newer text on its own: the two are the same
    // write while it is out (`fuse` in taskMutations.ts).
    setSaving(true);
    const here = visit();
    const answer = await onSave(title);
    setSaving(false);
    if (!here()) return;
    if (answer.saved) touchedRef.current = false;
    setFailed(
      answer.saved || answer.why === null ? null : { title, why: answer.why },
    );
  };
  useUnsavedToast(
    t("task.unsaved.title", "Title not saved."),
    failed,
    () => void commit(true),
  );

  // NOTE: fazer-ai/projects#456. A textarea as tall as the title, so a long one wraps where it is
  // read and is edited in place, with no read mode to switch out of. A title is still one line of
  // text: Enter (with or without Shift) never inserts a break, and a break that arrives in a paste
  // becomes a space.
  return (
    <textarea
      ref={fieldRef}
      rows={1}
      aria-label={t("task.fields.title", "Title")}
      value={draft}
      maxLength={TASK_TITLE_MAX_LENGTH}
      disabled={saving}
      onChange={(e) => {
        setDraft(e.target.value.replace(/\r\n|\r|\n/g, " "));
        touchedRef.current = true;
      }}
      onBlur={(event) => {
        if (!blurredIntoDiscard(event)) void commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (!e.shiftKey && !e.nativeEvent.isComposing) e.currentTarget.blur();
        } else if (e.key === "Escape" && dirty) {
          discard();
        }
      }}
      aria-invalid={failed ? true : undefined}
      {...(dirty ? { [CAPTURES_ESCAPE_ATTR]: "true" } : {})}
      // NOTE: fazer-ai/projects#1258. The text, not the field's border, lines up with the panel's
      // blocks: a negative margin as wide as the padding plus the border puts the first character on
      // the column's edge, and the border shown on hover and focus reaches past it, into the panel's
      // own padding, where it is neither clipped nor scrolled.
      className={cn(
        "-mx-[calc(--spacing(2)+1px)] block field-sizing-content w-full min-w-0 flex-1 resize-none overflow-hidden rounded-md border bg-transparent px-2 py-1 text-lg font-semibold text-text-primary transition-colors focus:border-border-focus focus:outline-none",
        // NOTE: fazer-ai/projects#1381. Marked as every field in error, for who sees it too. One or the other:
        // `cn` only joins, and of two borders on the field the transparent one wins in the stylesheet.
        {
          "border-error": !!failed,
          "border-transparent hover:border-border": !failed,
        },
        { "line-through opacity-70": task.doneAt !== null },
      )}
    />
  );
}

function DescriptionField({
  task,
  onSave,
  onToggled,
  onToggleFailed,
}: {
  task: Task;
  onSave: (description: string | null) => Promise<boolean>;
  onToggled: (task: Task) => void;
  onToggleFailed: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  // NOTE: fazer-ai/projects#454. A ticked box shows at once, and what is on the wire lives outside
  // this field (`pendingTicks.ts`), so a panel closed and reopened still shows it; Edit waits for it,
  // so an edit never starts from a description a tick has changed.
  const tickKey = `task:${task.id}`;
  const { shown, busy: ticking } = usePendingTick(tickKey, {
    body: task.description ?? "",
    at: task.updatedAt,
  });
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const toggle = useCallback(
    async (item: ChecklistItem) => {
      const next = toggleChecklistItem(shownRef.current, item);
      if (next === null) return;
      shownRef.current = next;
      beginTick(tickKey, next);
      try {
        const saved = await toggleDescriptionCheckbox(task.id, {
          index: item.index,
          checked: item.checked,
          text: item.text,
        });
        tickLanded(tickKey, {
          body: saved.description ?? "",
          at: saved.updatedAt,
        });
        onToggled(saved);
      } catch (err) {
        if (err instanceof ChecklistConflictError) {
          const current = err.current as Task;
          tickFailed(tickKey, {
            body: current.description ?? "",
            at: current.updatedAt,
          });
          onToggled(current);
        } else {
          tickFailed(tickKey);
        }
        showToast(
          errorMessage(
            t,
            err,
            t("task.description.checkboxFailed", "Could not tick the box"),
          ),
          "error",
        );
        onToggleFailed();
      }
    },
    [tickKey, task.id, onToggled, onToggleFailed, showToast, t],
  );

  // NOTE: from the description on screen, which a tick still on the wire has already changed (Codex
  // r1 on #459): editing from the stored one and saving would undo the tick.
  const start = () => {
    setDraft(shown);
    setEditing(true);
  };
  const pasteFiles = usePastedFiles(task.id);
  const searchPeople = useMemo(
    () => searchPeopleIn(task.projectId),
    [task.projectId],
  );
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.description ?? "");
  const [saving, setSaving] = useState(false);
  // NOTE: a pasted file still uploading holds Save, or the description would go without it.
  const [uploading, setUploading] = useState(false);
  const dirty = editing && draft !== (task.description ?? "");
  useUnsavedChanges(dirty);
  const discard = useConfirmDiscard();

  const commit = async () => {
    if (uploading) return;
    setSaving(true);
    const value = draft.trim() === "" ? null : draft;
    const ok = await onSave(value);
    setSaving(false);
    if (ok) setEditing(false);
  };

  return (
    <section className="flex flex-col gap-2" data-description>
      {discard.dialog}
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium text-text-primary">
          {t("task.fields.description", "Description")}
        </h3>
        {!editing && shown && (
          <Button
            size="sm"
            variant="secondary"
            onClick={start}
            disabled={ticking}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            {t("task.description.edit", "Edit")}
          </Button>
        )}
      </div>
      {editing ? (
        <div className="flex flex-col gap-2">
          <MarkdownEditor
            searchPeople={searchPeople}
            label={t("task.fields.description", "Description")}
            maxLength={TASK_DESCRIPTION_MAX_LENGTH}
            value={draft}
            onChange={setDraft}
            disabled={saving}
            autoFocus
            rows={8}
            onSubmit={() => void commit()}
            onPasteFiles={pasteFiles}
            onUploadingChange={setUploading}
          />
          <div className="flex justify-end gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={saving}
              onClick={() => discard.ask(dirty, () => setEditing(false))}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              size="sm"
              loading={saving}
              disabled={uploading}
              onClick={() => void commit()}
            >
              {t("common.save", "Save")}
            </Button>
          </div>
        </div>
      ) : shown ? (
        <MarkdownView markdown={shown} onToggleChecklist={toggle} />
      ) : (
        <button
          type="button"
          onClick={start}
          className="flex items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-left text-sm text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {t("task.description.add", "Add a description")}
        </button>
      )}
      {!editing && (
        <NoAccessNotice
          spot={`description:${task.id}`}
          projectId={task.projectId}
          stillNamed={task.mentionUserIds}
        />
      )}
    </section>
  );
}

// NOTE: round 17 gave this its own `busy`/`setBusy` re-entry guard (a double click, or a double
// dispatch, firing two concurrent PATCHes removing the same label or assignee under two different
// idempotency keys). Round 31 review: `onRemove` -> `onPatch` -> `save()` -> `patchFields()`
// (`taskMutations.ts`), which is the single write path every caller now reduces to, so a second
// click's IDENTICAL patch already fuses into the first's own in-flight request there -- a local
// lock here duplicated exactly the guard the team decision said no component should keep. Reading
// the module's own shared busy signal (`useTaskBusy`) instead means this button disables in step
// with every OTHER write this task has in flight, not just its own, same as the row and the panel.
function ChipRemove({
  taskId,
  label,
  onRemove,
}: {
  taskId: string;
  label: string;
  onRemove: () => Promise<unknown>;
}) {
  const busy = useTaskBusy(taskId);
  const handleClick = async () => {
    if (busy) return;
    await onRemove();
  };
  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      disabled={busy}
      aria-label={label}
      className="rounded-full p-0.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
    >
      <X className="h-3 w-3" aria-hidden="true" />
    </button>
  );
}

// NOTE: the popover trigger (`asChild`) hands its handlers, aria and ref through the props.
function AddButton({
  label,
  ...props
}: { label: string } & ComponentPropsWithRef<"button">) {
  return (
    <button
      type="button"
      {...props}
      className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2 py-0.5 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover"
    >
      <Plus className="h-3 w-3" aria-hidden="true" />
      {label}
    </button>
  );
}

function pickedIds(
  picks: readonly Pick[],
  add: "addAssigneeIds" | "addLabelIds",
  remove: "removeAssigneeIds" | "removeLabelIds",
): TaskPatch {
  const ids = (select: boolean) =>
    picks.filter((pick) => pick.select === select).map((pick) => pick.key);
  const [added, removed] = [ids(true), ids(false)];
  return {
    ...(added.length > 0 && { [add]: added }),
    ...(removed.length > 0 && { [remove]: removed }),
  };
}

function AssigneesField({
  task,
  onPatch,
}: {
  task: Task;
  onPatch: (patch: TaskPatch) => Promise<FieldSave>;
}) {
  const { t } = useTranslation();
  const selected = new Set(task.assignees.map((a) => a.id));
  const run = useFailedPicks(
    task,
    "assignees",
    (p) => p.select === selected.has(p.key),
  );
  const pick = (id: string, name: string, select: boolean) =>
    run(
      [
        {
          key: id,
          select,
          what: select
            ? t("task.unsaved.assigneeAdd", "{{name}} was not assigned.", {
                name,
              })
            : t("task.unsaved.assigneeRemove", "{{name}} was not removed.", {
                name,
              }),
        },
      ],
      (picks) =>
        onPatch(pickedIds(picks, "addAssigneeIds", "removeAssigneeIds")),
    );
  const load = async (query: string): Promise<PickerOption[]> =>
    (await searchPeopleIn(task.projectId)(query)).map((person) => ({
      id: person.id,
      label: person.name ?? person.handle,
      // NOTE: people first, agents under their own heading (fazer-ai/projects#211); the search
      // already answers in that order.
      section:
        person.kind === "AGENT"
          ? t("people.sections.agents", "Agents")
          : t("people.sections.people", "People"),
      hint: `@${person.handle}`,
      leading: (
        <PersonAvatar
          name={person.name}
          handle={person.handle}
          kind={person.kind}
          avatarUrl={person.avatarUrl}
          owner={person.owner}
        />
      ),
      // NOTE: whose agent it is (fazer-ai/projects#80): two people's "Agente de Ana" are told
      // apart by their owner, as in the @mention list.
      trailing:
        person.kind === "AGENT" || person.hasAccess === false ? (
          <span className="flex min-w-0 items-center gap-2">
            {person.kind === "AGENT" && (
              <span className="min-w-0 truncate">
                {person.owner
                  ? t("markdown.mentions.agentOf", "agent of @{{owner}}", {
                      owner: person.owner.handle,
                    })
                  : t("markdown.mentions.agent", "agent")}
              </span>
            )}{" "}
            {person.hasAccess === false && <NoAccessMark />}
          </span>
        ) : undefined,
    }));
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {task.assignees.map((a) => (
        <span
          key={a.id}
          // NOTE: `--avatar-ring` is the chip's own fill, so the owner's badge reads as cut out of
          // the chip rather than of the panel behind it, and `--avatar-badge-fill` keeps the
          // badge's disc apart from that same fill (fazer-ai/projects#337).
          className="inline-flex items-center gap-1.5 rounded-full bg-bg-hover py-0.5 pr-1 pl-0.5 text-xs text-text-primary [--avatar-badge-fill:var(--color-bg-secondary)] [--avatar-ring:var(--color-bg-hover)]"
        >
          <PersonCard person={a} className="gap-1.5 rounded-full">
            <PersonAvatar
              name={a.name}
              handle={a.handle}
              kind={a.kind}
              avatarUrl={a.avatarUrl}
              owner={a.owner}
              // NOTE: fazer-ai/projects#337. `sm`, not the rows' `xs`, so an agent's chip carries
              // its owner's badge: the panel is where an assignee is read by name.
              size="sm"
            />
            {a.name ?? a.handle}
          </PersonCard>
          <ChipRemove
            taskId={task.id}
            label={t("task.assignees.remove", "Remove {{name}}", {
              name: a.name ?? a.handle,
            })}
            onRemove={() => pick(a.id, a.name ?? a.handle, false)}
          />
        </span>
      ))}
      <PickerPopover
        title={t("task.assignees.pick", "Assignees")}
        trigger={<AddButton label={t("task.assignees.add", "Assign")} />}
        about={task.id}
        selectedIds={selected}
        load={load}
        onToggle={(option, select) => pick(option.id, option.label, select)}
      />
      <div className="w-full empty:hidden">
        <NoAccessNotice
          spot={`assignees:${task.id}`}
          projectId={task.projectId}
          stillNamed={task.assignees.map((person) => person.id)}
        />
      </div>
    </div>
  );
}

function LabelsField({
  task,
  onPatch,
}: {
  task: Task;
  onPatch: (patch: TaskPatch) => Promise<FieldSave>;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const selected = new Set(task.labels.map((l) => l.id));
  const run = useFailedPicks(
    task,
    "labels",
    (p) => p.select === selected.has(p.key),
  );
  const pick = (id: string, label: string, select: boolean) =>
    run(
      [
        {
          key: id,
          select,
          what: select
            ? t("task.unsaved.labelAdd", "Label “{{label}}” was not added.", {
                label,
              })
            : t(
                "task.unsaved.labelRemove",
                "Label “{{label}}” was not removed.",
                {
                  label,
                },
              ),
        },
      ],
      (picks) => onPatch(pickedIds(picks, "addLabelIds", "removeLabelIds")),
    );
  const load = async (query: string): Promise<PickerOption[]> => {
    const needle = query.toLowerCase();
    return (await fetchLabels())
      .filter((label) => label.title.toLowerCase().includes(needle))
      .map((label) => ({
        id: label.id,
        label: label.title,
        leading: <LabelDot color={label.color} inList />,
      }));
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      {task.labels.map((label) => (
        <span
          key={label.id}
          className="inline-flex items-center gap-1.5 rounded-full bg-bg-hover py-0.5 pr-1 pl-2 text-xs text-text-primary"
        >
          <LabelDot color={label.color} />
          {label.title}
          <ChipRemove
            taskId={task.id}
            label={t("task.labels.remove", "Remove {{label}}", {
              label: label.title,
            })}
            onRemove={() => pick(label.id, label.title, false)}
          />
        </span>
      ))}
      <PickerPopover
        title={t("task.labels.pick", "Labels")}
        trigger={<AddButton label={t("task.labels.add", "Label")} />}
        about={task.id}
        selectedIds={selected}
        load={load}
        onToggle={(option, select) => pick(option.id, option.label, select)}
        onCreate={async (title) => {
          try {
            const label = await createLabel(title);
            // NOTE: a task not on the server yet names its labels from the list kept on this device.
            if (isTemporaryId(realIdOf(task.id)))
              await fetchLabels().catch(() => undefined);
            await pick(label.id, label.title, true);
          } catch (err) {
            showToast(
              errorMessage(
                t,
                err,
                t("task.labels.createFailed", "Could not create the label"),
              ),
              "error",
            );
          }
        }}
        createLabel={(title) =>
          t("task.labels.create", 'Create "{{title}}"', { title })
        }
        maxLength={LABEL_TITLE_MAX_LENGTH}
      />
    </div>
  );
}
