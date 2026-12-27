import { Check, FoldHorizontal, Link2, UnfoldHorizontal } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useHref, useLocation, useNavigate } from "react-router";
import {
  Modal,
  type ModalController,
  useRequestClose,
} from "@/client/components/Modal";
import { OfflineBanner } from "@/client/components/OfflineBanner";
import { Tooltip } from "@/client/components/Tooltip";
import {
  CommentSaveQueues,
  TaskPanelBody,
} from "@/client/components/tasks/TaskPanelBody";
import { useCopyLink } from "@/client/hooks/useCopyLink";
import {
  isTemporaryId,
  sameTaskId,
  useRealIdOf,
  useTemporaryTaskGone,
} from "@/client/lib/offlineQueue";
import {
  backgroundLocationOf,
  matchTaskPath,
  panelDepthOf,
  taskPath,
} from "@/client/lib/taskLinks";
import {
  afterHistorySettles,
  readdressGuarded,
} from "@/client/lib/unsavedGuard";
import { cn } from "@/client/lib/utils";

const COPY_FEEDBACK_MS = 1500;

// NOTE: fazer-ai/projects#463. The task's own address, copied from the panel's header beside the
// bell. With a visible label and not only an icon, which has no visible name on touch.
// The panel keeps a temporary id after the queue sends the task it names, so the copy reads the id
// the task goes by now, and waits while it has none anyone else can open (Codex r1 on #506).
// The button stays on screen, so it says it copied on itself for a moment, as CopyField does, and
// not in a toast (#535).
function CopyTaskLink({ taskId }: { taskId: string }) {
  const { t } = useTranslation();
  const copyLink = useCopyLink({ confirmsItself: true });
  const linkId = useRealIdOf(taskId);
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    },
    [],
  );
  const copy = async () => {
    if (!(await copyLink(taskPath(linkId)))) return;
    setCopied(true);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
  };
  const Icon = copied ? Check : Link2;
  return (
    <>
      <button
        type="button"
        disabled={isTemporaryId(linkId)}
        onClick={() => void copy()}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm font-medium text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-default disabled:opacity-50"
      >
        <Icon
          className={cn("h-4 w-4", { "text-success": copied })}
          aria-hidden="true"
        />
        {copied
          ? t("common.copied", "Copied")
          : t("task.copyLink", "Copy link")}
      </button>
      {/* NOTE: a focused button whose label changes is not announced reliably; this is. */}
      <span className="sr-only" aria-live="polite">
        {copied ? t("task.comments.linkCopied", "Link copied") : ""}
      </span>
    </>
  );
}

// NOTE: fazer-ai/projects#1410. From `lg` up only: below it there is little to gain, and it is wider than the
// collab's side panel gets (960px). The collab's own header, right above, has a "Full screen" with
// diagonal arrows, so this one names the task and its arrows are horizontal.
function ExpandToggle({
  expanded,
  onToggle,
}: {
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const label = expanded
    ? t("task.panel.collapse", "Collapse task")
    : t("task.panel.expand", "Expand task");
  const Icon = expanded ? FoldHorizontal : UnfoldHorizontal;
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        onClick={onToggle}
        className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border-hover bg-bg-tertiary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary lg:inline-flex"
      >
        <Icon className="h-4 w-4" aria-hidden="true" />
      </button>
    </Tooltip>
  );
}

// The task panel: a sheet on the right edge over the current view (full screen on a phone), whose
// open state IS the URL. Opening is navigating to `/t/:id`; closing is navigating back to the view.

// NOTE: publishes THIS panel's own guarded close up to `ViewRoutes` (round 32 review), so a caller
// anywhere else in the app -- a capture toast, a keyboard shortcut, the search box, none of them
// rendered inside this `<Modal>` -- can ask "is it safe to swap the open task" before navigating,
// through the SAME "discard changes?" gate Esc/X/Back/outside-click already use. `useRequestClose`
// needs a `<Modal>` ancestor, which only a component rendered as part of `renderBody` (i.e. inside
// `<Modal>`'s own children) has; `TaskPanelHost` itself does not, since it OWNS the Modal rather
// than being rendered inside one. Mounted alongside `renderBody(shownId)`, so it tracks the SAME
// "is there currently a body to guard" lifetime.
function PanelGuardPublisher({
  onReady,
}: {
  onReady: (guard: (action: () => unknown) => unknown) => void;
}) {
  const requestClose = useRequestClose();
  useEffect(() => {
    onReady(requestClose);
    return () => onReady((action) => action());
  }, [requestClose, onReady]);
  return null;
}

// NOTE: `enabled` is whether anyone is signed in. The view behind a deep link is a protected route
// that redirects to the login, but only once the session check settles; until then the panel must
// not open (and, once it loads data, must not fetch) for nobody.
export function TaskPanelHost({
  enabled,
  renderBody = (taskId) => <TaskPanelBody taskId={taskId} />,
  onGuardChange,
  headerActions,
}: {
  enabled: boolean;
  // NOTE: what the sheet shows for an id. A body that holds a draft reports it with
  // `useUnsavedChanges`, and closing the panel then asks before discarding it.
  renderBody?: (taskId: string) => ReactNode;
  // NOTE: optional so tests and other hosts of this component (there is only one in the real app,
  // `ViewRoutes`) are not forced to wire it up when they don't care about cross-app navigation.
  onGuardChange?: (guard: (action: () => unknown) => unknown) => void;
  // NOTE: controls for the panel's header (fazer-ai/projects#389): the sheet covers the app header's
  // right edge and, as a modal, hides and blocks everything outside it, so the app's bell rides in the
  // panel. `ViewRoutes` passes it; tests and other hosts leave it out.
  headerActions?: ReactNode;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const taskId = matchTaskPath(location.pathname);

  // NOTE: the id stays after the URL leaves the task, so the sheet keeps its content through the
  // exit animation (the same reason ModalController retains its payload across close()).
  const [shownId, setShownId] = useState(taskId);
  // NOTE: fazer-ai/projects#1361. The number the task goes by now: the panel stays on the temporary id
  // after the queue sends the task.
  const titleId = useRealIdOf(shownId ?? "");
  // NOTE: fazer-ai/projects#1366. The body then says the same.
  const titleGone = useTemporaryTaskGone(titleId);
  // NOTE: fazer-ai/projects#1410. Expanded belongs to the panel while it goes from task to task (a link,
  // Back), and the next one opened from a view starts on the side. Reset on opening and not on closing,
  // so the sheet does not shrink while it slides out.
  const [expanded, setExpanded] = useState(false);
  const [onTask, setOnTask] = useState(taskId !== null);
  const opening = onTask !== (taskId !== null);
  if (opening) {
    setOnTask(taskId !== null);
    if (taskId !== null) setExpanded(false);
  }
  // NOTE: fazer-ai/projects#1488. The same task under its number, once the queue sent it, is not another
  // task: the open panel stays on the id it has. A new id has the body read the task from nothing, which
  // puts the skeleton in place of the fields and drops what they held. Opened again, it takes the number.
  if (
    taskId !== null &&
    taskId !== shownId &&
    (opening || !sameTaskId(taskId, shownId ?? ""))
  )
    setShownId(taskId);

  // NOTE: a close the user asked for, pending until the navigation that performs it. Keyed by id so
  // moving to another task while it is pending reopens instead of staying shut.
  const [closingId, setClosingId] = useState<string | null>(null);
  // NOTE: whether the close pending is Back's, which steps one entry back (to the task a link left,
  // fazer-ai/projects#391), rather than the panel's own, which steps back to the view.
  const closingByBack = useRef(false);
  // NOTE: the entry a Back step left (Codex r7 on #392): that step may land on the same task (a
  // link to another of its places), so the pending close ends once the entry changed, not the id.
  const steppedFrom = useRef<string | null>(null);
  if (taskId === null && closingId !== null) setClosingId(null);
  // NOTE: what a Back step discarded goes with it (Codex r11 on #392): landing on the same task
  // reopens the panel before its body unmounts, so the body is mounted afresh, as a reopening
  // resets a modal's drafts (docs/modals.md).
  const [bodyRun, setBodyRun] = useState(0);
  // NOTE: the comment saves on their way outlive that fresh mount (Codex r17 on #392).
  const editQueue = useRef<Map<string, Promise<unknown>>>(new Map());
  const editKeys = useRef<Map<string, { key: string; body: string }>>(
    new Map(),
  );
  const saveQueues = useMemo(() => ({ queue: editQueue, keys: editKeys }), []);
  if (steppedFrom.current !== null && location.key !== steppedFrom.current) {
    steppedFrom.current = null;
    if (closingId !== null) {
      setClosingId(null);
      setBodyRun((run) => run + 1);
    }
  }

  // NOTE: Codex r14 on #392. A stack that began on the tab's first entry has no view behind it:
  // closing steps back to that first entry, then replaces it with the view, so Back does not
  // reopen the tasks it stacked. The panel stays shut through the step.
  const [unwindFrom, setUnwindFrom] = useState<string | null>(null);
  const isOpen =
    taskId !== null && enabled && closingId !== taskId && unwindFrom === null;
  useEffect(() => {
    if (unwindFrom === null || location.key === unwindFrom) return;
    setUnwindFrom(null);
    const background = backgroundLocationOf(location);
    if (background) {
      navigate(background, { replace: true, state: background.state });
    } else navigate("/", { replace: true });
  }, [unwindFrom, location, navigate]);

  const locationRef = useRef(location);
  locationRef.current = location;

  // NOTE: fazer-ai/projects#1488. The address follows the number the task got: the temporary id opens it on
  // this device alone. The entry is replaced, so Back and closing lead where they did. While something is
  // being written the entry is the discard guard's (its key, and one more above it), so only the address
  // on screen changes, and the entry itself once that is saved or dropped.
  const addressId = useRealIdOf(taskId ?? "");
  const addressHref = useHref({
    pathname: taskPath(addressId),
    search: location.search,
    hash: location.hash,
  });
  const leaving = closingId !== null || unwindFrom !== null;
  useEffect(() => {
    if (taskId === null || leaving) return;
    if (!isTemporaryId(taskId) || isTemporaryId(addressId)) return;
    const rewrite = () => {
      if (readdressGuarded(addressHref)) return;
      navigate(
        {
          pathname: taskPath(addressId),
          search: location.search,
          hash: location.hash,
        },
        { replace: true, state: location.state },
      );
    };
    // NOTE: the guard's own entry coming off is a popstate, and on an entry with no state (the address
    // opened directly) the router's location stays the same object through it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onPop = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const key = (window.history.state as { key?: string } | null)?.key;
        if ((key ?? "default") === location.key) rewrite();
      }, 0);
    };
    window.addEventListener("popstate", onPop);
    const cancel = afterHistorySettles(rewrite);
    return () => {
      cancel();
      clearTimeout(timer);
      window.removeEventListener("popstate", onPop);
    };
  }, [taskId, addressId, addressHref, leaving, location, navigate]);

  // NOTE: the navigation waits for the Back-guard's cleanup traversal. A dirty panel pushed a
  // sentinel entry, and releasing it queues a `history.back()`; navigating before that lands would
  // bury the sentinel under the view (Back then "does nothing" once) or have the traversal pop the
  // entry just pushed. This effect runs after the guard was released in the same commit, because
  // React runs every effect cleanup of a commit before any of its effects.
  useEffect(() => {
    if (closingId === null || closingId !== taskId) return;
    return afterHistorySettles(() => {
      const current = locationRef.current;
      const background = backgroundLocationOf(current);
      // NOTE: back, when the entry behind is the view: opening pushed the task over it (and moving
      // between tasks replaces), so one step back is exactly the view, and Forward reopens the
      // task. A first entry (key "default": a deep link opened in a fresh tab) has nothing behind
      // it, so the view replaces the task instead.
      // NOTE: a panel that stacked links to other tasks (fazer-ai/projects#391) steps back over
      // all of them; one that began on the tab's first entry replaces instead.
      const { depth, fromStart } = panelDepthOf(current);
      const byBack = closingByBack.current;
      closingByBack.current = false;
      if (byBack && depth > 1) {
        steppedFrom.current = current.key;
        navigate(-1);
      } else if (background && !fromStart) navigate(-depth);
      else if (depth > 1) {
        setUnwindFrom(current.key);
        navigate(-(depth - 1));
      } else if (background) {
        navigate(background, { replace: true, state: background.state });
      } else navigate("/", { replace: true });
    });
  }, [closingId, taskId, navigate]);

  const panel = useMemo<ModalController<string>>(
    () => ({
      isOpen,
      payload: shownId ?? undefined,
      open: () => undefined,
      close: () => {
        closingByBack.current = false;
        setClosingId(taskId);
      },
    }),
    [isOpen, shownId, taskId],
  );
  // NOTE: Discard drops what the body holds, whether or not the navigation that follows leaves the
  // task (a link to another of its places keeps it mounted).
  const discardBody = useCallback(() => setBodyRun((run) => run + 1), []);
  const closeByBack = useCallback(() => {
    closingByBack.current = true;
    setClosingId(taskId);
  }, [taskId]);

  return (
    <Modal
      modal={panel}
      variant="side"
      fullWidth={expanded}
      routed
      headerActions={
        <>
          {shownId !== null && <CopyTaskLink taskId={shownId} />}
          {headerActions}
          <ExpandToggle
            expanded={expanded}
            onToggle={() => setExpanded((full) => !full)}
          />
        </>
      }
      onBackClose={closeByBack}
      onDiscard={discardBody}
      title={
        titleGone
          ? t("task.panel.notFound", "Task not found")
          : isTemporaryId(titleId)
            ? t("task.panel.titleQueued", "Task not synced yet")
            : t("task.panel.title", "Task #{{id}}", { id: titleId })
      }
    >
      {shownId !== null && (
        <>
          {/* NOTE: the panel covers the shell and hides it from assistive technology, so it says
              itself that there is no connection and how old the copy it shows is (Codex r6 on
              #437). */}
          <OfflineBanner />
          {onGuardChange && <PanelGuardPublisher onReady={onGuardChange} />}
          <CommentSaveQueues.Provider value={saveQueues}>
            <Fragment key={bodyRun}>{renderBody(shownId)}</Fragment>
          </CommentSaveQueues.Provider>
        </>
      )}
    </Modal>
  );
}
