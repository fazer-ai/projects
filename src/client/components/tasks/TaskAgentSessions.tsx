import { ExternalLink, RotateCw, Settings, Terminal } from "lucide-react";
import { type MouseEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { AgentClientIcon } from "@/client/components/agents/AgentClientIcon";
import { Button, buttonClasses } from "@/client/components/Button";
import type { ConfirmPayload } from "@/client/components/ConfirmDialog";
import { CopyButton } from "@/client/components/CopyButton";
import { DataBoundary } from "@/client/components/DataBoundary";
import { type ModalController, useLeaveModal } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { SessionCopyMenu } from "@/client/components/tasks/SessionCopyMenu";
import { useMe } from "@/client/contexts/MeContext";
import {
  useAfterHold,
  useLiveHold,
  useLiveSignal,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { useNow } from "@/client/hooks/useNow";
import { useResource } from "@/client/hooks/useResource";
import {
  type AgentSession,
  fetchAgentSessions,
  fetchResumeTemplates,
  removeAgentSession,
} from "@/client/lib/agentSessions";
import { shortDateTime } from "@/client/lib/taskDates";
import { newKey } from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";
import {
  platformOfUserAgent,
  renderResumeCommand,
  resumeTemplateFor,
} from "@/shared/agent-sessions";

// NOTE: fazer-ai/projects#1033 (docs/agent-sessions.md). The agent conversations of the person that
// touched this task, the newest first, each with the command that reopens it (or its address, for
// a session that has one). Nobody else's sessions ever reach this list, and it draws nothing while
// there are none: most tasks never had an agent on them.

const CLIENT_NAMES = new Map([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
]);

// NOTE: a Map, so a client named `constructor` is its own name, not an inherited property.
export function clientName(client: string): string {
  return CLIENT_NAMES.get(client) ?? client;
}

// NOTE: how many sessions the list shows at first, and how many more each "Show more" adds.
const PAGE = 20;

// NOTE: the last two folders of the directory, which is what tells two checkouts apart; a click (or
// Enter) on it shows the whole path.
// NOTE: "5 min ago", "3 h ago", "2 days ago" in the page's language.
export function relativeTime(
  iso: string,
  language: string,
  nowMs: number,
): string {
  // NOTE: always in the past: the page's clock ticks every few seconds, and a session seen since its
  // last tick would read "in 20 seconds" (Codex r2 on #1043).
  const diff = Math.min(0, (new Date(iso).getTime() - nowMs) / 1000);
  const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  const abs = Math.abs(diff);
  if (abs < 60) return format.format(Math.round(diff), "second");
  if (abs < 3600) return format.format(Math.round(diff / 60), "minute");
  if (abs < 86400) return format.format(Math.round(diff / 3600), "hour");
  return format.format(Math.round(diff / 86400), "day");
}

// NOTE: what the menu shows in full: the address or the command, then the folder and the session id
// when that first line does not already carry them, so two sessions with the same short folder can
// be told apart without copying anything (Codex r3 on #1043).
export function previewsOf(
  session: { url: string | null; cwd: string | null; sessionId: string },
  command: string | null,
): string[] {
  const first = session.url ?? command;
  const lines = first ? [first] : [];
  if (session.cwd && !first?.includes(session.cwd)) lines.push(session.cwd);
  if (!first?.includes(session.sessionId)) lines.push(session.sessionId);
  return lines;
}

export function shortCwd(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…/${parts.slice(-2).join("/")}`;
}

export function TaskAgentSessions({
  taskId,
  confirm,
}: {
  taskId: string;
  confirm: ModalController<ConfirmPayload>;
}) {
  const navigate = useNavigate();
  const leave = useLeaveModal();
  // NOTE: the setup link leaves the task panel for Settings, so a plain click asks first when the
  // panel holds a draft (`useLeaveModal`, docs/unsaved-changes.md), as SessionCopyMenu's links do; a
  // modified click (a new tab) is the browser's (Codex r1 on #1058).
  const leaveToSetup = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    leave(() => navigate("/settings/agents"));
  };
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const { showToast } = useToast();
  const headingId = useId();
  // NOTE: the newest page is the live one, reread on every change; "Show more" appends the next page
  // once, so the rows already on screen stay put while it loads and if it fails (Codex r2 on #1037).
  const sessions = useResource(
    () => fetchAgentSessions(taskId, { limit: PAGE, offset: 0 }),
    [taskId],
  );
  const [older, setOlder] = useState<AgentSession[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  // NOTE: the older pages are dropped, with any one still loading, when the list they continue
  // changed: an `agent-sessions.changed` for this task (a row added, removed or edited anywhere in
  // it), or a newest page whose rows or total differ from the last one (Codex r3 on #1037: a row
  // added or removed shifts every offset after it). The person asks for them again. A reread of
  // the views that found the same page, which every unrelated task change causes, keeps them
  // (Codex r4 on #1037).
  const generation = useRef(0);
  const dropOlder = () => {
    generation.current += 1;
    setOlder([]);
    setLoadingMore(false);
  };
  // NOTE: the ids in order and the total, which is what the offsets of the older pages depend on; a
  // touch that only moved the newest row's `lastSeenAt` leaves them (Codex r5 on #1037).
  const signature = sessions.data
    ? `${sessions.data.total}|${sessions.data.data.map((row) => row.id).join(",")}`
    : null;
  const lastSignature = useRef<string | null>(null);
  useEffect(() => {
    if (signature === null) return;
    if (lastSignature.current !== null && lastSignature.current !== signature) {
      dropOlder();
    }
    lastSignature.current = signature;
  });
  useTasksLive(sessions.reload);
  // NOTE: a session linked, written or removed, from any tab or agent, reaches only its owner. The
  // reread waits out a 429's hold like every live read, the events that arrive meanwhile are one
  // pending reread, and a reread that met a new hold is asked for again once it ends (Codex r7 on
  // #1037).
  // `afterHold` runs at once when nothing holds, so the marker is kept only for a reread that is
  // still waiting, never written over one that already started, and the chain stops when the panel
  // goes (Codex r8 on #1037).
  const afterHold = useAfterHold();
  const heldMs = useLiveHold();
  // A burst (a bulk link announces up to 200 tasks) is one read in flight plus one more after it,
  // never a read per event (Codex r3 on #1040).
  const pendingReread = useRef<(() => void) | null>(null);
  const inFlight = useRef(false);
  const again = useRef(false);
  const mounted = useRef(true);
  const reread = useRef<() => void>(() => {});
  reread.current = () => {
    if (!mounted.current) return;
    if (inFlight.current) {
      again.current = true;
      return;
    }
    if (pendingReread.current) return;
    let started = false;
    const cancel = afterHold(() => {
      started = true;
      pendingReread.current = null;
      if (!mounted.current) return;
      inFlight.current = true;
      dropOlder();
      void sessions.reload().then(() => {
        inFlight.current = false;
        if (!mounted.current) return;
        if (again.current || heldMs() > 0) {
          again.current = false;
          reread.current();
        }
      });
    });
    if (!started) pendingReread.current = cancel;
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pendingReread.current?.();
      pendingReread.current = null;
    };
  }, []);
  useLiveSignal((signal) => {
    if (signal.type !== "agent-sessions.changed") return;
    // NOTE: an empty panel also hangs on the person's sessions anywhere (`anyRecorded`), so a change
    // on another task rereads it, and so does one still loading, whose answer may predate the change
    // (a read in flight takes it as the one more after it): a list with rows is about this task
    // alone (Codex r1, r2 and r4 on #1040).
    if (
      signal.taskId === taskId ||
      (sessions.data?.total ?? 0) === 0 ||
      inFlight.current
    ) {
      reread.current();
    }
  });
  // NOTE: the person's templates are read only once a row needs a command: most panels show no
  // session, or only sessions with an address (Codex r7 on #1037).
  const needsCommand =
    (sessions.data?.data.some((session) => !session.url) ?? false) ||
    older.some((session) => !session.url);
  const templates = useResource(fetchResumeTemplates, [], {
    enabled: needsCommand,
  });
  const [showReads, setShowReads] = useState(false);
  // NOTE: "5 min ago" moves with the page's clock while the panel stays open (Codex r1 on #1043).
  const nowMs = useNow();
  const platform = platformOfUserAgent(
    typeof navigator === "undefined" ? "" : navigator.userAgent,
  );

  const heading = (
    <h3
      id={headingId}
      className="flex items-center gap-2 text-sm font-medium text-text-primary"
    >
      <Terminal className="h-4 w-4 text-text-muted" aria-hidden="true" />
      {t("task.agentSessions.title", "Agent sessions")}
    </h3>
  );

  // NOTE: a read that failed is not an empty list: it says so, with a retry. A list still loading
  // draws nothing, as an empty one does, since most tasks never had an agent on them.
  if (!sessions.data) {
    if (!sessions.error) return null;
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        {heading}
        <DataBoundary
          loading={false}
          error
          bare
          errorStatus={sessions.error.status}
          errorLabel={t(
            "task.agentSessions.loadFailed",
            "Could not load the agent sessions.",
          )}
          onRetry={() => void sessions.reload()}
        >
          {null}
        </DataBoundary>
      </section>
    );
  }
  const newest = sessions.data.data;
  const shownIds = new Set(newest.map((session) => session.id));
  const list = [
    ...newest,
    ...older.filter((session) => !shownIds.has(session.id)),
  ];
  // NOTE: the person never had a session recorded anywhere in the organization: the panel says how
  // to start, once per task panel, until the first one lands (fazer-ai/projects#1033).
  if (list.length === 0) {
    if (sessions.data.anyRecorded) return null;
    return (
      <section
        aria-labelledby={headingId}
        className="flex flex-col gap-1.5"
        data-agent-sessions-empty
      >
        {heading}
        <p className="text-sm text-text-secondary">
          {t(
            "task.agentSessions.emptyIntro",
            "The Claude Code and Codex conversations that work on this task show up here, with the command that reopens each one, once your agent's client records them.",
          )}
        </p>
        {/* NOTE: fazer-ai/projects#1034. Recording is the plugin's job now: the link goes to Settings →
            Agents, where the connect card installs it per client (the same steps as `agent_setup`). */}
        <Link
          to="/settings/agents"
          onClick={leaveToSetup}
          className="inline-flex items-center gap-1.5 self-start text-sm font-medium text-accent hover:underline"
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
          {t(
            "task.agentSessions.emptyGuide",
            "How to set up session recording",
          )}
        </Link>
      </section>
    );
  }
  const wrote = list.filter((session) => session.wrote);
  const manyAgents =
    new Set(list.map((session) => session.agent.handle)).size > 1;
  const listCls =
    "flex flex-col divide-y divide-border rounded-md border border-border";
  const reads = list.filter((session) => !session.wrote);
  const more = sessions.data.total - list.length;

  const loadMore = async () => {
    const asked = generation.current;
    setLoadingMore(true);
    try {
      const page = await fetchAgentSessions(taskId, {
        limit: PAGE,
        offset: list.length,
      });
      if (asked !== generation.current) return;
      // NOTE: a page that only repeats rows on screen means the list moved under the offsets (a
      // touch moved an older row to the top, which sends no event): the older pages go, the
      // newest is read again, and "Show more" continues from there (Codex r7 on #1037).
      // An empty page while the list promised more means rows left under the offsets (one removed
      // with its event missed): the same recovery, with the newest page's total read again (Codex
      // r9 on #1037).
      const onScreen = new Set(list.map((session) => session.id));
      const fresh = page.data.filter((session) => !onScreen.has(session.id));
      if (fresh.length === 0) {
        dropOlder();
        void sessions.reload();
        return;
      }
      setOlder((current) => {
        const known = new Set(current.map((session) => session.id));
        return [
          ...current,
          ...fresh.filter((session) => !known.has(session.id)),
        ];
      });
    } catch (error) {
      if (asked !== generation.current) return;
      showToast(
        errorMessage(
          t,
          error,
          t(
            "task.agentSessions.loadMoreFailed",
            "Could not load the older sessions.",
          ),
        ),
        "error",
      );
    } finally {
      if (asked === generation.current) setLoadingMore(false);
    }
  };
  const remove = (session: AgentSession) => {
    // NOTE: one key for this confirmation, every retry included: a removal whose answer was lost
    // replays as removed instead of answering 404 (Codex r9 on #1037).
    const key = newKey();
    confirm.open({
      title: t("task.agentSessions.removeTitle", "Remove this session?"),
      message: t(
        "task.agentSessions.removeMessage",
        "The {{client}} session leaves this task's list. The conversation itself is not touched, and its next call on the task brings it back.",
        { client: clientName(session.client) },
      ),
      confirmLabel: t("task.agentSessions.remove", "Remove"),
      danger: true,
      onConfirm: async () => {
        try {
          await removeAgentSession(session.id, key);
          setOlder((current) => current.filter((row) => row.id !== session.id));
          await sessions.reload();
        } catch (error) {
          showToast(
            errorMessage(
              t,
              error,
              t(
                "task.agentSessions.removeFailed",
                "Could not remove the session.",
              ),
            ),
            "error",
          );
          throw error;
        }
      },
    });
  };

  // NOTE: one session (fazer-ai/projects#1042, the layout Gabriel picked among four): the title the
  // person gave it (or the client's name) and how long ago it was seen, then the folder and the
  // actions. The whole command, the other copies, the edit link, the removal and the agent live in
  // the chevron's menu, so the row stays two lines from a phone up.
  const row = (session: AgentSession) => {
    // NOTE: the command waits for the person's templates: an empty map is "the defaults", and
    // copying a default the person replaced would run the wrong command. A client with no template
    // (or one that does not render) copies the session id as it is, never a command made of it.
    const template = templates.data
      ? resumeTemplateFor(session.client, templates.data, platform)
      : null;
    // NOTE: a session with an address opens it and has no command, whatever else the list holds:
    // the templates are read only for rows without one (Codex r1 on #1043).
    const command =
      template === null || session.url
        ? null
        : renderResumeCommand(template, session, platform);
    const copyId = templates.data !== undefined && command === null;
    const seen = shortDateTime(
      String(session.lastSeenAt),
      i18n.language,
      timezone,
    );
    const agentName = session.agent.name ?? session.agent.handle;
    const main = session.url ? (
      <a
        href={session.url}
        target="_blank"
        rel="noreferrer noopener"
        className={cn(buttonClasses("secondary", "sm"), "rounded-r-none")}
      >
        <ExternalLink className="h-4 w-4" aria-hidden="true" />
        {t("task.agentSessions.open", "Open")}
      </a>
    ) : command !== null ? (
      <CopyButton
        value={command}
        label={t(
          "task.agentSessions.copyCommand",
          "Copy the command that reopens this session: {{command}}",
          { command },
        )}
        className="rounded-r-none"
      />
    ) : copyId ? (
      <CopyButton
        value={session.sessionId}
        label={t("task.agentSessions.copyId", "Copy the session ID: {{id}}", {
          id: session.sessionId,
        })}
        text={t("task.agentSessions.copyIdShort", "Copy session ID")}
        className="rounded-r-none"
      />
    ) : templates.error ? (
      <Button
        size="sm"
        variant="secondary"
        className="rounded-r-none"
        onClick={() => void templates.reload()}
      >
        <RotateCw aria-hidden="true" />
        {t("task.agentSessions.retryTemplatesShort", "Retry")}
      </Button>
    ) : (
      <Button
        size="sm"
        variant="secondary"
        className="rounded-r-none"
        disabled
        loading
      >
        {t("task.agentSessions.copy", "Copy")}
      </Button>
    );
    return (
      <li
        key={session.id}
        className="flex flex-col gap-1 px-3 py-2 text-sm"
        data-agent-session={session.id}
      >
        <div className="flex min-w-0 items-center gap-2">
          <AgentClientIcon client={session.client} />
          <span className="min-w-0 flex-1 truncate font-medium text-text-primary">
            {session.title ?? clientName(session.client)}
          </span>
          {manyAgents && (
            <span className="max-w-32 shrink-0 truncate text-xs text-text-muted">
              {agentName}
            </span>
          )}
          <span className="shrink-0 text-xs text-text-muted">
            {relativeTime(String(session.lastSeenAt), i18n.language, nowMs)}
          </span>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-text-secondary">
            {session.cwd
              ? shortCwd(session.cwd)
              : t("task.agentSessions.noFolder", "no folder")}
          </span>
          <div className="inline-flex shrink-0">
            {main}
            <SessionCopyMenu
              command={command}
              cwd={session.cwd}
              sessionId={session.sessionId}
              clientLabel={clientName(session.client)}
              heading={session.title}
              previews={previewsOf(session, command)}
              onRemove={() => remove(session)}
              footer={`${agentName} · ${clientName(session.client)} · ${t(
                "task.agentSessions.lastSeen",
                "last seen {{when}}",
                { when: seen },
              )}`}
            />
          </div>
        </div>
        {/* NOTE: the failure on its own line, which wraps, and a short Retry beside the folder, so
            the row still fits a narrow panel (Codex r3 on #1043). */}
        {!session.url && templates.error && (
          <p className="text-xs text-error">
            {t(
              "task.agentSessions.templatesFailed",
              "Could not load your commands.",
            )}
          </p>
        )}
      </li>
    );
  };

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2"
      data-agent-sessions-section
    >
      {heading}
      {wrote.length > 0 && <ul className={listCls}>{wrote.map(row)}</ul>}
      {reads.length > 0 && (
        <>
          <Button
            size="sm"
            variant="ghost"
            className="self-start"
            aria-expanded={showReads}
            onClick={() => setShowReads((open) => !open)}
          >
            {showReads
              ? t(
                  "task.agentSessions.hideReads",
                  "Hide the sessions that only read it",
                )
              : t(
                  "task.agentSessions.showReads",
                  "Also read by {{count}} sessions",
                  { count: reads.length },
                )}
          </Button>
          {showReads && <ul className={listCls}>{reads.map(row)}</ul>}
        </>
      )}
      {more > 0 && (
        <Button
          size="sm"
          variant="ghost"
          className="self-start"
          loading={loadingMore}
          onClick={() => void loadMore()}
        >
          {t("task.agentSessions.showMore", "Show {{count}} older sessions", {
            count: Math.min(PAGE, more),
          })}
        </Button>
      )}
    </section>
  );
}
