import { Download, FileText, Paperclip, Trash2, Upload, X } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button, buttonClasses } from "@/client/components/Button";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { EmptyState } from "@/client/components/EmptyState";
import { useModalController } from "@/client/components/Modal";
import { PersonCard } from "@/client/components/people/PersonCard";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import {
  AttachmentViewerContext,
  type ViewerItem,
} from "@/client/components/tasks/attachmentViewerContext";
import { useAttachmentLimits } from "@/client/contexts/AttachmentLimitsContext";
import { useAfterHold, useTasksLive } from "@/client/contexts/TasksLiveContext";
import { type Resource, useResource } from "@/client/hooks/useResource";
import { FILE_KIND_ICONS } from "@/client/lib/attachmentIcons";
import {
  type Attachment,
  attachmentDownloadUrl,
  fetchAttachments,
  formatBytes,
  removeAttachment,
  restoreAttachment,
  uploadAttachment,
} from "@/client/lib/attachments";
import {
  attachmentKindOf,
  fileExtension,
  shownName,
  splitFileName,
} from "@/client/lib/attachmentUrl";
import { withOrganizationParam } from "@/client/lib/pageOrganization";
import { countIsCurrent, useTaskReadVerdicts } from "@/client/lib/taskParts";
import { cn, errorMessage, formatDate } from "@/client/lib/utils";

// The task panel's files (fazer-ai/projects#210): drop them on the section, paste them into it or pick
// them, each with its own progress and its own error; the limit is said before anything is picked,
// and a file over it is refused on the spot, without a request. Images preview through the app's own
// URL, which redirects to a short-lived link for whoever can see the task.
//
// fazer-ai/projects#268: every file is the same card, a tile (the image's thumbnail, or the kind's
// icon), the name with its extension kept on screen, the extension badge, size, uploader and date, and
// the same Download and Remove on every row. An image or a PDF opens in the task panel's viewer from
// its tile or its name, and so does every other type, as the viewer's no-preview panel (SVG and HTML
// included, never rendered).

interface InFlight {
  key: string;
  name: string;
  size: number;
  progress: number;
  error: string | null;
}

// NOTE: fazer-ai/projects#297. `count` is the task's `attachmentsCount`, when the caller has the
// task, and `countAsOf` when the read of the task that brought it started (`taskParts.ts`): with
// none, counted after the last change to this task's files the tab heard of (an upload's event, its
// own upload), opening the task lists no files without asking. A change to this task's files
// (`attachmentsOf`) reads them whatever the count said.
export function TaskAttachments({
  taskId,
  count,
  countAsOf,
}: {
  taskId: string;
  count?: number;
  countAsOf?: number;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { invalidateAttachments } = useTasksLive();
  const headingId = useId();
  const hintId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const { limits, shared } = useAttachmentLimits();
  const configured = limits.data?.configured === true;
  // NOTE: read at the moment a read or a live round runs, not from the render that scheduled it.
  const counts = useRef({ count, countAsOf });
  counts.current = { count, countAsOf };
  const noneCounted = () =>
    counts.current.count === 0 &&
    countIsCurrent(taskId, "attachments", counts.current.countAsOf);
  // NOTE: whether the list on screen was passed over on a trusted zero (the first read, or a live
  // round), not read: a zero a later task read fails to confirm reads it then.
  const passedOver = useRef(false);
  const files: Resource<Attachment[]> = useResource<Attachment[]>(
    () => {
      passedOver.current = noneCounted() && files.data === undefined;
      return passedOver.current
        ? Promise.resolve([])
        : fetchAttachments(taskId);
    },
    [taskId],
    { enabled: configured },
  );
  // NOTE: a live refresh (an event, the tab regaining focus) rereads the files, or, while the limits
  // have not loaded (a 500, a 429), the limits themselves: a failed read is not "not configured", and
  // it must not stay on screen forever (Codex r6 on #234). A change to this task's attachments, this
  // tab's own included, rereads it and the activity, not every view (fazer-ai/projects#288). A round
  // passes over an empty list while the task counts none, as the comments do (the verifier on #312:
  // a 30-panel walk read the files of tasks holding none on every round); a change to the task's
  // files marks them first (`invalidateAttachments`), so it always reads.
  useTasksLive(
    () => {
      if (limits.data === undefined) {
        return shared ? Promise.resolve() : limits.reload();
      }
      if (!configured) return Promise.resolve();
      if (noneCounted() && (files.data?.length ?? 0) === 0) {
        passedOver.current = true;
        return Promise.resolve();
      }
      return files.reload();
    },
    { attachmentsOf: taskId },
  );
  // NOTE: as the comments: a file added elsewhere reaches the task's reread first, and its count reads
  // the list; a reread that fails leaves the zero unconfirmed, and a list passed over on it is read.
  // Outside the live round, so it waits out a 429's hold and is dropped with the section.
  useTaskReadVerdicts();
  const counted = count !== undefined && count > 0;
  const doubted =
    count === 0 && !countIsCurrent(taskId, "attachments", countAsOf);
  const empty = files.data !== undefined && files.data.length === 0;
  const { reload: readFiles, readingNow, appliedNow } = files;
  const afterHold = useAfterHold();
  useEffect(() => {
    if (!(empty && (counted || (doubted && passedOver.current)))) return;
    const seen = appliedNow();
    return afterHold(() => {
      if (readingNow() || appliedNow() !== seen) return;
      void readFiles();
    });
  }, [counted, doubted, empty, readFiles, readingNow, appliedNow, afterHold]);
  const [inFlight, setInFlight] = useState<InFlight[]>([]);
  const [dragging, setDragging] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const viewer = useContext(AttachmentViewerContext);
  // NOTE: every file of the task opens in the viewer, in list order (#268): an image or a PDF renders,
  // anything else is the no-preview panel.
  const viewable = useMemo<ViewerItem[]>(
    () =>
      (files.data ?? []).map((attachment) => ({
        id: attachment.id,
        fileName: attachment.fileName,
        url: attachment.url,
        kind: attachment.previewKind ?? "file",
        contentType: attachment.contentType,
        size: attachment.size,
        uploadedBy: attachment.uploadedBy,
        createdAt: attachment.createdAt,
      })),
    [files.data],
  );
  // NOTE: the markdown's images and file chips open among the task's files, as this section last read
  // them.
  useEffect(() => {
    viewer?.setTaskFiles(viewable);
  }, [viewer, viewable]);
  const openInViewer = (attachment: Attachment) => {
    const at = viewable.findIndex((item) => item.id === attachment.id);
    if (viewer && at >= 0) viewer.open(viewable, at);
  };

  const maxBytes = limits.data?.maxBytes ?? 0;
  const limitText = formatBytes(maxBytes, i18n.language);

  const update = (key: string, patch: Partial<InFlight>) =>
    setInFlight((current) =>
      current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );

  const add = (picked: File[]) => {
    if (!configured || picked.length === 0) return;
    for (const file of picked) {
      const key = `${file.name}-${file.size}-${Math.random().toString(36).slice(2)}`;
      const over = file.size > maxBytes;
      setInFlight((current) => [
        ...current,
        {
          key,
          name: shownName(
            file.name,
            t("task.attachments.unnamed", "Unnamed file"),
          ),
          size: file.size,
          progress: 0,
          error: over
            ? t("task.attachments.overLimit", "Over the {{limit}} limit", {
                limit: limitText,
              })
            : null,
        },
      ]);
      if (over) continue;
      void uploadAttachment(taskId, file, (progress) =>
        update(key, { progress }),
      )
        .then(async () => {
          setInFlight((current) => current.filter((item) => item.key !== key));
          await files.reload();
          invalidateAttachments(taskId);
        })
        .catch((err) =>
          update(key, {
            error: errorMessage(
              t,
              err,
              t("task.attachments.failed", "Could not upload this file"),
            ),
          }),
        );
    }
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    setDragging(false);
    add([...event.dataTransfer.files]);
  };

  const onPaste = (event: ClipboardEvent<HTMLElement>) => {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0) return;
    event.preventDefault();
    add(pasted);
  };

  const confirmRemove = useModalController<ConfirmPayload>();

  // NOTE: fazer-ai/projects#601. Remove asks first: the Undo toast lasts seconds and, once it is
  // gone, the web app has no way back to the file. A failure throws, so the dialog stays open for a
  // retry and the error toast says why.
  const askRemove = (attachment: Attachment) =>
    confirmRemove.open({
      title: t("task.attachments.removeTitle", "Remove {{name}}?", {
        name: attachment.fileName,
      }),
      message: t(
        "task.attachments.removeMessage",
        "The file leaves the task. It can be brought back for 7 days.",
      ),
      confirmLabel: t("task.attachments.removeAction", "Remove"),
      danger: true,
      onConfirm: () => remove(attachment),
    });

  const remove = async (attachment: Attachment) => {
    if (removingId !== null) return;
    setRemovingId(attachment.id);
    try {
      await removeAttachment(attachment.id);
      await files.reload();
      invalidateAttachments(taskId);
      showToast(
        t("task.attachments.removed", "Removed {{name}}", {
          name: attachment.fileName,
        }),
        "info",
        {
          stack: true,
          action: {
            label: t("task.attachments.undo", "Undo"),
            onClick: () =>
              void restoreAttachment(attachment)
                .then(async () => {
                  await files.reload();
                  invalidateAttachments(taskId);
                })
                .catch((err) =>
                  showToast(
                    errorMessage(
                      t,
                      err,
                      t(
                        "task.attachments.restoreFailed",
                        "Could not bring the file back",
                      ),
                    ),
                    "error",
                  ),
                ),
          },
        },
      );
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.attachments.removeFailed", "Could not remove the file"),
        ),
        "error",
      );
      throw err;
    } finally {
      setRemovingId(null);
    }
  };

  const heading = (
    <h3
      id={headingId}
      className="flex items-center gap-2 text-sm font-medium text-text-primary"
    >
      <Paperclip className="h-4 w-4 text-text-muted" aria-hidden="true" />
      {t("task.attachments.title", "Attachments")}
      {(files.data?.length ?? 0) > 0 && (
        <span className="text-xs text-text-muted">{files.data?.length}</span>
      )}
    </h3>
  );

  if (limits.loading) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        {heading}
        <div role="status">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-1/2" />
        </div>
      </section>
    );
  }

  if (limits.data === undefined) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        {heading}
        <div role="alert" className="flex flex-col gap-2 text-sm text-error">
          <p>
            {errorMessage(
              t,
              limits.error,
              t(
                "task.attachments.loadFailed",
                "Could not load the attachments.",
              ),
            )}
          </p>
          <Button
            size="sm"
            variant="secondary"
            className="self-start"
            onClick={() => void limits.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      </section>
    );
  }

  if (!configured) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-2">
        {heading}
        <p className="text-sm text-text-muted">
          {t(
            "task.attachments.notConfigured",
            "File attachments are not configured on this server.",
          )}
        </p>
      </section>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      aria-describedby={hintId}
      // NOTE: focusable so a paste lands here: a file pasted anywhere else (a description, a comment)
      // is that field's business.
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the drop and paste target has to take focus.
      tabIndex={0}
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      onPaste={onPaste}
      className={cn(
        "-m-2 flex flex-col gap-2 rounded-lg border border-transparent p-2 outline-none focus-visible:border-accent",
        { "border-dashed border-accent bg-bg-hover": dragging },
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <Button
          size="sm"
          variant="secondary"
          onClick={() => inputRef.current?.click()}
        >
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          {t("task.attachments.pick", "Attach files")}
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          data-testid="attachments-input"
          aria-label={t("task.attachments.pick", "Attach files")}
          onChange={(event) => {
            add([...(event.target.files ?? [])]);
            event.target.value = "";
          }}
        />
      </div>
      <p id={hintId} className="text-xs text-text-muted">
        {t(
          "task.attachments.hint",
          "Up to {{limit}} per file. Drop files here, paste them or pick them.",
          { limit: limitText },
        )}
      </p>

      {inFlight.length > 0 && (
        <ul className="flex flex-col gap-1">
          {inFlight.map((item) => (
            <li
              key={item.key}
              className="flex flex-col gap-1 rounded-md px-2 py-1.5 text-sm"
            >
              <div className="flex items-center gap-2">
                <FileText
                  className="h-4 w-4 shrink-0 text-text-muted"
                  aria-hidden="true"
                />
                <span className="min-w-0 flex-1 truncate text-text-primary">
                  {item.name}
                </span>
                <span className="shrink-0 text-xs text-text-muted">
                  {formatBytes(item.size, i18n.language)}
                </span>
                {item.error !== null && (
                  <button
                    type="button"
                    onClick={() =>
                      setInFlight((current) =>
                        current.filter((other) => other.key !== item.key),
                      )
                    }
                    aria-label={t(
                      "task.attachments.dismiss",
                      "Dismiss {{name}}",
                      {
                        name: item.name,
                      },
                    )}
                    className="rounded p-1 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
              {item.error === null ? (
                <div
                  role="progressbar"
                  aria-label={t(
                    "task.attachments.uploading",
                    "Uploading {{name}}",
                    {
                      name: item.name,
                    },
                  )}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(item.progress * 100)}
                  className="h-1 overflow-hidden rounded-full bg-bg-tertiary"
                >
                  <div
                    className="h-full bg-accent-solid transition-[width]"
                    style={{ width: `${Math.round(item.progress * 100)}%` }}
                  />
                </div>
              ) : (
                <p role="alert" className="text-xs text-error">
                  {item.error}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}

      {files.loading ? (
        <div role="status">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : files.error && !files.data ? (
        <div role="alert" className="flex flex-col gap-2 text-sm text-error">
          <p>
            {errorMessage(
              t,
              files.error,
              t(
                "task.attachments.loadFailed",
                "Could not load the attachments.",
              ),
            )}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void files.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : files.data && files.data.length > 0 ? (
        <ul
          aria-label={t("task.attachments.title", "Attachments")}
          className="flex flex-col gap-2"
        >
          {files.data.map((attachment) => (
            <AttachmentRow
              key={attachment.id}
              attachment={attachment}
              onOpen={viewer ? () => openInViewer(attachment) : null}
              onRemove={() => askRemove(attachment)}
              removing={removingId !== null}
            />
          ))}
        </ul>
      ) : (
        inFlight.length === 0 && (
          <EmptyState
            compact
            icon={Paperclip}
            title={t("task.attachments.empty", "No files yet")}
          />
        )
      )}
      <ConfirmDialog modal={confirmRemove} />
    </section>
  );
}

function AttachmentRow({
  attachment,
  onOpen,
  onRemove,
  removing,
}: {
  attachment: Attachment;
  onOpen: (() => void) | null;
  onRemove: () => void;
  removing: boolean;
}) {
  const { t, i18n } = useTranslation();
  const kind = attachmentKindOf(attachment.fileName, attachment.contentType);
  const Icon = FILE_KIND_ICONS[kind];
  const badge = fileExtension(attachment.fileName);
  const { stem, extension } = splitFileName(attachment.fileName);
  // NOTE: as the person card names them: a blank name falls back to the handle (Codex r2 on #291).
  const uploader = attachment.uploadedBy
    ? shownName(attachment.uploadedBy.name, `@${attachment.uploadedBy.handle}`)
    : t("task.attachments.unknownUploader", "Someone");
  const name = (
    <span className="flex min-w-0 text-sm text-text-primary">
      <span className="truncate">{stem}</span>
      {extension && <span className="shrink-0">{extension}</span>}
    </span>
  );
  return (
    // NOTE: the button that opens the file holds only the name, and its `after` layer stretches over
    // the whole card, so the tile and the empty space open it too; the uploader (a person card) and
    // the actions sit above that layer, so no control is nested in another (Codex r1 on #291).
    <li
      className={cn(
        "relative flex items-center gap-3 rounded-lg border border-border p-2",
        { "transition-colors hover:bg-bg-hover": !!onOpen },
      )}
    >
      <span className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-bg-tertiary">
        {attachment.preview ? (
          // NOTE: decorative: the file's name is right beside it, and the row's button is named by it.
          <img
            src={withOrganizationParam(attachment.url)}
            alt=""
            loading="lazy"
            className="size-full object-cover"
          />
        ) : (
          <Icon
            data-kind={kind}
            aria-hidden="true"
            className="size-6 text-text-muted"
          />
        )}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            aria-label={t(
              "task.attachments.viewer.openNamed",
              "Open {{name}}",
              {
                name: attachment.fileName,
              },
            )}
            className="flex min-w-0 text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline-2 focus-visible:after:outline-accent"
          >
            {name}
          </button>
        ) : (
          name
        )}
        <span className="pointer-events-none relative z-10 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-text-muted">
          {badge && (
            <span className="rounded border border-border px-1 text-2xs leading-4 font-medium text-text-secondary">
              {badge}
            </span>
          )}
          <span>{formatBytes(attachment.size, i18n.language)}</span>
          {/* NOTE: each separator leads its item, so a wrapped line starts with one instead of a
              line ending on it. */}
          <span className="flex max-w-full min-w-0 gap-1.5">
            <span aria-hidden="true">·</span>
            {attachment.uploadedBy ? (
              <PersonCard
                person={{
                  handle: attachment.uploadedBy.handle,
                  name: attachment.uploadedBy.name,
                }}
                className="pointer-events-auto min-w-0"
              >
                <span className="truncate">{uploader}</span>
              </PersonCard>
            ) : (
              <span className="truncate">{uploader}</span>
            )}
          </span>
          <span className="flex gap-1.5 whitespace-nowrap">
            <span aria-hidden="true">·</span>
            <time dateTime={attachment.createdAt}>
              {formatDate(attachment.createdAt, i18n.language)}
            </time>
          </span>
        </span>
      </div>
      <div className="relative z-10 flex shrink-0 flex-col items-stretch gap-1 sm:flex-row sm:items-center">
        <a
          href={attachmentDownloadUrl(attachment.url)}
          download={attachment.fileName}
          aria-label={t("task.attachments.downloadNamed", "Download {{name}}", {
            name: attachment.fileName,
          })}
          className={cn(buttonClasses("ghost", "sm"), "justify-start")}
        >
          <Download aria-hidden="true" />
          {t("task.attachments.download", "Download")}
        </a>
        <Button
          size="sm"
          variant="ghost"
          onClick={onRemove}
          disabled={removing}
          aria-label={t("task.attachments.remove", "Remove {{name}}", {
            name: attachment.fileName,
          })}
          className="justify-start"
        >
          <Trash2 aria-hidden="true" />
          {t("task.attachments.removeAction", "Remove")}
        </Button>
      </div>
    </li>
  );
}
