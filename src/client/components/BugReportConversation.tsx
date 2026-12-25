import { ImagePlus, MessagesSquare, Send, Trash2 } from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";
import {
  attachmentUrl,
  formatBytes,
} from "@/client/components/BugReportDetails";
import { Button } from "@/client/components/Button";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { EventTime } from "@/client/components/EventTime";
import { FormField } from "@/client/components/FormField";
import { useUnsavedChanges } from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { Textarea } from "@/client/components/Textarea";
import type { api } from "@/client/lib/api";
import { IMAGE_TYPES, readAsDataUrl } from "@/client/lib/bugReportImages";
import { cn } from "@/client/lib/utils";

// NOTE: the conversation between the admins and the reporter of a bug report (#524), shared by the
// admin inbox and the reporter's Settings → Reports so both read the same thread. Every message here
// is seen by both sides; the admins' internal note is never one of them and never rendered here.

// NOTE: derived from the treaty (docs/eden-treaty.md).
export type BugReportMessage = Extract<
  NonNullable<
    Awaited<
      ReturnType<ReturnType<(typeof api.api.v1)["bug-reports"]>["get"]>
    >["data"]
  >,
  { messages: unknown }
>["messages"][number];

// NOTE: a read of the thread that started before a reply was stored answers without it; merging by
// id keeps the reply already on screen instead of dropping it (and inviting a second send).
export function mergeMessages(
  loaded: BugReportMessage[],
  shown: BugReportMessage[] | null,
): BugReportMessage[] {
  const byId = new Map(loaded.map((message) => [message.id, message]));
  for (const message of shown ?? []) {
    if (!byId.has(message.id)) byId.set(message.id, message);
  }
  return [...byId.values()].sort(
    (a, b) =>
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id, undefined, { numeric: true }),
  );
}

// NOTE: an image of the reply being written, as the API takes it (`data` is the data: URL).
export interface ReplyImage {
  filename: string;
  contentType: string;
  data: string;
}

interface DraftImage extends ReplyImage {
  key: number;
  size: number;
}

function filesOf(list: DataTransfer | null): File[] {
  return Array.from(list?.files ?? []);
}

export function BugReportConversation({
  reportId,
  messages,
  viewer,
  composerLabel,
  composerHelp,
  onSend,
  disabled = false,
  footer,
}: {
  reportId: string;
  // NOTE: null while the thread is still loading, so "no replies yet" is only ever said of a thread
  // that came back empty.
  messages: BugReportMessage[] | null;
  viewer: "admin" | "reporter";
  composerLabel: string;
  composerHelp: string;
  // NOTE: resolves true when the reply was stored, so the box and its images clear only then and a
  // failed send keeps what was written.
  onSend: (body: string, images: ReplyImage[]) => Promise<boolean>;
  disabled?: boolean;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<DraftImage[]>([]);
  const [reading, setReading] = useState(0);
  const [imageError, setImageError] = useState<string | null>(null);
  // NOTE: the files of the last selection the browser could not read, all of them named: a read fails
  // after the checks above, so it has its own line and never replaces their reason (#1048).
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const nextKey = useRef(0);
  // NOTE: the slots taken (images plus reads in flight), counted synchronously so one paste of many
  // files, or two drops racing, cannot go past the limit.
  const taken = useRef(0);
  useUnsavedChanges(draft.trim() !== "" || images.length > 0 || reading > 0);

  const addFiles = (files: File[]) => {
    setImageError(null);
    setUnreadable([]);
    for (const file of files) {
      if (!IMAGE_TYPES.includes(file.type)) {
        setImageError(
          t(
            "bugReports.panel.imageType",
            "{{name}} is not a PNG, JPEG, WebP or GIF image.",
            { name: file.name },
          ),
        );
        continue;
      }
      if (file.size > BUG_REPORT_LIMITS.attachmentBytesMax) {
        setImageError(
          t(
            "bugReports.panel.imageTooLarge",
            "{{name}} is larger than {{max}}.",
            {
              name: file.name,
              max: formatBytes(BUG_REPORT_LIMITS.attachmentBytesMax),
            },
          ),
        );
        continue;
      }
      if (taken.current >= BUG_REPORT_LIMITS.attachmentsMax) {
        setImageError(
          t("bugReports.panel.tooManyImages", "At most {{max}} images.", {
            max: BUG_REPORT_LIMITS.attachmentsMax,
          }),
        );
        break;
      }
      taken.current += 1;
      setReading((n) => n + 1);
      void readAsDataUrl(file).then(
        (data) => {
          nextKey.current += 1;
          const key = nextKey.current;
          setImages((list) => [
            ...list,
            {
              key,
              filename: file.name || "image",
              contentType: file.type,
              size: file.size,
              data,
            },
          ]);
          setReading((n) => n - 1);
        },
        () => {
          taken.current -= 1;
          setReading((n) => n - 1);
          setUnreadable((names) => [...names, file.name]);
        },
      );
    }
  };

  const remove = (key: number) => {
    taken.current -= 1;
    setImages((list) => list.filter((image) => image.key !== key));
  };

  const busy = disabled || sending;
  const canAdd =
    !busy && images.length + reading < BUG_REPORT_LIMITS.attachmentsMax;

  // NOTE: a pasted image (a screenshot copied to the clipboard) is attached; pasted text stays text.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = filesOf(event.clipboardData).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  };

  const onDragOver = (event: DragEvent<HTMLFieldSetElement>) => {
    if (busy || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    setDragging(true);
  };
  const onDragLeave = (event: DragEvent<HTMLFieldSetElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null))
      return;
    setDragging(false);
  };
  const onDrop = (event: DragEvent<HTMLFieldSetElement>) => {
    setDragging(false);
    if (busy) return;
    const files = filesOf(event.dataTransfer);
    if (files.length === 0) return;
    event.preventDefault();
    addFiles(files);
  };

  const send = async () => {
    const body = draft.trim();
    if ((!body && images.length === 0) || reading > 0) return;
    setSending(true);
    try {
      const sent = images.map(({ filename, contentType, data }) => ({
        filename,
        contentType,
        data,
      }));
      if (await onSend(body, sent)) {
        setDraft("");
        setImages([]);
        taken.current = 0;
        setImageError(null);
        setUnreadable([]);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="flex flex-col gap-3">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-text-primary">
        <MessagesSquare className="size-4" aria-hidden="true" />
        {viewer === "admin"
          ? t(
              "bugReports.conversation.titleAdmin",
              "Conversation with the reporter",
            )
          : t(
              "bugReports.conversation.titleReporter",
              "Conversation with the team",
            )}
      </h3>
      {messages === null ? (
        <DataBoundary
          bare
          loading
          loadingLabel={t(
            "bugReports.conversation.loading",
            "Loading the conversation...",
          )}
          skeleton={
            <div className="flex flex-col gap-2">
              <Skeleton className="mr-6 h-14" />
              <Skeleton className="ml-6 h-14" />
            </div>
          }
        >
          {null}
        </DataBoundary>
      ) : messages.length === 0 ? (
        <EmptyState
          compact
          icon={MessagesSquare}
          title={t("bugReports.conversation.emptyTitle", "No replies yet")}
          description={
            viewer === "admin"
              ? t(
                  "bugReports.conversation.emptyAdminDescription",
                  "What you write below reaches the reporter.",
                )
              : t(
                  "bugReports.conversation.emptyReporterDescription",
                  "When the team answers, it shows up here and you are told.",
                )
          }
        />
      ) : (
        <ol className="flex flex-col gap-2">
          {messages.map((message) => {
            const mine = message.role === viewer;
            const who =
              message.role === "admin"
                ? viewer === "admin"
                  ? (message.author?.name ??
                    t("bugReports.conversation.anAdmin", "The team"))
                  : t("bugReports.conversation.team", "Team")
                : viewer === "reporter"
                  ? t("bugReports.conversation.you", "You")
                  : t("bugReports.conversation.reporter", "Reporter");
            return (
              <li
                key={message.id}
                className={cn(
                  "flex flex-col gap-1 rounded-md border px-3 py-2",
                  {
                    "ml-6 border-border bg-accent-soft": mine,
                    "mr-6 border-border bg-bg-tertiary": !mine,
                  },
                )}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
                  <span className="font-medium text-text-primary">{who}</span>
                  {/* NOTE: fazer-ai/projects#654. The app's own event time: the relative label, and
                      the exact time in the person's zone on tap, click, Enter and hover. */}
                  <EventTime at={message.createdAt} />
                </div>
                {message.body && (
                  <p className="text-sm break-words whitespace-pre-wrap text-text-primary">
                    {message.body}
                  </p>
                )}
                {/* NOTE: a message from an instance still on the previous version has no images field
                    (rolling deploy). */}
                {(message.attachments ?? []).length > 0 && (
                  <ul className="flex flex-wrap gap-2 pt-1">
                    {(message.attachments ?? []).map((attachment) => (
                      <li key={attachment.id}>
                        <a
                          href={attachmentUrl(
                            reportId,
                            attachment.id,
                            viewer === "admin" ? "admin" : "reporter",
                          )}
                          target="_blank"
                          rel="noreferrer"
                          className="block overflow-hidden rounded-md border border-border"
                        >
                          <img
                            src={attachmentUrl(
                              reportId,
                              attachment.id,
                              viewer === "admin" ? "admin" : "reporter",
                            )}
                            alt={attachment.filename}
                            // NOTE: Codex r3 on #1015. A long conversation loads its images as
                            // they come near the screen, not all at once on open.
                            loading="lazy"
                            decoding="async"
                            className="h-20 w-28 object-cover"
                          />
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {/* NOTE: the whole composer takes a dropped image, not only the text box. */}
      <fieldset
        disabled={busy}
        className={cn(
          "-m-1 flex min-w-0 flex-col gap-2 rounded-md border border-dashed p-1",
          {
            "border-accent-solid bg-accent-soft": dragging,
            "border-transparent": !dragging,
          },
        )}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <FormField label={composerLabel} helperText={composerHelp}>
          <Textarea
            rows={3}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onPaste={onPaste}
          />
        </FormField>
        {images.length > 0 && (
          <ul className="flex flex-wrap gap-2">
            {images.map((image) => (
              <li key={image.key} className="relative">
                <img
                  src={image.data}
                  alt={image.filename}
                  className="h-20 w-28 rounded-md border border-border object-cover"
                />
                <button
                  type="button"
                  onClick={() => remove(image.key)}
                  aria-label={t(
                    "bugReports.panel.removeImage",
                    "Remove {{name}}",
                    {
                      name: image.filename,
                    },
                  )}
                  className="absolute top-1 right-1 rounded bg-bg-secondary/90 p-0.5 text-text-muted hover:text-error"
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
        {imageError && (
          <p role="alert" className="text-xs text-error">
            {imageError}
          </p>
        )}
        {unreadable.length > 0 && (
          <p role="alert" className="text-xs text-error">
            {t(
              "bugReports.panel.imageUnreadable",
              "Could not read {{names}}. Try attaching again.",
              { names: unreadable.join(", ") },
            )}
          </p>
        )}
        <input
          ref={fileInput}
          type="file"
          accept={IMAGE_TYPES.join(",")}
          multiple
          className="hidden"
          aria-label={t("bugReports.conversation.attach", "Attach image")}
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            event.target.value = "";
          }}
        />
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-text-muted">
            {t(
              "bugReports.conversation.imagesHelp",
              "Paste, drop or attach up to {{max}} images.",
              { max: BUG_REPORT_LIMITS.attachmentsMax },
            )}
          </span>
          {footer}
          <Button
            variant="secondary"
            onClick={() => fileInput.current?.click()}
            disabled={!canAdd}
          >
            <ImagePlus aria-hidden="true" />
            {t("bugReports.conversation.attach", "Attach image")}
          </Button>
          <Button
            onClick={() => void send()}
            loading={sending}
            disabled={(!draft.trim() && images.length === 0) || reading > 0}
          >
            <Send aria-hidden="true" />
            {viewer === "admin"
              ? t("bugReports.conversation.sendAdmin", "Send to the reporter")
              : t("bugReports.conversation.sendReporter", "Send reply")}
          </Button>
        </div>
      </fieldset>
    </section>
  );
}
