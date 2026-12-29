import {
  Archive,
  CloudOff,
  FolderX,
  GitMerge,
  MessageSquare,
  RotateCw,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import {
  Badge,
  Card,
  DataBoundary,
  EmptyState,
  PageContainer,
  Skeleton,
} from "@/client/components";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { MarkdownView } from "@/client/components/MarkdownView";
import {
  Modal,
  type ModalController,
  useGuardedAction,
} from "@/client/components/Modal";
import { NotificationBell } from "@/client/components/notifications/NotificationBell";
import { ProjectAccessBadge } from "@/client/components/projects/ProjectAccessMarker";
import {
  type MergedFromState,
  useProjectActions,
} from "@/client/components/projects/ProjectActions";
import { ProjectGlyph } from "@/client/components/projects/ProjectGlyph";
import { ProjectMenuButton } from "@/client/components/projects/ProjectMenu";
import { useToast } from "@/client/components/Toast";
import { ProjectComments } from "@/client/components/tasks/TaskComments";
import { ProjectFollowers } from "@/client/components/tasks/TaskFollowers";
import { usePageTrail } from "@/client/contexts/PageTrailContext";
import { useProjectTree } from "@/client/contexts/ProjectTreeContext";
import { useQuickCaptureTarget } from "@/client/contexts/QuickCaptureContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useOfflineScreen } from "@/client/hooks/useOfflineScreen";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { api } from "@/client/lib/api";
import { useDeepLink } from "@/client/lib/deepLink";
import {
  accessSourceTitle,
  isInbox,
  isProjectId,
  type ProjectDetail,
  projectHref,
} from "@/client/lib/projects";
import {
  fillsPage,
  PROJECT_BOARD_DEFAULTS,
  parseBoardQuery,
  projectFilter,
} from "@/client/lib/taskBoard";
import { useTaskNavigation } from "@/client/lib/taskLinks";
import { afterHistorySettles } from "@/client/lib/unsavedGuard";
import { cn } from "@/client/lib/utils";
import { hasAutolinkLiteral } from "@/shared/autolinkLiteral";
import {
  COMMENTS_FRAGMENT,
  MARKDOWN_ANCHOR_PREFIX,
  parseFragment,
} from "@/shared/deepLinks";
import { markdownToText } from "@/shared/markdown";

// NOTE: the collapsed description is its first line as plain text, never `MarkdownView` cropped by
// CSS or char-sliced markdown source: either would risk cutting mid-syntax (`**bo`, a half-finished
// link) and rendering it back broken. One line, truncated by CSS, which is the subtitle's whole
// budget (#81).
function descriptionSummary(markdown: string): string {
  return markdownToText(markdown).trim().split("\n")[0] ?? "";
}

type LoadState =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "error"; httpStatus: number | null }
  // NOTE: `requested` is the address's id as it was asked for: `/p/008` answers project "8".
  | { status: "ready"; project: ProjectDetail; requested: string };

function mergedFromOf(state: unknown): MergedFromState["mergedFrom"] | null {
  const value = (state as Partial<MergedFromState> | null)?.mergedFrom;
  return value &&
    typeof value.id === "string" &&
    typeof value.title === "string"
    ? value
    : null;
}

function ProjectPageSkeleton() {
  return (
    <div className="flex flex-col gap-3">
      <Skeleton className="h-7 w-72" />
      <Skeleton className="h-8 w-64" />
      <Skeleton className="h-48 w-full" />
    </div>
  );
}

// NOTE: plain text by allowlist, never by comparing the summary with the source: that comparison
// let through an indent (a code block), `~struck~` and `&#x1F680;`, each rendered as something the
// plain line is not (Codex r1 and r2 on #147). Letters, digits and their marks in any script,
// spaces, and punctuation markdown does nothing with in the middle of a line. Anything else (a
// markup character, an entity, an emoji, `@` for a mention) keeps "Show more": wrongly keeping the
// control costs a click, wrongly dropping it hides formatting. A line may not start with a space
// (an indent) or open a list (`-`, `1.`, `1)`). A bare address is formatting too: shown whole as
// text, its link could not be reached (fazer-ai/projects#289).
const PLAIN_LINE = /^[\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M} .,;:!?'"()/-]*$/u;
const LIST_OPENER = /^\d+[.)](?:\s|$)/;

// NOTE: one muted line under the title, truncated; a click opens the whole description in place
// and "Show less" folds it back. Without a description it takes no space at all: adding one is in
// the "⋯" menu, with renaming, the color and the rest (#81). A description the line already shows
// whole offers neither, and is that line as text: one line of plain text (`PLAIN_LINE`) that the
// truncation does not cut. The cut is measured on a hidden copy of the line, so it is known while the description is
// open too, and a remote edit that shortens an open description closes it (#143).
function Description({ project }: { project: ProjectDetail }) {
  const { t } = useTranslation();
  const text = project.description ?? "";
  const summary = descriptionSummary(text);
  // NOTE: only blank lines are dropped from the start: an indent there is markdown.
  const source = text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  const plain =
    PLAIN_LINE.test(source) &&
    !LIST_OPENER.test(source) &&
    !hasAutolinkLiteral(source);
  const probeRef = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  const measure = useCallback(() => {
    const probe = probeRef.current;
    setCut(probe ? probe.scrollWidth > probe.clientWidth : false);
  }, []);
  // NOTE: a callback ref, since the copy is remounted whenever the description switches between
  // its collapsed, open and whole forms, and the width to watch is the new one's.
  const observerRef = useRef<ResizeObserver | null>(null);
  const attachProbe = useCallback(
    (node: HTMLSpanElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      probeRef.current = node;
      if (!node) return;
      measure();
      if (typeof ResizeObserver === "undefined") return;
      observerRef.current = new ResizeObserver(measure);
      observerRef.current.observe(node);
    },
    [measure],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: `summary` is the trigger: new text in a copy of the same width fires no resize
  useLayoutEffect(measure, [measure, summary]);
  const expandable = !plain || cut;
  const [open, setOpen] = useState(false);
  const bodyId = `project-description-${project.id}`;
  // NOTE: the button pressed goes away (the summary becomes the text, "Show less" becomes the
  // summary), so the focus moves to the one that takes its place, not to the body.
  const moveFocus = useRef(false);
  const summaryRef = useRef<HTMLButtonElement>(null);
  const lessRef = useRef<HTMLButtonElement>(null);
  // NOTE: the description's control ("Show more" or "Show less") goes away when another client's
  // edit shortens it to a line shown whole (#143); a focus it held would fall to the page, so it
  // moves to that line instead. The mark is set while one of the two holds the focus: removing the
  // focused button fires no blur (measured in Chromium), so it still stands then, and any focus that
  // leaves them clears it, so a reader who went elsewhere keeps their focus (Codex r1 on #147).
  const controlFocused = useRef(false);
  const markFocus = {
    onFocus: () => {
      controlFocused.current = true;
    },
    onBlur: () => {
      controlFocused.current = false;
    },
  };
  const wholeRef = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    if (expandable || !controlFocused.current) return;
    controlFocused.current = false;
    wholeRef.current?.focus();
  }, [expandable]);
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    (open ? lessRef : summaryRef).current?.focus();
  }, [open]);
  const toggle = (next: boolean) => {
    moveFocus.current = true;
    setOpen(next);
  };
  if (!text.trim()) return null;

  // NOTE: the hidden copy of the collapsed line, as wide and as styled as it, that says whether the
  // truncation cuts it. Its text is CSS content, not a text node, so the page never holds the
  // description twice (for find in page, or a query by text).
  const probe = plain ? (
    <span
      ref={attachProbe}
      aria-hidden="true"
      data-description-probe=""
      data-text={summary}
      className="pointer-events-none invisible absolute inset-x-0 top-0 block max-w-3xl truncate px-1 text-sm before:content-[attr(data-text)]"
    />
  ) : null;

  if (!expandable) {
    return (
      <div className="relative w-full">
        {probe}
        <p
          ref={wholeRef}
          tabIndex={-1}
          className="block w-full max-w-3xl truncate rounded px-1 text-sm text-text-muted"
        >
          {summary}
        </p>
      </div>
    );
  }

  if (!open) {
    // NOTE: a description with no text to show (only an image, a rule) still needs a name for its
    // button, or it is an empty control a screen reader announces as just "button".
    return (
      <div className="relative w-full">
        {probe}
        <button
          ref={summaryRef}
          type="button"
          onClick={() => toggle(true)}
          {...markFocus}
          aria-expanded={false}
          className={cn(
            "block w-full max-w-3xl truncate rounded px-1 text-left text-sm text-text-muted transition-colors hover:text-text-secondary",
            { italic: !summary },
          )}
        >
          {summary || t("projects.page.showDescription", "Show description")}
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex max-w-3xl shrink-0 flex-col items-start gap-1 px-1">
      {probe}
      {/* NOTE: capped with its own scroll, so a long description never eats the board's height
          (the Kanban's columns fill what is left of the page and collapsed to nothing under one
          taller than the screen). Focusable and named, so the keyboard can scroll it too. */}
      <section
        id={bodyId}
        aria-label={t("projects.page.description", "Description")}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
        tabIndex={0}
        className="max-h-[40vh] w-full overflow-y-auto text-sm text-text-secondary"
      >
        <MarkdownView markdown={text} />
      </section>
      <button
        ref={lessRef}
        type="button"
        onClick={() => toggle(false)}
        {...markFocus}
        aria-expanded
        aria-controls={bodyId}
        className="rounded text-sm text-accent hover:underline"
      >
        {t("projects.page.showLess", "Show less")}
      </button>
    </div>
  );
}

// NOTE: one line (#81): the color dot, the title, the Private/Archived badges and the "⋯" menu,
// which holds everything the header used to spread out (rename, color, description, move, merge,
// archive and unarchive, sharing, delete). The ancestors are in the app header, not here.
function ProjectHeader({
  project,
  onOpenComments,
}: {
  project: ProjectDetail;
  onOpenComments: () => void;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const actions = useProjectActions();
  const archived = project.archivedAt !== null;

  return (
    <header className="flex min-w-0 flex-col gap-0.5">
      <div className="flex min-w-0 items-center gap-2">
        <ProjectGlyph project={project} size="md" />
        <h1 className="min-w-0 truncate text-lg font-semibold text-text-primary">
          {projectTitle(project)}
        </h1>
        <ProjectAccessBadge
          node={project}
          from={accessSourceTitle(project.path, project)}
          className="shrink"
        />
        {archived && (
          <Badge
            variant="warning"
            className="inline-flex shrink-0 items-center gap-1"
          >
            <Archive aria-hidden="true" className="h-3 w-3" />
            {t("projects.page.archived", "Archived")}
          </Badge>
        )}
        <ProjectMenuButton
          node={project}
          description={{
            exists: !!project.description,
            edit: () => actions.editDescription(project),
          }}
          className="h-7 w-7"
        />
        <button
          type="button"
          onClick={onOpenComments}
          aria-label={t("projects.comments.open", "Comments")}
          className="ml-auto flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          <MessageSquare aria-hidden="true" className="h-4 w-4" />
          <span className="hidden sm:inline">
            {t("projects.comments.open", "Comments")}
          </span>
        </button>
      </div>
      {/* NOTE: keyed by the project, not its text: a reread that brings another client's edit
          updates the text in place and keeps the reader's open or folded state (#137). */}
      <Description key={project.id} project={project} />
    </header>
  );
}

// NOTE: fazer-ai/projects#475. The sub-projects right below this one, each opening its own page:
// otherwise the sidebar's tree is the only way to reach them, and on a phone it is folded away.
// The list is the detail's (`children`), which the API fills with what this reader sees, so it
// follows `projects.changed` with the rest of the detail. Archived ones are left out, as the tree
// leaves them out by default: this page has no control of its own to show them.
// NOTE: whether the project has a sub-project this reader sees and that is not archived, the same
// list `Subprojects` shows: only then does its board offer "Include subprojects" (#1236).
function hasSubprojects(project: ProjectDetail): boolean {
  return (project.children ?? []).some((child) => child.archivedAt === null);
}

function Subprojects({ project }: { project: ProjectDetail }) {
  const { t } = useTranslation();
  // NOTE: a detail read from somewhere that predates the field (the offline cache keeps a project's
  // answer for days, Codex r1 on #487) has no list, and reads as none.
  const shown = (project.children ?? []).filter(
    (child) => child.archivedAt === null,
  );
  if (shown.length === 0) return null;
  const label = t("projects.page.subprojects", "Sub-projects");
  return (
    <nav aria-label={label} className="flex min-w-0 flex-col gap-1.5">
      <h2 className="text-xs font-medium text-text-muted">{label}</h2>
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {shown.map((child) => (
          <li key={child.id} className="max-w-full min-w-0">
            <Link
              to={projectHref(child.id)}
              className="flex min-w-0 items-center gap-1.5 rounded-md border border-border bg-bg-secondary px-2 py-1 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
            >
              <ProjectGlyph project={child} />
              <span className="min-w-0 truncate">{child.title}</span>
              <span
                className="shrink-0 text-xs text-text-muted tabular-nums"
                aria-hidden="true"
              >
                {child.openCount}
              </span>
              <span className="sr-only">
                {child.openCount === 0
                  ? t("projects.tree.noOpenTasks", "no open tasks")
                  : t("projects.tree.openCount", "{{count}} open tasks", {
                      count: child.openCount,
                    })}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

// NOTE: fazer-ai/projects#340. The project's own thread, in a sheet on the right edge like the task
// panel (full screen on a phone), whose open state is the address: `#comentarios` (its button) or
// `#c-<id>`, which opens it on that comment, where a notification of a comment on the project and a
// copied link land. Closing takes the fragment off. Any other fragment names nothing on a project,
// and the page says so once.
function ProjectCommentsSheet({ project }: { project: ProjectDetail }) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { showToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const { request, resolve } = useDeepLink();
  const fragment = parseFragment(location.hash);
  // NOTE: Discard drops the thread's drafts even when the sheet stays open (a link to another
  // comment of the project): the thread mounts afresh (Codex r13 on #392).
  const [threadRun, setThreadRun] = useState(0);
  // NOTE: the comment saves on their way outlive that fresh mount, so an edit after it waits for
  // them (Codex r18 on #392), as the task panel's do.
  const editQueue = useRef<Map<string, Promise<unknown>>>(new Map());
  const editKeys = useRef<Map<string, { key: string; body: string }>>(
    new Map(),
  );
  // NOTE: a footnote's anchor inside the thread (`#user-content-fn-1`) is a native same-document
  // navigation: the sheet that was open stays open on it, or the click closed the thread past its
  // guard (Codex r4 on #356).
  const wasOpen = useRef(false);
  const open =
    fragment?.kind === "comment" ||
    fragment?.kind === "comments" ||
    (wasOpen.current && location.hash.startsWith(`#${MARKDOWN_ANCHOR_PREFIX}`));
  wasOpen.current = open;
  const invalidKey =
    request &&
    request.target?.kind !== "comment" &&
    request.target?.kind !== "comments"
      ? request.key
      : undefined;
  const commentsKey =
    request?.target?.kind === "comments" ? request.key : undefined;
  useEffect(() => {
    if (commentsKey !== undefined) resolve(commentsKey);
  }, [commentsKey, resolve]);
  useEffect(() => {
    if (invalidKey === undefined) return;
    resolve(invalidKey);
    showToast(
      t("deepLink.notFound", "That link points to nothing here."),
      "info",
    );
  }, [invalidKey, resolve, showToast, t]);
  const reveal =
    request?.target?.kind === "comment"
      ? { key: request.key, commentId: request.target.commentId }
      : null;
  const locationRef = useRef(location);
  locationRef.current = location;
  // NOTE: closed here first, and the fragment comes off once the Back trap of a discarded draft has
  // landed its cleanup traversal, as TaskPanelHost does (docs/unsaved-changes.md; Codex r1 on #356:
  // replacing the entry before it buried the sentinel and Back reopened the thread).
  const [closingKey, setClosingKey] = useState<string | null>(null);
  const closing = closingKey !== null && closingKey === location.key;
  useEffect(() => {
    if (!closing) return;
    return afterHistorySettles(() => {
      const current = locationRef.current;
      navigate(
        { pathname: current.pathname, search: current.search },
        { replace: true, state: current.state },
      );
      // NOTE: the close is done once the fragment is off. Two entries a fresh tab made natively share
      // the key `default`, so a close left pending marked the one Back returns to as closing and
      // stripped it instead of reopening the thread (Codex r6 on #356).
      setClosingKey(null);
    });
  }, [closing, navigate]);
  const sheet = useMemo<ModalController<void>>(
    () => ({
      isOpen: open && !closing,
      payload: undefined,
      open: () => undefined,
      close: () => setClosingKey(locationRef.current.key),
    }),
    [open, closing],
  );
  return (
    // NOTE: `routed`: the sheet's open state is the address, so a link that leaves from inside it
    // (an author's card, "View tasks") closes it by navigating; closing it by hand first replaced the
    // destination with the project's address (Codex r5 on #356; docs/unsaved-changes.md).
    <Modal
      modal={sheet}
      routed
      variant="side"
      // NOTE: fazer-ai/projects#408. The sheet is a modal and covers the header's bell, so it carries
      // its own, as the task panel does (#389).
      headerActions={<NotificationBell />}
      onDiscard={() => setThreadRun((run) => run + 1)}
      title={t("projects.comments.title", "Comments on {{project}}", {
        project: projectTitle(project),
      })}
    >
      <SheetGuardPublisher />
      <div data-project-comments className="contents" />
      <ProjectComments
        key={threadRun}
        projectId={project.id}
        editQueueRef={editQueue}
        editKeysRef={editKeys}
        reveal={reveal}
        onRevealed={(key, found) => {
          resolve(key);
          if (found === false) {
            // NOTE: Codex r8 on #392. The thread opens at its top, as the task panel does, even
            // when the sheet was already open and scrolled.
            const scroller = document.querySelector<HTMLElement>(
              "[data-project-comments]",
            );
            for (let node = scroller; node; node = node.parentElement) {
              if (node.scrollHeight > node.clientHeight) {
                node.scrollTop = 0;
                break;
              }
            }
            showToast(
              t("deepLink.commentGone", "That comment was removed."),
              "info",
            );
          }
        }}
      />
      <ProjectFollowers projectId={project.id} />
    </Modal>
  );
}

// NOTE: the thread's drafts join the app's navigation gate while the sheet is open (Codex r3 on
// #356), as the task panel's do: a notification opened from the bell or the operating system asks
// before it takes the page elsewhere. The sheet's open state is the address, so the navigation the
// reader approves closes it.
function SheetGuardPublisher() {
  const guard = useGuardedAction();
  const gate = useTaskNavigation();
  useEffect(() => gate?.publishGuard(guard), [gate, guard]);
  return null;
}

function MergedNotice({
  from,
  onDismiss,
}: {
  from: MergedFromState["mergedFrom"];
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-md border border-info bg-info-soft px-2.5 py-1 text-sm text-text-primary sm:items-center"
    >
      <GitMerge
        aria-hidden="true"
        className="mt-0.75 h-3.5 w-3.5 shrink-0 text-info sm:mt-0"
      />
      {/* NOTE: one line from `sm` up; on a phone it wraps rather than cutting the sentence. */}
      <p className="min-w-0 flex-1 sm:truncate">
        {t(
          "projects.page.mergedNotice",
          "“{{title}}” was merged into this project, so its link now opens here.",
          { title: from.title },
        )}
      </p>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("common.dismiss", "Dismiss")}
        className="shrink-0 rounded p-0.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
      >
        <X aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

// NOTE: stays while the last reread of the project on screen failed, and leaves on the next one that
// works: a toast gone in seconds left the reader on stale data with nothing saying so after the
// first failure (#69).
function StaleNotice({ onRetry }: { onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-warning bg-warning-soft px-2.5 py-1 text-sm text-text-primary sm:items-center"
    >
      <CloudOff
        aria-hidden="true"
        className="mt-0.75 h-3.5 w-3.5 shrink-0 text-warning sm:mt-0"
      />
      <p className="min-w-0 flex-1">
        {t(
          "projects.page.staleNotice",
          "Could not refresh the project, so what you see may be out of date.",
        )}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-text-primary transition-colors hover:bg-bg-hover"
      >
        <RotateCw aria-hidden="true" className="h-3.5 w-3.5" />
        {t("common.retry", "Retry")}
      </button>
    </div>
  );
}

export function ProjectPage() {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { id } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { revision } = useProjectTree();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [noticeDismissed, setNoticeDismissed] = useState(false);
  const requestIdRef = useRef(0);
  const loadedIdRef = useRef<string | null>(null);
  // NOTE: the project on screen, and whether the last reread of it failed (#69). Every task
  // invalidation reads it again; a failure there used to swap the page for its error screen, which
  // unmounted the header and the board and lost a title typed in the board's "New task" row. Once
  // the project is on screen a failed reread keeps it and shows `StaleNotice` until a read succeeds
  // again. The error screen is for a project that never loaded; a 404 still means it is gone. The
  // notice renders only over a project on screen, and the read that puts one there clears it, so
  // the skeleton and "Project not found" need no reset of their own.
  const shownIdRef = useRef<string | null>(null);
  const [stale, setStale] = useState(false);
  const { layout } = parseBoardQuery(searchParams, PROJECT_BOARD_DEFAULTS);
  useOfflineScreen(layout === "list");
  const mergedFrom = mergedFromOf(location.state);

  const load = useCallback(async (projectId: string) => {
    const requestId = ++requestIdRef.current;
    // NOTE: A skeleton only for a project not on screen yet; a re-read after a write keeps the
    // current one visible until the answer replaces it.
    if (loadedIdRef.current !== projectId) {
      shownIdRef.current = null;
      setState({ status: "loading" });
    }
    const fail = (httpStatus: number | null) => {
      if (shownIdRef.current !== projectId) {
        setState({ status: "error", httpStatus });
        return;
      }
      setStale(true);
    };
    try {
      const { data, error } = await api.api.v1
        .projects({ id: projectId })
        .get();
      if (requestId !== requestIdRef.current) return;
      if (error?.status === 404) {
        loadedIdRef.current = projectId;
        shownIdRef.current = null;
        setState({ status: "missing" });
        return;
      }
      if (error || !data || !("path" in data)) {
        fail(error?.status ?? null);
        return;
      }
      loadedIdRef.current = projectId;
      shownIdRef.current = projectId;
      setStale(false);
      setState({ status: "ready", project: data, requested: projectId });
    } catch {
      if (requestId !== requestIdRef.current) return;
      fail(null);
    }
  }, []);

  // NOTE: `openCount` and `hasClosedTasks` on this detail come from the project's own tasks, and a
  // task write (create, complete, reopen, move) never bumps the tree's `revision` on its own, only
  // `invalidate()` here. Without this, a project the header still shows as "empty" (its stale
  // `openCount: 0`) stayed deletable through a newly created task, so "Delete" trashed it. The first
  // read waits for the socket (`fresh`), or the socket's open reads the project again (#113).
  const { fresh, invalidate } = useTasksLive(() =>
    isProjectId(id) ? load(id) : Promise.resolve(),
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision is a refetch trigger (a write made elsewhere in the app)
  useEffect(() => {
    if (!isProjectId(id)) {
      requestIdRef.current += 1;
      shownIdRef.current = null;
      setState({ status: "missing" });
      return;
    }
    // NOTE: a first read still waiting for the socket belongs to the address it was asked for; one
    // the reader already left must not land over the page that replaced it.
    let current = true;
    void fresh(() => (current ? load(id) : Promise.resolve()));
    return () => {
      current = false;
    };
  }, [id, load, revision, fresh]);

  // NOTE: a read still on its way when the reader leaves this project (another page, or another
  // project before its own read starts) answers for a project no longer on screen: its failure must
  // not toast over the page that replaced it (#69).
  // biome-ignore lint/correctness/useExhaustiveDependencies: id is the trigger, the cleanup forgets its reads
  useEffect(
    () => () => {
      requestIdRef.current += 1;
    },
    [id],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: the notice belongs to one redirect; a new project resets it
  useEffect(() => {
    setNoticeDismissed(false);
  }, [id]);

  // NOTE: the project last read, only while it is still the one the address names: in the render
  // right after a click on another project, before this page's own effect starts reading that one,
  // the old board would stay mounted and keep asking for its next pages (#102).
  const project =
    state.status === "ready" && state.requested === id ? state.project : null;
  const switching = state.status === "ready" && !project;
  // NOTE: the header's "New task" and `n` create here while this page is open; the personal project
  // is where they create anyway.
  useQuickCaptureTarget(
    project && !isInbox(project) && !project.merged
      ? { id: project.id, title: project.title }
      : null,
  );
  // NOTE: the header's breadcrumbs carry this project's ancestors (the page shows only its own
  // title), from this detail's `path`: it names archived ancestors too, which the sidebar's tree
  // leaves out while "Show archived" is off. Keyed to this project's own address, so the render
  // between a navigation and the next project's read never files the old trail under the new URL.
  usePageTrail(
    project && !project.merged
      ? {
          pathname: projectHref(project.id),
          crumbs: [
            ...project.path.map((ancestor) => ({
              label: ancestor.title,
              to: projectHref(ancestor.id),
              glyph: { color: ancestor.color, icon: ancestor.icon },
            })),
            {
              label: projectTitle(project),
              glyph: { color: project.color, icon: project.icon },
            },
          ],
        }
      : null,
  );

  // NOTE: A merged project is a redirect. `replace`, so Back skips it instead of landing on a page
  // that sends the reader forward again; the first source rides along in the history state so a
  // chain of merges still names the project that was asked for.
  useEffect(() => {
    if (!project?.mergedIntoId) return;
    const state: MergedFromState = {
      mergedFrom: mergedFrom ?? { id: project.id, title: project.title },
    };
    navigate(
      { pathname: projectHref(project.mergedIntoId), search: location.search },
      { replace: true, state },
    );
  }, [project, mergedFrom, navigate, location.search]);

  // NOTE: merged into a project this reader cannot see (fazer-ai/projects#371): there is nowhere
  // to send them, and the project is not one to work in any more, so it reads as one they cannot
  // open, which is what following the merge used to end on.
  const mergedAway = !!project && project.merged && !project.mergedIntoId;
  if (state.status === "missing" || mergedAway) {
    return (
      <PageContainer>
        <Card className="p-0">
          <EmptyState
            icon={FolderX}
            title={t("projects.page.notFound", "Project not found")}
            description={t(
              "projects.page.notFoundDescription",
              "It does not exist, was deleted, or is private and you are not a member.",
            )}
            action={
              <Link
                to="/"
                className="rounded-lg border border-border bg-bg-tertiary px-4 py-2 text-sm font-medium text-text-primary transition-colors hover:bg-bg-secondary"
              >
                {t("projects.page.goHome", "Go to the home page")}
              </Link>
            }
          />
        </Card>
      </PageContainer>
    );
  }

  return (
    <PageContainer
      size={fillsPage(layout) ? "full" : "wide"}
      className={cn("flex flex-col gap-3", {
        "h-full min-h-0": fillsPage(layout),
      })}
    >
      <DataBoundary
        loading={
          state.status === "loading" || switching || !!project?.mergedIntoId
        }
        error={state.status === "error"}
        errorStatus={state.status === "error" ? state.httpStatus : null}
        errorLabel={t("projects.page.loadError", "Could not load the project.")}
        onRetry={() => isProjectId(id) && load(id)}
        loadingLabel={t("projects.page.loading", "Loading the project…")}
        skeleton={<ProjectPageSkeleton />}
      >
        {project && (
          <>
            {mergedFrom && !noticeDismissed && (
              <MergedNotice
                from={mergedFrom}
                onDismiss={() => setNoticeDismissed(true)}
              />
            )}
            {/* NOTE: Retry reads again everything this page reads live (the project and the board),
                not only the project: the board's lists went stale in the same failures. */}
            {stale && <StaleNotice onRetry={() => void invalidate()} />}
            <ProjectHeader
              project={project}
              onOpenComments={() =>
                navigate(
                  {
                    pathname: location.pathname,
                    search: location.search,
                    hash: `#${COMMENTS_FRAGMENT}`,
                  },
                  { replace: true, state: location.state },
                )
              }
            />
            <Subprojects project={project} />
            <TaskBoard
              key={project.id}
              baseFilter={projectFilter(project.id)}
              defaults={PROJECT_BOARD_DEFAULTS}
              projectId={project.id}
              workflowId={project.workflowId}
              showProject={false}
              tabTitle={projectTitle(project)}
              neverHadTasks={project.openCount === 0 && !project.hasClosedTasks}
              subprojects={
                hasSubprojects(project)
                  ? { rootId: project.id, switchable: true }
                  : undefined
              }
            />
            <ProjectCommentsSheet
              key={`comments-${project.id}`}
              project={project}
            />
          </>
        )}
      </DataBoundary>
    </PageContainer>
  );
}
