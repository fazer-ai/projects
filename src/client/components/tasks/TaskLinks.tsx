import type { TFunction } from "i18next";
import { CheckCircle2, Link2, ListTree, Plus, X } from "lucide-react";
import {
  type ComponentPropsWithRef,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router";
import { Button } from "@/client/components/Button";
import { EmptyState } from "@/client/components/EmptyState";
import { Input } from "@/client/components/Input";
import { useRequestClose, useUnsavedChanges } from "@/client/components/Modal";
import { QueuedMark } from "@/client/components/offline/QueuedWrites";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import {
  LinkKindIcon,
  LinkKindMenu,
} from "@/client/components/tasks/LinkKindMenu";
import {
  type PickerNotice,
  type PickerOption,
  PickerPopover,
} from "@/client/components/tasks/PickerPopover";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { useResource } from "@/client/hooks/useResource";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import {
  LINK_KIND_FROM_OTHER_SIDE,
  type LinkedTaskAnswer,
  withAnsweredTask,
} from "@/client/lib/linkKinds";
import {
  isOfflineFailure,
  isQueuedResult,
  isTemporaryId,
  onServerTask,
  type QueuedWrite,
  queuedCreateState,
  realIdOf,
  sameTaskId,
  useQueuedWrites,
  useRealIdOf,
  withQueued,
} from "@/client/lib/offlineQueue";
import { openTaskAt, taskPath } from "@/client/lib/taskLinks";
import {
  addLink,
  createLinkedTask,
  fetchLinks,
  fetchRecentTasks,
  type LinkKind,
  LinkParentPendingError,
  newKey,
  removeLink,
  type SearchTask,
  searchTasksByText,
  type Task,
  type TaskCreate,
  type TaskLink,
} from "@/client/lib/tasks";
import { toastTitle } from "@/client/lib/toastTitle";
import { cn, errorMessage } from "@/client/lib/utils";
import { FILTER_TEXT_MAX_LENGTH } from "@/shared/filter-dsl";
import { TASK_TITLE_MAX_LENGTH } from "@/shared/text-limits";

const PICKER_LIMIT = 10;

// NOTE: the kinds a person picks when linking, each read from THIS task's side, both directions of
// every pair (a new task can be the duplicate of this one, or reference it: Codex r3 on #1346); the
// API stores one canonical direction and answers every link from the side it is read on.
export const LINK_KINDS: LinkKind[] = [
  "RELATED",
  "BLOCKS",
  "BLOCKED_BY",
  "SUBTASK_OF",
  "PARENT_OF",
  "PRECEDES",
  "FOLLOWS",
  "DUPLICATE_OF",
  "DUPLICATED_BY",
  "REFERENCES",
  "REFERENCED_BY",
  "COPIED_FROM",
  "COPIED_TO",
];

// NOTE: exhaustive over the kinds the API answers a link with (fazer-ai/projects#278), so a kind it
// learns without a name here fails `tsc`; one this client does not know reads as a plain link.
export function useLinkKindLabel(): (kind: LinkKind) => string {
  const { t } = useTranslation();
  return (kind) => {
    switch (kind) {
      case "RELATED":
        return t("task.links.kind.RELATED", "Related to");
      case "BLOCKS":
        return t("task.links.kind.BLOCKS", "Blocks");
      case "BLOCKED_BY":
        return t("task.links.kind.BLOCKED_BY", "Blocked by");
      case "SUBTASK_OF":
        return t("task.links.kind.SUBTASK_OF", "Subtask of");
      case "PARENT_OF":
        return t("task.links.kind.PARENT_OF", "Parent of");
      case "PRECEDES":
        return t("task.links.kind.PRECEDES", "Comes before");
      case "FOLLOWS":
        return t("task.links.kind.FOLLOWS", "Comes after");
      case "DUPLICATE_OF":
        return t("task.links.kind.DUPLICATE_OF", "Duplicate of");
      case "DUPLICATED_BY":
        return t("task.links.kind.DUPLICATED_BY", "Duplicated by");
      case "COPIED_FROM":
        return t("task.links.kind.COPIED_FROM", "Copied from");
      case "COPIED_TO":
        return t("task.links.kind.COPIED_TO", "Copied to");
      case "REFERENCES":
        return t("task.links.kind.REFERENCES", "References");
      case "REFERENCED_BY":
        return t("task.links.kind.REFERENCED_BY", "Referenced by");
      default:
        kind satisfies never;
        return t("task.links.kind.other", "Linked to");
    }
  };
}

function AddLinkButton({
  label,
  icon: Icon = Plus,
  shortcut,
  ...props
}: {
  label: string;
  icon?: typeof Plus;
  shortcut?: string;
} & ComponentPropsWithRef<"button">) {
  return (
    <button
      type="button"
      {...props}
      className="inline-flex h-8 items-center gap-1 rounded-md border border-dashed border-border px-2.5 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50 data-[state=open]:bg-bg-hover"
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {label}
      {shortcut && (
        <kbd className="rounded border border-border px-1 font-mono text-2xs text-text-muted">
          {shortcut}
        </kbd>
      )}
    </button>
  );
}

// NOTE: fazer-ai/projects#1242. The Links section's state that must outlive it: the kind picked, the
// open row that creates subtasks, its
// draft, the assignees taken out of a subtask's suggestion, the last refusal, a create still in
// flight and the key of the last attempt. `TaskLinks` unmounts on every switch to another tab, so
// all of it lives in `TaskDetail` (like the comment composer's draft), or a switch dropped the text,
// its unsaved-changes guard and the key a retry of a create whose answer was lost must reuse.
export interface LinkedTaskDraftState {
  taskId: string;
  kind: LinkKind;
  creating: boolean;
  title: string;
  dropped: string[];
  error: string | null;
  busy: boolean;
  // NOTE: bumped by every explicit request for the row (a button, the `s` shortcut): the field takes
  // the focus on each one, not only when the row mounts (Codex r3 on #1346).
  focusRequest: number;
  // NOTE: the last attempt's key, and what it sent: a retry of the same draft sends it again as it
  // was, even when a reread changed the project or the assignees it inherits since, or a create
  // whose answer was lost would get a new key and a second task (Codex r2 on #1346). While it is the
  // one Enter would retry, the row shows that project and those assignees, never the ones a retry
  // would not send (Codex r3 on #1346).
  retry: LinkedTaskRetry | undefined;
  // NOTE: the same for the task the "Add link" picker last tried to create.
  pickerRetry:
    | Pick<LinkedTaskRetry, "key" | "actionId" | "fields" | "project">
    | undefined;
}

interface LinkedTaskRetry {
  key: string;
  actionId: string;
  fields: LinkedTaskFields;
  project: Task["project"];
  assignees: Task["assignees"];
}

type LinkedTaskFields = {
  title: string;
  projectId: string;
  assigneeIds?: string[];
};

export interface LinkedTaskDraft {
  state: LinkedTaskDraftState;
  // NOTE: applied only while the draft is still `forTask`'s: a create that answers after the panel
  // moved to another task leaves that one's draft alone.
  update: (
    forTask: string,
    patch:
      | Partial<LinkedTaskDraftState>
      | ((state: LinkedTaskDraftState) => Partial<LinkedTaskDraftState>),
  ) => void;
  // NOTE: what the draft holds when a create answers, which the row that sent it may not know: a
  // switch of tab and back mounts another one (fazer-ai/projects#1352).
  now: () => LinkedTaskDraftState;
}

function parentPendingText(t: TFunction): string {
  return t(
    "task.links.parentPending",
    "This task is still waiting to reach the server. Links can be added to it once it does.",
  );
}

function freshDraft(taskId: string): LinkedTaskDraftState {
  return {
    taskId,
    kind: "RELATED",
    creating: false,
    title: "",
    dropped: [],
    error: null,
    busy: false,
    focusRequest: 0,
    retry: undefined,
    pickerRetry: undefined,
  };
}

export function useLinkedTaskDraft(taskId: string): LinkedTaskDraft {
  const [state, setState] = useState(() => freshDraft(taskId));
  // NOTE: a new task starts clean, the same render-phase reset TaskDetail does for the comments. A
  // task created offline is the same task under its server id (`sameTaskId`): the reread that swaps
  // the id must not drop what is being typed (Codex r2 on #1346).
  const same = sameTaskId(state.taskId, taskId);
  if (!same) setState(freshDraft(taskId));
  const current = same ? state : freshDraft(taskId);
  const latest = useRef(current);
  latest.current = current;
  const now = useCallback(() => latest.current, []);
  useUnsavedChanges(current.creating && current.title.trim() !== "");
  const update = useCallback<LinkedTaskDraft["update"]>((forTask, patch) => {
    setState((prev) =>
      !sameTaskId(prev.taskId, forTask)
        ? prev
        : { ...prev, ...(typeof patch === "function" ? patch(prev) : patch) },
    );
  }, []);
  return { state: current, update, now };
}

// NOTE: the row that creates subtasks of this task, in sequence like Linear's "Add
// sub-issues": Enter creates it and clears the field for the next, Escape closes the row. A refusal
// shows the server's message and keeps the text, and a retry of the same text reuses its
// `Idempotency-Key`, so an answer lost after the server committed does not create a second task.
function NewSubtaskRow({
  task,
  draft,
  onCreated,
  onQueued,
}: {
  task: Task;
  draft: LinkedTaskDraft;
  onCreated: () => Promise<void>;
  onQueued: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const projectTitle = useProjectTitle();
  const { state, update } = draft;
  const { title, error, busy } = state;
  const inputRef = useRef<HTMLInputElement>(null);
  // NOTE: a refusal that answers after the row closed has no row to show it in.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: each request focuses the field again
  useEffect(() => {
    inputRef.current?.focus();
  }, [state.focusRequest]);

  // NOTE: what the person asked for: the text and the assignees taken out. The inherited fields are
  // taken once per attempt and kept with its key.
  const actionId = JSON.stringify({
    title: title.trim(),
    dropped: [...state.dropped].sort(),
  });
  const pending = state.retry?.actionId === actionId ? state.retry : undefined;
  // NOTE: a subtask suggests this task's assignees; each can be taken out before creating, and the
  // choice stays for the next one in the sequence.
  const assignees =
    pending?.assignees ??
    task.assignees.filter((person) => !state.dropped.includes(person.id));
  const project = pending?.project ?? task.project;
  const label = t("task.links.newSubtaskField", "Title of the new subtask");
  // NOTE: closing ends the sequence: the next one starts from the task's assignees again.
  const close = () =>
    update(task.id, {
      creating: false,
      error: null,
      title: "",
      dropped: [],
    });
  // NOTE: the focus goes back to the field only when the row still has it (or nobody does): a
  // person who moved to another field while the create was out keeps it.
  const rowRef = useRef<HTMLDivElement>(null);
  const refocus = () => {
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      rowRef.current?.contains(active)
    ) {
      inputRef.current?.focus();
    }
  };

  const submit = async () => {
    const submitted = title.trim();
    if (busy || submitted === "") return;
    const retry: LinkedTaskRetry = pending ?? {
      key: newKey(),
      actionId,
      fields: {
        title: submitted,
        projectId: task.projectId,
        ...(assignees.length > 0 && {
          assigneeIds: assignees.map((person) => person.id),
        }),
      },
      project: task.project,
      assignees,
    };
    const { key, fields } = retry;
    update(task.id, { busy: true, error: null, retry });
    let created: Task;
    try {
      created = await createLinkedTask(task.id, "PARENT_OF", fields, key);
    } catch (err) {
      const why =
        err instanceof LinkParentPendingError
          ? parentPendingText(t)
          : errorMessage(t, err, "");
      const message =
        why || t("task.links.createFailed", "Could not create the task");
      // NOTE: the message under the field is about its text; with another one typed meanwhile, it is
      // a toast with the title it refused.
      const same = draft.now().title.trim() === submitted;
      update(task.id, { busy: false, error: same ? message : null });
      // NOTE: the row closed (or the section left the screen) while the create was out: the refusal
      // is said here, with the title, or nobody would learn the task was not made (Codex r3 on
      // #1346).
      if (!mounted.current || !same) {
        showToast(
          t("task.links.createFailedFor", "“{{title}}” was not created.", {
            title: submitted,
          }),
          "error",
          { description: why },
        );
        if (!mounted.current) return;
      }
      refocus();
      return;
    }
    // NOTE: the next one can be typed and sent as soon as this one is answered; the section's
    // reread runs on its own.
    update(task.id, (current) => ({
      busy: false,
      title: current.title.trim() === submitted ? "" : current.title,
      retry: current.retry?.actionId === actionId ? undefined : current.retry,
    }));
    refocus();
    if (isQueuedResult(created)) onQueued();
    void onCreated().catch(() => undefined);
  };

  return (
    <div
      ref={rowRef}
      className="flex flex-col gap-2 rounded-md border border-border p-2"
    >
      <Input
        ref={inputRef}
        value={title}
        aria-label={label}
        placeholder={label}
        errorMessage={error ?? undefined}
        maxLength={TASK_TITLE_MAX_LENGTH}
        onChange={(event) => {
          update(task.id, { title: event.target.value, error: null });
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            void submit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            close();
          }
        }}
        {...{ [CAPTURES_ESCAPE_ATTR]: "true" }}
      />
      {assignees.length > 0 && (
        <ul
          aria-label={t("task.links.suggestedAssignees", "Assignees")}
          className="flex flex-wrap items-center gap-1.5"
        >
          {assignees.map((person) => (
            <li
              key={person.id}
              className="inline-flex items-center gap-1 rounded-full bg-bg-hover py-0.5 pr-1 pl-2 text-xs text-text-primary"
            >
              {person.name ?? person.handle}
              <button
                type="button"
                onClick={() =>
                  update(task.id, (current) => ({
                    dropped: [...current.dropped, person.id],
                  }))
                }
                aria-label={t(
                  "task.links.dropAssignee",
                  "Do not assign {{name}}",
                  { name: person.name ?? person.handle },
                )}
                className="rounded-full p-0.5 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-text-muted">
          {t(
            "task.links.newHint",
            "In {{project}}. Enter creates it and opens the next one, Esc closes.",
            { project: projectTitle(project) },
          )}
        </p>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={close}>
            <X aria-hidden="true" />
            {t("common.close", "Close")}
          </Button>
          <Button
            size="sm"
            loading={busy}
            disabled={title.trim() === ""}
            onClick={() => void submit()}
          >
            <Plus aria-hidden="true" />
            {t("task.links.create", "Create")}
          </Button>
        </div>
      </div>
    </div>
  );
}

// NOTE: fazer-ai/projects#1352. The tasks created linked to this one that the offline queue has not
// sent yet, oldest first, each with its kind read from this task's side. The server knows none of
// them, so neither the list nor its count has them. A refused one is the banner's to say.
export function useQueuedLinks(
  taskId: string,
): { write: QueuedWrite; kind: LinkKind; title: string }[] {
  const writes = useQueuedWrites();
  return writes.flatMap((write) => {
    if (write.kind !== "create" || write.state !== "pending") return [];
    const links = (write.body as { links?: TaskCreate["links"] }).links ?? [];
    const link = links.find((l) => sameTaskId(l.taskId, taskId));
    if (!link) return [];
    // NOTE: a rename made while it waits is a write of its own.
    const renamed = writes.findLast(
      (w) =>
        w.kind === "patch" &&
        w.state === "pending" &&
        w.taskId === write.taskId &&
        w.body.title !== undefined,
    );
    return [
      {
        write,
        kind: LINK_KIND_FROM_OTHER_SIDE[link.kind],
        title: String(renamed?.body.title ?? write.local.title ?? ""),
      },
    ];
  });
}

const TITLE_SLOT = "\u2063";

// NOTE: two lines of the picker at most.
const NOTICE_TITLE_MAX = 76;

// NOTE: fazer-ai/projects#1366. The sentence whole, whatever the length of the title it is about. The
// title is cut in the text, not by a style, so its closing quote comes after the ellipsis and the
// sentence goes on in the same line. Read aloud, the title is whole. The sentence is translated whole
// and cut at the title.
function withShortTitle(sentence: string, title: string): ReactNode {
  const short = toastTitle(title, NOTICE_TITLE_MAX);
  const [before = "", after = ""] = sentence.split(TITLE_SLOT);
  if (short === title) return `${before}${title}${after}`;
  return (
    <>
      {before}
      <span aria-hidden="true">{short}</span>
      <span className="sr-only">{title}</span>
      {after}
    </>
  );
}

// The task's links: what it blocks, what it is part of, what it relates to, each written from this
// task's side ("Bloqueada por #12"). "Add link" takes a kind and a text, and either finds the task or
// creates it already linked; "New subtask" opens a row that creates them in sequence, whatever the
// kind picked (fazer-ai/projects#1242). `task` is what a new one inherits (its project, and its
// assignees for a subtask); without it nothing is created here.
export function TaskLinks({
  taskId,
  task,
  draft: liftedDraft,
  subtaskRequested = false,
  onSubtaskStarted,
}: {
  taskId: string;
  task?: Task;
  // NOTE: the state that outlives this section, held by TaskDetail; without it (a test that mounts
  // the section alone) it lives here.
  draft?: LinkedTaskDraft;
  subtaskRequested?: boolean;
  onSubtaskStarted?: () => void;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { showToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const requestClose = useRequestClose();
  const { invalidate } = useTasksLive();
  const kindLabel = useLinkKindLabel();
  const links = useResource(() => fetchLinks(taskId), [taskId]);
  useTasksLive(links.reload);
  const queued = useQueuedLinks(taskId);
  // NOTE: fazer-ai/projects#1362. A create the queue sent leaves the rows that wait, and its link
  // comes with the reread: it takes its place from the create's own answer, so a reread that fails
  // does not take the row away. An edit sent changes its row the same way: a 429 holds the rereads.
  // With no list read yet, the reread is the one to bring it. Only an answer that just came
  // (`startedAt`) is used: a refusal's task is as old as the refusal.
  const linksRef = useRef(links);
  linksRef.current = links;
  useEffect(
    () =>
      onServerTask((answered, _origin, _wrote, _taskId, startedAt) => {
        const { data, setData } = linksRef.current;
        if (startedAt === undefined || !data) return;
        if (!Array.isArray(answered?.links)) return;
        const next = withAnsweredTask(
          data,
          realIdOf(taskId),
          answered as unknown as LinkedTaskAnswer,
        );
        // NOTE: a read already out is dropped by it, and the same notice asks for the one after.
        if (next !== data) setData(() => next);
      }),
    [taskId],
  );
  // NOTE: with what the person changed on each task and the queue has not sent yet, as every list
  // shows it: a rename made while the create waited outlives it.
  const rows = (links.data ?? []).map((link) => ({
    ...link,
    task: withQueued(link.task),
  }));
  // NOTE: a reread the server refused is said over the rows there are. One with no connection is the
  // app's own notice to give.
  const rereadFailed =
    links.data !== undefined &&
    links.error !== null &&
    !isOfflineFailure(links.error);
  const ownDraft = useLinkedTaskDraft(taskId);
  const draft = liftedDraft ?? ownDraft;
  const { kind, creating } = draft.state;
  const setKind = (next: LinkKind) => draft.update(taskId, { kind: next });
  const startSubtask = () =>
    draft.update(taskId, (current) => ({
      creating: true,
      error: null,
      focusRequest: current.focusRequest + 1,
    }));
  // NOTE: a task made with no connection has no id on the server yet, and a link sent under its
  // temporary one would never resolve when the queue replays it: linking and creating wait for it.
  const parentPending = isTemporaryId(useRealIdOf(taskId));
  const pendingId = useId();
  // NOTE: nothing guarded a double click (or a double dispatch, the same class of bug Toast.tsx's
  // Action button had, round 13): the button had no `disabled` and `remove` no re-entry guard, so
  // two `removeLink` calls for the same link could race, and the second always failed with the link
  // already gone (self-scan, round 15).
  const [removingId, setRemovingId] = useState<string | null>(null);

  // NOTE: the panel's shortcut asks for a new subtask; taken once, then handed back.
  const update = draft.update;
  useEffect(() => {
    if (!subtaskRequested || !task) return;
    if (!parentPending) {
      update(taskId, (current) => ({
        creating: true,
        error: null,
        focusRequest: current.focusRequest + 1,
      }));
    }
    onSubtaskStarted?.();
  }, [subtaskRequested, task, taskId, parentPending, update, onSubtaskStarted]);

  // NOTE: scoped to the chosen kind, matching the API's own uniqueness (fromId, toId, kind): a task
  // already linked as RELATED must not show as "selected" while BLOCKS is the kind about to be
  // added, or toggling it off deletes the RELATED link instead of adding a BLOCKS one.
  const linkedTo = new Map<string, TaskLink>(
    (links.data ?? [])
      .filter((link) => link.kind === kind)
      .map((link) => [link.task.id, link]),
  );

  // NOTE: fazer-ai/projects#1480. What the latest tasks go by: the project, and every link there is, of
  // any kind.
  const recentKey = JSON.stringify([
    task?.projectId,
    (links.data ?? []).map((link) => link.task.id).sort(),
  ]);

  const load = async (
    query: string,
    signal: AbortSignal,
  ): Promise<PickerOption[]> => {
    const asOption = (found: SearchTask): PickerOption => ({
      id: found.id,
      label: found.title,
      hint: `#${found.id} · ${projectTitle(found.project)}`,
    });
    if (query === "") {
      if (!task) return [];
      // NOTE: the links read now, not the section's: one just made is still on its way there.
      // Offline, the section's are the ones there are; a refusal is the picker's to say.
      const current = await fetchLinks(taskId).catch((error: unknown) => {
        if (!isOfflineFailure(error)) throw error;
        return links.data ?? [];
      });
      const linked = new Set(current.map((link) => link.task.id));
      const recent = await fetchRecentTasks(
        task.projectId,
        PICKER_LIMIT,
        (id) => sameTaskId(id, taskId) || linked.has(id),
        signal,
      );
      // NOTE: they all sit in this task's project, so the number alone tells two of them apart.
      return recent.map((found) => ({
        ...asOption(found),
        hint: `#${found.id}`,
      }));
    }
    if (!/[\p{L}\p{N}]/u.test(query)) return [];
    // NOTE: the field takes a whole title, longer than the text a search accepts.
    return (
      await searchTasksByText(
        query.slice(0, FILTER_TEXT_MAX_LENGTH),
        PICKER_LIMIT,
      )
    )
      .filter((found) => found.id !== taskId)
      .map(asOption);
  };

  const fail = (err: unknown) =>
    showToast(
      errorMessage(
        t,
        err,
        t("task.links.failed", "Could not change the links"),
      ),
      "error",
    );

  const toggle = async (option: PickerOption, select: boolean) => {
    try {
      const existing = linkedTo.get(option.id);
      if (select) await addLink(taskId, option.id, kind);
      else if (existing) await removeLink(taskId, existing.id);
      await links.reload();
      void invalidate();
    } catch (err) {
      fail(err);
    }
  };

  const onCreated = async () => {
    await links.reload();
    void invalidate();
  };

  const queuedToast = () =>
    showToast(
      t(
        "quickCapture.queued",
        "Task saved on this device. It is sent when the connection returns.",
      ),
      "info",
    );

  const pickerActionId = (title: string) => JSON.stringify([kind, title]);
  const pickerRetryOf = (title: string) =>
    draft.state.pickerRetry?.actionId === pickerActionId(title)
      ? draft.state.pickerRetry
      : undefined;

  // NOTE: a retry goes where the first attempt went; when this task moved since, the option says so.
  // The project has a line of its own, which a long title does not push out of the list.
  const createOptionDetail = (
    parent: Task,
    title: string,
  ): string | undefined => {
    const retry = pickerRetryOf(title);
    return retry && retry.project.id !== parent.project.id
      ? t("task.links.createIn", "In {{project}}", {
          project: projectTitle(retry.project),
        })
      : undefined;
  };

  // NOTE: the refusal is a toast with the title: the picker can be closed by then, and it has no line
  // of its own for one. The text stays in it, and trying the same one again reuses its key.
  const createFromPicker = async (
    parent: Task,
    title: string,
  ): Promise<"keep" | { notice: PickerNotice }> => {
    const actionId = pickerActionId(title);
    const retry = pickerRetryOf(title) ?? {
      key: newKey(),
      actionId,
      fields: { title, projectId: parent.projectId },
      project: parent.project,
    };
    update(taskId, { pickerRetry: retry });
    let created: Task;
    try {
      created = await createLinkedTask(taskId, kind, retry.fields, retry.key);
    } catch (err) {
      showToast(
        t("task.links.createFailedFor", "“{{title}}” was not created.", {
          title,
        }),
        "error",
        {
          description:
            err instanceof LinkParentPendingError
              ? parentPendingText(t)
              : errorMessage(t, err, ""),
        },
      );
      return "keep";
    }
    update(taskId, (current) => ({
      pickerRetry:
        current.pickerRetry?.actionId === actionId
          ? undefined
          : current.pickerRetry,
    }));
    if (isQueuedResult(created)) queuedToast();
    void onCreated().catch(() => undefined);
    // NOTE: the picker stays, ready for the next one, and says what it made: near the panel's bottom
    // it covers the end of the list.
    const made = withShortTitle(
      t(
        "task.links.createdNotice",
        "“{{title}}” was created and linked. Type the next one.",
        { title: TITLE_SLOT },
      ),
      title,
    );
    if (!isQueuedResult(created)) return { notice: made };
    const waiting = withShortTitle(
      t(
        "task.links.queuedNotice",
        "“{{title}}” is waiting for the connection to be created and linked. Type the next one.",
        { title: TITLE_SLOT },
      ),
      title,
    );
    // NOTE: the queue sends it, or has it refused, with the picker still open: `useQueuedLinks` renders
    // this section again then. A refusal is the banner's to say.
    return {
      notice: () => {
        const now = queuedCreateState(created.id);
        return now === "sent" ? made : now === "waiting" ? waiting : null;
      },
    };
  };

  const remove = async (link: TaskLink) => {
    if (removingId !== null) return;
    setRemovingId(link.id);
    try {
      await removeLink(taskId, link.id);
      await links.reload();
      void invalidate();
    } catch (err) {
      fail(err);
    } finally {
      setRemovingId(null);
    }
  };

  // NOTE: react-router's own navigation never runs through the modal's discard
  // guard (it has no route awareness), so an in-app click here would otherwise
  // unmount an unsaved edit with no confirmation, even though the panel reports it
  // dirty for every other exit (Esc, the X, Back). Route it through the same
  // `requestClose` funnel, with the navigation itself as the action to run once
  // confirmed (or immediately, if the panel is clean) instead of the panel's
  // ordinary close (round 2 review).
  const openLinked = (e: MouseEvent<HTMLAnchorElement>, id: string) => {
    // NOTE: a modified click (new tab, new window) or anything but the plain left
    // button must fall through to the browser's own handling, exactly like
    // react-router's own `<Link>` and `GuardedMarkdownLink` in MarkdownView.tsx: the
    // requested new-tab keeps the CURRENT panel open, so there is nothing here for
    // the discard guard to protect (round 5 review).
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey
    ) {
      return;
    }
    e.preventDefault();
    // NOTE: stacked over the same view, so Back returns to this task and closing the
    // panel still steps back over every task opened this way (fazer-ai/projects#530).
    requestClose(() =>
      openTaskAt(location, navigate, id, undefined, {
        stack: true,
      }),
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <LinkKindMenu
          label={t("task.links.kindLabel", "Kind of link")}
          kinds={LINK_KINDS}
          value={kind}
          kindLabel={kindLabel}
          onChange={setKind}
        />
        <PickerPopover
          title={t("task.links.search", "Find a task")}
          trigger={
            <AddLinkButton
              label={t("task.links.add", "Add link")}
              aria-describedby={parentPending ? pendingId : undefined}
              disabled={parentPending}
            />
          }
          selectedIds={new Set(linkedTo.keys())}
          load={load}
          emptyKey={recentKey}
          about={`${taskId} ${kind}`}
          onToggle={toggle}
          maxLength={TASK_TITLE_MAX_LENGTH}
          emptyHint={t(
            "task.links.searchHint",
            "Type to find a task or create a new one.",
          )}
          {...(task && {
            onCreate: (title: string) => createFromPicker(task, title),
            createDuplicates: true,
            createLabel: (title: string) =>
              t("task.links.createNew", "Create task “{{title}}”", { title }),
            createDetail: (title: string) => createOptionDetail(task, title),
          })}
        />
        {task && (
          <div className="sm:ml-auto">
            <AddLinkButton
              label={t("task.links.newSubtask", "New subtask")}
              icon={ListTree}
              shortcut="S"
              aria-keyshortcuts="s"
              aria-expanded={creating}
              aria-describedby={parentPending ? pendingId : undefined}
              disabled={parentPending}
              onClick={startSubtask}
            />
          </div>
        )}
      </div>
      {task && parentPending && (
        <p id={pendingId} className="text-xs text-text-muted">
          {parentPendingText(t)}
        </p>
      )}
      {task && creating && !parentPending && (
        <NewSubtaskRow
          task={task}
          draft={draft}
          onCreated={onCreated}
          onQueued={queuedToast}
        />
      )}
      {links.loading ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : links.error && (!links.data || rereadFailed) ? (
        // NOTE: checked BEFORE the empty branch below, or a failed fetch (`links.data` stays
        // `undefined`) fell into the `links.data && ...length > 0` check's `false` side and
        // rendered "No links yet.", indistinguishable from a task that genuinely has none, with no
        // way to retry (round 8 review).
        <div role="alert" className="flex flex-col gap-2 text-sm text-error">
          <p>
            {errorMessage(
              t,
              links.error,
              t("task.links.loadFailed", "Could not load the links."),
            )}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void links.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : null}
      {rows.length > 0 || queued.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {rows.map((link) => (
            <li
              key={link.id}
              data-link-kind={link.kind}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-bg-hover"
            >
              {/* The mark goes under the title where both do not fit. */}
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                <div className="flex min-w-0 flex-1 basis-60 items-center gap-2">
                  <LinkKindIcon kind={link.kind} className="text-text-muted" />
                  <span className="shrink-0 text-text-secondary">
                    {kindLabel(link.kind)}
                  </span>
                  <Link
                    to={taskPath(link.task.id)}
                    state={location.state}
                    onClick={(e) => openLinked(e, link.task.id)}
                    className={cn(
                      "min-w-0 flex-1 truncate text-text-primary hover:underline",
                      { "line-through opacity-70": link.task.doneAt !== null },
                    )}
                  >
                    {`#${link.task.id} ${link.task.title}`}
                  </Link>
                  {link.task.doneAt && (
                    <CheckCircle2
                      className="h-4 w-4 shrink-0 text-success"
                      aria-hidden="true"
                    />
                  )}
                </div>
                <QueuedMark taskId={link.task.id} />
              </div>
              <button
                type="button"
                onClick={() => void remove(link)}
                disabled={removingId !== null}
                aria-label={t(
                  "task.links.remove",
                  "Remove the link to #{{id}}",
                  {
                    id: link.task.id,
                  },
                )}
                className="rounded p-1 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
          {queued.map(({ write, kind: queuedKind, title }) => (
            <li
              key={write.id}
              data-link-kind={queuedKind}
              // The mark goes under the title where both do not fit.
              className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1.5 text-sm hover:bg-bg-hover"
            >
              <div className="flex min-w-0 flex-1 basis-60 items-center gap-2">
                <LinkKindIcon kind={queuedKind} className="text-text-muted" />
                <span className="shrink-0 text-text-secondary">
                  {kindLabel(queuedKind)}
                </span>
                <Link
                  to={taskPath(String(write.local.id))}
                  state={location.state}
                  onClick={(e) => openLinked(e, String(write.local.id))}
                  className="min-w-0 flex-1 truncate text-text-primary hover:underline"
                >
                  {title}
                </Link>
              </div>
              <span className="shrink-0">
                <QueuedMark taskId={String(write.local.id)} />
              </span>
            </li>
          ))}
        </ul>
      ) : links.loading ||
        (links.error && (!links.data || rereadFailed)) ? null : (
        <EmptyState
          compact
          icon={Link2}
          title={t("task.links.empty", "No links yet")}
          // NOTE: a task still waiting for the server says so above, where nothing can be linked yet.
          description={
            parentPending
              ? undefined
              : t(
                  "task.links.emptyDescription",
                  "Use Add link above to pick another task or create one.",
                )
          }
        />
      )}
    </div>
  );
}
