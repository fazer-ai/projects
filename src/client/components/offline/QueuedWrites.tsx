import { CloudOff, Inbox, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { EmptyState } from "@/client/components/EmptyState";
import { Modal, useModalController } from "@/client/components/Modal";
import { useMe } from "@/client/contexts/MeContext";
import {
  createWithoutMergedLink,
  DEPENDENCY_FAILED,
  dismissWrite,
  MAY_HAVE_LANDED,
  type QueuedWrite,
  REPLY_UNCHECKED,
  realIdOf,
  redoWrite,
  useQueuedWrites,
  VERSION_UNKNOWN,
} from "@/client/lib/offlineQueue";
import { calendarDateIn, taskDate, timeLabel } from "@/client/lib/taskDates";
import { newKey } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#434. What the offline write queue shows: a mark on the task row or the
// comment a write changed (waiting, or not saved), and one dialog listing what was not saved, with
// the server's value beside the person's and the choice to keep theirs or send it again.

// NOTE: the dialog is mounted with each banner (the layout's, and the task panel's over it); a mark
// anywhere opens the newest one, and the one below takes over when that one goes (Codex r54 on
// #438).
const openers: (() => void)[] = [];

export function openQueuedWrites() {
  openers[openers.length - 1]?.();
}

export function QueuedMark({
  taskId,
  commentId,
}: {
  taskId?: string;
  commentId?: string;
}) {
  const { t } = useTranslation();
  const writes = useQueuedWrites().filter((write) =>
    commentId !== undefined
      ? write.kind === "comment" && write.local.id === commentId
      : write.kind !== "comment" &&
        write.taskId !== null &&
        taskId !== undefined &&
        // NOTE: a created task's edits carry its temporary id; its row, once saved, the real one
        // (Codex r5 on #438).
        realIdOf(write.taskId) === realIdOf(taskId),
  );
  if (writes.length === 0) return null;
  if (writes.some((write) => write.state === "failed"))
    return (
      <button
        type="button"
        onClick={openQueuedWrites}
        className="inline-flex items-center"
      >
        <Badge variant="error">
          <TriangleAlert className="mr-1 h-3 w-3" aria-hidden="true" />
          {commentId !== undefined
            ? t("offline.queue.notSavedComment", "Not saved")
            : t("offline.queue.notSaved", "Not saved")}
        </Badge>
      </button>
    );
  return (
    <Badge variant="warning">
      <CloudOff className="mr-1 h-3 w-3" aria-hidden="true" />
      {t("offline.queue.waiting", "Waiting to sync")}
    </Badge>
  );
}

const FIELDS = [
  "title",
  "description",
  "priority",
  "dueAt",
  "startAt",
  "statusId",
  "labelIds",
  "assigneeIds",
] as const;

// NOTE: a date as the task panel's date fields show it, digits only: the day alone for a whole-day
// task (a bare date the queue sent, Postpone's, is one), taken in the task's own zone; the day and the
// time on the viewer's clock otherwise (fazer-ai/projects#465).
function numericDate(date: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(new Date(`${date}T12:00:00Z`));
}

function shownDate(
  task: Record<string, unknown>,
  value: string,
  locale: string,
  timeZone: string,
): string {
  if (task.allDay === true) {
    const zone = typeof task.timezone === "string" ? task.timezone : timeZone;
    return numericDate(
      taskDate(value, { allDay: true, timezone: zone }, timeZone),
      locale,
    );
  }
  return `${numericDate(calendarDateIn(value, timeZone), locale)} ${timeLabel(value, locale, timeZone)}`;
}

function shown(
  task: Record<string, unknown> | undefined,
  field: string,
  locale: string,
  timeZone: string,
) {
  if (!task) return "";
  if (field === "statusId")
    return String((task.status as { name?: string } | null)?.name ?? "");
  if (field === "labelIds")
    return ((task.labels as { title?: string }[]) ?? [])
      .map((label) => label.title)
      .join(", ");
  if (field === "assigneeIds")
    return ((task.assignees as { name?: string; handle?: string }[]) ?? [])
      .map((person) => person.name ?? person.handle)
      .join(", ");
  const value = task[field];
  if ((field === "dueAt" || field === "startAt") && typeof value === "string")
    return shownDate(task, value, locale, timeZone);
  return value === null || value === undefined ? "" : String(value);
}

function FailedWrite({ write }: { write: QueuedWrite }) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  // NOTE: a dismissal the store refused leaves the write in place, and says so (Codex r60 on #438).
  const [dismissFailed, setDismissFailed] = useState(false);
  // NOTE: and a retry the device could not keep (Codex r98 on #438).
  const [retryFailed, setRetryFailed] = useState(false);
  // NOTE: and a linked task that could not be read (fazer-ai/projects#1498).
  const [unlinkFailed, setUnlinkFailed] = useState(false);
  const title = String(write.local.title ?? write.local.body ?? "");
  // NOTE: fazer-ai/projects#1488. A create has no server's value to choose against. `merged` is the task it
  // was to be linked to; any other refusal is told in the server's own words.
  const linkMerged =
    write.kind === "create" && write.failure?.code === "merged";
  // NOTE: fazer-ai/projects#1512. A 409 that names its rule (`merged`, `comment_moved`) is no edit
  // conflict: there is no server's value to choose, and its sentence says what happened.
  const conflict =
    write.failure?.status === 409 &&
    write.failure.code === undefined &&
    write.kind !== "create";
  // NOTE: the panel edits labels and people with `add…`/`remove…`: those show as the set they change
  // (Codex r6 on #438).
  const sent = new Set(
    Object.keys(write.body).map((key) =>
      /^(add|remove)LabelIds$/.test(key)
        ? "labelIds"
        : /^(add|remove)AssigneeIds$/.test(key)
          ? "assigneeIds"
          : key,
    ),
  );
  const fields =
    write.kind === "patch" ? FIELDS.filter((field) => sent.has(field)) : [];
  const labels: Record<(typeof FIELDS)[number], string> = {
    title: t("offline.queue.field.title", "Title"),
    description: t("offline.queue.field.description", "Description"),
    priority: t("offline.queue.field.priority", "Priority"),
    dueAt: t("offline.queue.field.dueAt", "Due"),
    startAt: t("offline.queue.field.startAt", "Start"),
    statusId: t("offline.queue.field.status", "Status"),
    labelIds: t("offline.queue.field.labels", "Labels"),
    assigneeIds: t("offline.queue.field.assignees", "Assignees"),
  };
  const label = {
    create: t("offline.queue.kind.create", "New task"),
    complete: t("offline.queue.kind.complete", "Completed"),
    reopen: t("offline.queue.kind.reopen", "Reopened"),
    comment: t("offline.queue.kind.comment", "Comment"),
    patch: t("offline.queue.kind.patch", "Edit"),
  }[write.kind];
  return (
    <li className="space-y-2 rounded-md border border-border p-3">
      <p className="text-sm">
        <span className="font-medium text-text-primary">{label}</span>
        {": "}
        <span className="break-words text-text-secondary">{title}</span>
      </p>
      <p className="text-xs text-error">
        {conflict
          ? t(
              "offline.queue.conflict",
              "Someone changed this task on the server before your edit arrived.",
            )
          : linkMerged
            ? t(
                "offline.queue.linkMerged",
                "Not created: the task it would be linked to was merged into another.",
              )
            : write.failure?.status === DEPENDENCY_FAILED
              ? t(
                  "offline.queue.dependencyFailed",
                  "Not sent: an earlier change to this task was not saved.",
                )
              : write.failure?.status === MAY_HAVE_LANDED
                ? t(
                    "offline.queue.mayHaveLanded",
                    "Not sent again: it went out once with no answer, too long ago to be sure it was not saved. Check before doing it again.",
                  )
                : write.failure?.status === REPLY_UNCHECKED
                  ? t(
                      "offline.queue.replyUnchecked",
                      "Not sent again: it went out once with no answer from an earlier version of the app, which did not say which task the conversation was on. Check whether it was saved before doing it again.",
                    )
                  : write.failure?.status === VERSION_UNKNOWN
                    ? t(
                        "offline.queue.versionUnknown",
                        "Not sent: the version this edit was made on is no longer known. Save it again to send it on the task as it is now.",
                      )
                    : (write.failure?.message ??
                      t(
                        "offline.queue.refused",
                        "The server did not accept this change.",
                      ))}
      </p>
      {conflict && fields.length > 0 && (
        // biome-ignore lint/plugin/require-paged-table: the fields of one queued write that conflict with the server, at most the task's own fields
        <table className="w-full text-xs">
          <thead>
            <tr className="text-left text-text-muted">
              <th className="pr-2 font-normal" />
              <th className="pr-2 font-normal">
                {t("offline.queue.server", "On the server")}
              </th>
              <th className="font-normal">
                {t("offline.queue.yours", "Yours")}
              </th>
            </tr>
          </thead>
          <tbody>
            {fields.map((field) => (
              <tr key={field} className="align-top">
                <td className="pr-2 text-text-muted">{labels[field]}</td>
                <td className="pr-2 break-words text-text-primary">
                  {shown(
                    write.failure?.current,
                    field,
                    i18n.language,
                    timezone,
                  )}
                </td>
                <td className="break-words text-text-primary">
                  {shown(write.local, field, i18n.language, timezone)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {dismissFailed ? (
        <p role="alert" className="text-xs text-error">
          {t(
            "offline.queue.dismissFailed",
            "Could not discard it on this device. Try again.",
          )}
        </p>
      ) : null}
      {retryFailed ? (
        <p role="alert" className="text-xs text-error">
          {t(
            "offline.queue.retryFailed",
            "Could not save it on this device. Try again.",
          )}
        </p>
      ) : null}
      {unlinkFailed ? (
        <p role="alert" className="text-xs text-error">
          {t(
            "offline.queue.unlinkFailed",
            "Could not create it without the link. Try again.",
          )}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setUnlinkFailed(false);
            setDismissFailed(false);
            dismissWrite(write.key).catch(() => setDismissFailed(true));
          }}
        >
          {conflict
            ? t("offline.queue.keepServer", "Keep the server's")
            : t("offline.queue.dismiss", "Dismiss")}
        </Button>
        <Button
          size="sm"
          variant={linkMerged ? "secondary" : "primary"}
          onClick={() => {
            setUnlinkFailed(false);
            setRetryFailed(false);
            redoWrite(write.key, newKey()).catch(() => setRetryFailed(true));
          }}
        >
          {conflict
            ? t("offline.queue.saveMine", "Save mine")
            : t("offline.queue.retry", "Try again")}
        </Button>
        {/* NOTE: while the other task stays merged, sending it again meets the same refusal, so this
            is the way on (fazer-ai/projects#1498). */}
        {linkMerged ? (
          <Button
            size="sm"
            onClick={() => {
              setRetryFailed(false);
              setUnlinkFailed(false);
              createWithoutMergedLink(write.key, newKey()).catch(() =>
                setUnlinkFailed(true),
              );
            }}
          >
            {t("offline.queue.createWithoutLink", "Create without the link")}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

export function QueuedWritesDialog() {
  const { t } = useTranslation();
  const failed = useQueuedWrites().filter((write) => write.state === "failed");
  const modal = useModalController();
  const { open } = modal;
  useEffect(() => {
    const mine = () => open();
    openers.push(mine);
    return () => {
      const at = openers.indexOf(mine);
      if (at !== -1) openers.splice(at, 1);
    };
  }, [open]);
  return (
    <Modal
      modal={modal}
      title={t("offline.queue.title", "Changes not saved")}
      size="md"
    >
      {failed.length === 0 ? (
        <EmptyState
          compact
          icon={Inbox}
          // NOTE: Codex r3 on #1344. Neutral: the list also empties when an edit is dropped or sent
          // again, so it does not claim a save.
          title={t("offline.queue.noneLeft", "No failed change left to review")}
        />
      ) : (
        <ul className="space-y-3">
          {failed.map((write) => (
            <FailedWrite key={write.key} write={write} />
          ))}
        </ul>
      )}
    </Modal>
  );
}
