import { Clock, ExternalLink, Folder, Hash, Terminal } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentClientIcon } from "@/client/components/agents/AgentClientIcon";
import { useToast } from "@/client/components/Toast";
import { Tooltip } from "@/client/components/Tooltip";
import { useMe } from "@/client/contexts/MeContext";
import { useNow } from "@/client/hooks/useNow";
import { useRowResumeTemplates } from "@/client/lib/agentSessions";
import {
  clientName,
  relativeTime,
  shortCwd,
} from "@/client/lib/agentSessionText";
import { shortDateTime } from "@/client/lib/taskDates";
import type { Task } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";
import {
  platformOfUserAgent,
  renderResumeCommand,
  resumeTemplateFor,
} from "@/shared/agent-sessions";

// NOTE: fazer-ai/projects#1237 (docs/agent-sessions.md, "On the task row"). The reader's latest
// session that wrote on the task, copied from the row without opening it: the command that reopens
// it, built as the task panel builds it, or its address when it has one.

export type RowSession = NonNullable<Task["lastAgentSession"]>;

type Action =
  | { kind: "open"; url: string }
  | { kind: "command"; value: string }
  | { kind: "id"; value: string }
  | { kind: "waiting" };

function actionOf(
  session: RowSession,
  templates: Record<string, string> | undefined,
): Action {
  if (session.url) return { kind: "open", url: session.url };
  // NOTE: an unread map is not "the defaults": copying a default the person replaced would run the
  // wrong command, so the row waits for them, as the panel's "Copy" does.
  if (templates === undefined) return { kind: "waiting" };
  const platform = platformOfUserAgent(
    typeof navigator === "undefined" ? "" : navigator.userAgent,
  );
  const template = resumeTemplateFor(session.client, templates, platform);
  const command =
    template === null ? null : renderResumeCommand(template, session, platform);
  // NOTE: a client with no command copies its session id as it is, never a command made of it.
  return command === null
    ? { kind: "id", value: session.sessionId }
    : { kind: "command", value: command };
}

// NOTE: what the chip and the row's menu both do. The templates are read as soon as a row has a
// session, so the click copies at once: Safari refuses a clipboard write that waited on the network.
export function useRowSessionAction(session: RowSession | null) {
  const { t } = useTranslation();
  const { me } = useMe();
  const { showToast } = useToast();
  // NOTE: a row read before another person signed in on this browser keeps the earlier reader's
  // session, which is never offered to the newcomer.
  const own = session !== null && session.ownerId === me?.user.id;
  const needsTemplates = own && !session.url;
  const shared = useRowResumeTemplates(me?.user.id, needsTemplates);
  if (!own) return null;
  const name = session.title ?? clientName(session.client);
  const where = session.cwd ? shortCwd(session.cwd) : null;
  const which = where ? `${name} · ${where}` : name;
  const action = actionOf(session, shared.templates);
  const copy = async (value: string, done: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showToast(done, "success");
    } catch {
      showToast(t("common.copyFailed", "Could not copy"), "error");
    }
  };
  const run = async () => {
    if (action.kind === "open") {
      window.open(action.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (action.kind === "command") {
      await copy(
        action.value,
        t("task.row.session.copiedCommand", "Command copied: {{which}}", {
          which,
        }),
      );
      return;
    }
    if (action.kind === "id") {
      await copy(
        action.value,
        t("task.row.session.copiedId", "Session ID copied: {{which}}", {
          which,
        }),
      );
      return;
    }
    // NOTE: still reading, or the read failed: say so at once and read them (again), since a copy
    // after the wait would not reach the clipboard in every browser. The next click copies.
    void shared.retry();
    showToast(
      t(
        "task.row.session.notReady",
        "Your resume commands were not loaded yet.",
      ),
      "error",
      { description: t("task.row.session.notReadyHint", "Try again.") },
    );
  };
  const label =
    action.kind === "open"
      ? t("task.row.session.open", "Open the session {{which}}", { which })
      : action.kind === "id"
        ? t("task.row.session.copyId", "Copy the session ID of {{which}}", {
            which,
          })
        : t(
            "task.row.session.copyCommand",
            "Copy the command that reopens {{which}}",
            { which },
          );
  const menuLabel =
    action.kind === "open"
      ? t("task.row.session.openItem", "Open agent session")
      : action.kind === "id"
        ? t("task.row.session.copyIdItem", "Copy agent session ID")
        : t("task.row.session.copyCommandItem", "Copy agent session command");
  const icon =
    action.kind === "open"
      ? ExternalLink
      : action.kind === "id"
        ? Hash
        : Terminal;
  const hint =
    action.kind === "open"
      ? t("task.row.session.hintOpen", "Click to open the session")
      : action.kind === "id"
        ? t("task.row.session.hintId", "Click to copy the session ID")
        : t("task.row.session.hintCommand", "Click to copy the command");
  return {
    run,
    label,
    menuLabel,
    icon,
    which,
    name,
    where,
    hint,
    session,
  };
}

type SessionAction = NonNullable<ReturnType<typeof useRowSessionAction>>;

// NOTE: the badge's "3h ago", the same words wherever the row names the session.
function useWhen(session: RowSession) {
  const { i18n } = useTranslation();
  const { timezone } = useMe();
  const nowMs = useNow();
  const iso = String(session.lastSeenAt);
  return {
    narrow: relativeTime(iso, i18n.language, nowMs, "narrow"),
    long: relativeTime(iso, i18n.language, nowMs),
    // NOTE: in the person's own zone, as the task panel says the same time (Codex r6 on #1245).
    at: shortDateTime(iso, i18n.language, timezone),
  };
}

// NOTE: Gabriel on #1245: the whole folder when it fits on one line, the last two folders when it
// would wrap. Measured on the open tooltip, whose width is fixed (keyed by the folder, so a new one
// is measured from the start).
function FittedFolder({ cwd }: { cwd: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!compact && el && el.scrollWidth > el.clientWidth) setCompact(true);
  });
  return (
    <span
      ref={ref}
      data-row-session-folder
      className="min-w-0 truncate font-mono"
    >
      {compact ? shortCwd(cwd) : cwd}
    </span>
  );
}

// NOTE: Gabriel on #1245: the tooltip is not short of room, so it says which session this is, where
// it ran, when it was last seen and what a click does.
function SessionTooltip({
  action,
  when,
}: {
  action: SessionAction;
  when: ReturnType<typeof useWhen>;
}) {
  const { t } = useTranslation();
  const { session } = action;
  return (
    <span data-row-session-tooltip className="flex flex-col gap-2 py-0.5">
      <span className="flex min-w-0 items-center gap-2">
        <AgentClientIcon client={session.client} className="h-4 w-4" />
        <span className="min-w-0 flex-1 truncate font-medium">
          {action.name}
        </span>
        {session.title && (
          <span className="shrink-0 text-text-muted">
            {clientName(session.client)}
          </span>
        )}
      </span>
      <span className="flex flex-col gap-1 text-text-secondary">
        <span className="flex min-w-0 items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 shrink-0 text-text-muted" />
          <span className="min-w-0 truncate">
            {t("task.row.session.seen", "last seen {{when}}", {
              when: when.long,
            })}
            <span className="text-text-muted">{` · ${when.at}`}</span>
          </span>
        </span>
        {session.cwd && (
          <span className="flex min-w-0 items-center gap-1.5">
            <Folder className="h-3.5 w-3.5 shrink-0 text-text-muted" />
            <FittedFolder key={session.cwd} cwd={session.cwd} />
          </span>
        )}
      </span>
      <span className="text-text-muted">{action.hint}</span>
    </span>
  );
}

// NOTE: the row menu's entry: the client's mark, what it does, and the badge's facts (which session,
// the short folder and the time), so a phone, which has no tooltip, still says which session it is.
export function RowSessionMenuBody({ action }: { action: SessionAction }) {
  const when = useWhen(action.session);
  return (
    <span
      data-row-session-item
      className="flex min-w-0 flex-1 items-start gap-2"
    >
      <AgentClientIcon
        client={action.session.client}
        className="mt-0.5 h-4 w-4 shrink-0"
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate">{action.menuLabel}</span>
          <span className="shrink-0 text-xs text-text-muted tabular-nums">
            {when.narrow}
          </span>
        </span>
        <span className="truncate text-xs text-text-muted">
          {action.name}
          {action.where && (
            <>
              {" · "}
              <span className="font-mono">{action.where}</span>
            </>
          )}
        </span>
      </span>
    </span>
  );
}

export function RowAgentSession({
  action,
  folded = false,
}: {
  action: SessionAction;
  // NOTE: the strip is short of room (`useLineFold`): the time goes, the client's mark stays.
  folded?: boolean;
}) {
  const { session } = action;
  const when = useWhen(session);
  return (
    <Tooltip
      content={<SessionTooltip action={action} when={when} />}
      contentClassName="w-80 max-w-[calc(100vw-2rem)]"
    >
      <button
        type="button"
        data-row-session
        aria-label={`${action.label}, ${when.narrow}`}
        onClick={(event) => {
          event.stopPropagation();
          void action.run();
        }}
        // NOTE: a Kanban card is picked up from anywhere on it; the chip keeps its own click.
        onPointerDown={(event) => event.stopPropagation()}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full bg-bg-hover px-1.5 py-0.5 transition-colors hover:bg-bg-tertiary hover:text-text-primary",
        )}
      >
        <AgentClientIcon client={session.client} className="h-3.5 w-3.5" />
        {!folded && (
          <span aria-hidden="true" className="tabular-nums">
            {when.narrow}
          </span>
        )}
      </button>
    </Tooltip>
  );
}
