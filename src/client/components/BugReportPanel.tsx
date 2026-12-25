import {
  AlertTriangle,
  Bug,
  Camera,
  CircleCheck,
  ImagePlus,
  Maximize2,
  Minus,
  Redo2,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  type ClipboardEvent,
  type DragEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";
import { Badge } from "@/client/components/Badge";
import { formatBytes } from "@/client/components/BugReportDetails";
import { Button } from "@/client/components/Button";
import {
  fixedContextLabel,
  fixedContextValue,
  requestText,
} from "@/client/components/bugReportContextText";
import { EmptyState } from "@/client/components/EmptyState";
import { FormField } from "@/client/components/FormField";
import { Modal, useModalController } from "@/client/components/Modal";
import { useConfirmLeave } from "@/client/components/NavGuard";
import { Textarea } from "@/client/components/Textarea";
import { useToast } from "@/client/components/Toast";
import { Tooltip } from "@/client/components/Tooltip";
import { UpdateDot } from "@/client/components/UpdateDot";
import { useBugReport } from "@/client/contexts/BugReportContext";
import {
  anchorFor,
  BUG_REPORT_UI_ATTR,
  boxOrNull,
  KEYBOARD_REDACTION,
  moveRedaction,
  nudgeRedaction,
  pointFraction,
  type Redaction,
  type RedactionCorner,
  rectBetween,
} from "@/client/lib/bugReportCapture";
import {
  type ContextItem,
  type ContextSnapshot,
  contextItems,
  contextPayload,
  FIXED_CONTEXT_KEYS,
} from "@/client/lib/bugReportContext";
import { IMAGE_TYPES, readAsDataUrl } from "@/client/lib/bugReportImages";
import { useMyBugReportUpdates } from "@/client/lib/myBugReportUpdates";
import { cn } from "@/client/lib/utils";

// NOTE: the "Report a problem" panel (#506, docs/bug-reports.md). Not a modal: a card floating in
// the corner, so the page behind it stays usable. Transparency is the requirement it is built
// around: every context item is listed with its real value (the optional ones with a checkbox), the server's own fields
// are listed, the images are previewed, and "See exactly what will be sent" shows the record the
// server answers for `?preview=true`, which is the record a send stores.

function ErrorLine({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="text-xs text-error">
      {children}
    </p>
  );
}

function ServerRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex gap-2">
      <dt className="shrink-0 text-text-secondary">{label}</dt>
      <dd className="min-w-0 break-words text-text-primary">{value}</dd>
    </div>
  );
}

function ContextRow({
  item,
  checked,
  onToggle,
  motive = false,
}: {
  item: Exclude<ContextItem, { fixed: true }>;
  checked: boolean;
  onToggle: () => void;
  // NOTE: the failure whose suggestion opened the panel (#551).
  motive?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  let label: ReactNode;
  let value: string;
  let stack: string[] = [];
  let eventId: string | undefined;
  if ("value" in item) {
    label = (
      <span className="text-xs text-text-secondary">
        {
          {
            browser: t("bugReports.context.browser", "Browser"),
            timezone: t("bugReports.context.timezone", "Time zone"),
          }[item.key]
        }
      </span>
    );
    value = item.value;
  } else if ("error" in item) {
    label = (
      <Badge variant="error" className="self-start">
        {t("bugReports.context.exception", "Exception")}
      </Badge>
    );
    ({ message: value, stack, eventId } = item.error);
  } else {
    label = (
      <Badge variant="error" className="self-start">
        {t("bugReports.context.requestKind", "Request")}
      </Badge>
    );
    value = requestText(t, item.request);
  }
  const valueClass = cn("font-mono text-xs break-all", {
    "text-text-primary": checked,
    "text-text-muted line-through": !checked,
  });
  return (
    <li
      className={cn("flex items-start gap-2", {
        "-m-1 rounded-md bg-error-soft p-1": motive,
      })}
    >
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={onToggle}
        className="mt-0.5 size-4 shrink-0 accent-accent-solid"
      />
      <div className="flex min-w-0 flex-col">
        <label htmlFor={id} className="flex min-w-0 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-1.5">
            {label}
            {motive && (
              <span className="text-xs font-medium text-error">
                {t("bugReports.context.motive", "The error that just happened")}
              </span>
            )}
          </span>
          <span className={valueClass}>{value}</span>
          {eventId && (
            <span className="text-xs text-text-secondary">
              {t("bugReports.context.eventId", "Error service event: {{id}}", {
                id: eventId,
              })}
            </span>
          )}
        </label>
        {/* NOTE: the stack goes with the error, so it is on screen too, folded since it is long
            (#550). */}
        {stack.length > 0 && (
          <details className="text-xs">
            <summary className="text-text-secondary">
              {t("bugReports.context.stack", "Stack trace")}
            </summary>
            <ol className={cn(valueClass, "flex flex-col gap-0.5 pt-1")}>
              {stack.map((line, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: an immutable list of lines
                <li key={i}>{line}</li>
              ))}
            </ol>
          </details>
        )}
      </div>
    </li>
  );
}

// NOTE: the items that always go (#541): listed with their value and no checkbox.
function FixedContextList({ snapshot }: { snapshot: ContextSnapshot }) {
  const { t } = useTranslation();
  return (
    <dl className="flex flex-col gap-1 text-xs">
      {FIXED_CONTEXT_KEYS.map((key) => (
        <div key={key} className="flex gap-2">
          <dt className="shrink-0 text-text-secondary">
            {fixedContextLabel(t, key)}
          </dt>
          <dd className="min-w-0 font-mono break-all text-text-primary">
            {fixedContextValue(t, key, snapshot)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// NOTE: a UI-only key for a draft image. A counter, not crypto.randomUUID, which does not exist
// outside a secure context (the app over plain HTTP on a LAN address).
let imageCounter = 0;
export function nextImageId(): string {
  imageCounter += 1;
  return `image-${Date.now()}-${imageCounter}`;
}

// NOTE: the editor's shortcuts, shown in its buttons' tooltips. Read once: the platform does not change.
const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.userAgent);
const UNDO_KEYS = IS_MAC ? "⌘Z" : "Ctrl+Z";
const REDO_KEYS = IS_MAC ? "⌘⇧Z" : "Ctrl+Shift+Z";

// NOTE: taking an image out of the report is one click and asks nothing (#541); the toast's Undo
// puts it back where it was, with its boxes if it is a capture. Each removal gets its own toast
// (`stack`), since two of them undo two different images.
function useRemoveImageWithUndo() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { removeImage, restoreImage } = useBugReport();
  return (id: string, message: string) => {
    const removed = removeImage(id);
    if (!removed) return;
    showToast(message, "info", {
      stack: true,
      action: {
        label: t("bugReports.panel.undo", "Undo"),
        onClick: () => {
          restoreImage(removed);
        },
      },
    });
  };
}

export function BugReportPanel() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const navigate = useNavigate();
  const confirmLeave = useConfirmLeave();
  const {
    draft,
    account,
    reporter,
    transport,
    previewDebounceMs,
    closeReport,
    returnFocus,
    descriptionRef,
    discard,
    restoreDraft,
    sending,
    setSending,
    generation,
    reading,
    beginRead,
    finishRead,
    unreadable,
    failRead,
    clearUnreadable,
    completeSend,
    setDescription,
    toggleContextItem,
    imagesKept,
    captureError,
    captureScreen,
    captureEdits,
    refreshing,
    showPayload,
    setShowPayload,
  } = useBugReport();
  const expand = useModalController<string>();
  const removeWithUndo = useRemoveImageWithUndo();

  // NOTE: non-modal, but opening it moves focus into it like any dialog, so a keyboard or screen reader
  // user lands on the form; closing it returns focus to what opened it (the user menu's trigger, not
  // its vanishing item, whose own focus restore the menu skips for this item).
  useEffect(() => {
    const returnTo = returnFocus.current;
    descriptionRef.current?.focus();
    return () => {
      if (returnTo?.isConnected) {
        returnTo.focus();
        return;
      }
      // NOTE: opened from the pill, which unmounts while the panel is open: minimizing focuses the
      // pill that takes its place, so a keyboard user stays where they were.
      document.querySelector<HTMLElement>(`[${BUG_REPORT_PILL_ATTR}]`)?.focus();
    };
  }, [returnFocus, descriptionRef]);
  const titleId = useId();
  const reportUpdates = useMyBugReportUpdates(true);
  const fileInput = useRef<HTMLInputElement>(null);
  const [imageError, setImageError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // NOTE: the image shown whole under the thumbnails (#531): a thumbnail is a crop, so this is how a
  // person sees everything an attached screenshot carries before sending it.
  const [expanded, setExpanded] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // NOTE: each answer is tied to the payload it was computed for. After an edit the previous record
  // stays on screen, marked as being updated, until the answer for the new draft arrives (#541: the
  // section used to vanish and come back on every keystroke); while it is marked, Send waits, so
  // what a send stores is always the record the person last saw as current.
  const [preview, setPreview] = useState<{
    for: unknown;
    text: string | null;
    error: string | null;
  }>({ for: null, text: null, error: null });
  // NOTE: Codex r1 on #1015. A preview that failed asks again on Retry; until one arrives for the
  // current draft, Send waits (an error is not a record the person saw).
  const [previewAttempt, setPreviewAttempt] = useState(0);

  const optionalItems = useMemo(
    () =>
      draft.snapshot
        ? contextItems(draft.snapshot).filter(
            (item): item is Exclude<ContextItem, { fixed: true }> =>
              !("fixed" in item),
          )
        : [],
    [draft.snapshot],
  );
  const settingItems = optionalItems.filter((item) => "value" in item);
  const errorItems = optionalItems.filter((item) => !("value" in item));
  const excluded = useMemo(() => new Set(draft.excluded), [draft.excluded]);

  const payload = useMemo(
    () => ({
      description: draft.description,
      context: draft.snapshot ? contextPayload(draft.snapshot, excluded) : {},
      attachments: draft.images.map((image) => ({
        filename: image.filename,
        contentType: image.contentType,
        data: image.dataUrl,
      })),
    }),
    [draft.description, draft.snapshot, draft.images, excluded],
  );

  // NOTE: what a preview answer is tied to: the payload and the reporter the server will name, so a
  // name saved behind the panel hides the old record too.
  const previewKey = useMemo(
    () => ({ payload, reporter }),
    [payload, reporter],
  );

  const canAddImage =
    !sending &&
    draft.images.length + reading < BUG_REPORT_LIMITS.attachmentsMax;
  const canCapture = canAddImage;
  const previewStale = preview.for !== previewKey;

  // NOTE: an image still being read, or a capture whose boxes are still being painted in, is part
  // of the report the person means to send.
  const canSend =
    draft.description.trim().length > 0 &&
    !sending &&
    reading === 0 &&
    refreshing === 0 &&
    !(showPayload && (previewStale || preview.text === null));
  const captures = draft.images.filter((image) => captureEdits[image.id]);
  const otherImages = draft.images.filter((image) => !captureEdits[image.id]);

  // NOTE: the server computes the preview with the same code that stores the report, so what this
  // shows is what a send writes, server fields included. Refreshed as the draft changes.
  useEffect(() => {
    // NOTE: while a box is on screen but not yet painted into its capture (a drag, a re-encoding),
    // the image in the draft still shows what the box covers, and it must not leave the browser,
    // not even for a preview; the request goes once the image carries the box.
    if (!showPayload || refreshing > 0) return;
    // NOTE: Retry asks again for the same draft.
    void previewAttempt;
    let cancelled = false;
    // NOTE: also with no description yet (#541): the record shows it empty until there is one.
    const timer = setTimeout(async () => {
      const result = await transport.preview(payload, account);
      if (cancelled) return;
      if (result.ok) {
        setPreview({
          for: previewKey,
          text: JSON.stringify(result.value, null, 2),
          error: null,
        });
      } else {
        setPreview({
          for: previewKey,
          text: null,
          error:
            result.error ??
            t("bugReports.panel.previewFailed", "Could not load the preview."),
        });
      }
    }, previewDebounceMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    showPayload,
    refreshing,
    payload,
    previewKey,
    t,
    transport,
    account,
    previewDebounceMs,
    previewAttempt,
  ]);

  async function onFiles(files: FileList | File[] | null) {
    setImageError(null);
    clearUnreadable();
    const startedIn = generation;
    for (const file of Array.from(files ?? [])) {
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
      // NOTE: the provider reserves the slot (images plus reads in flight), so neither one selection
      // nor two selections racing each other can go past the limit.
      if (!beginRead(startedIn)) {
        setImageError(
          t("bugReports.panel.tooManyImages", "At most {{max}} images.", {
            max: BUG_REPORT_LIMITS.attachmentsMax,
          }),
        );
        break;
      }
      void readAsDataUrl(file).then(
        (dataUrl) =>
          finishRead(startedIn, {
            id: nextImageId(),
            filename: file.name,
            contentType: file.type,
            size: file.size,
            dataUrl,
          }),
        () => failRead(startedIn, file.name),
      );
    }
    if (fileInput.current) fileInput.current.value = "";
  }

  async function send() {
    const sentFrom = generation;
    setSending(sentFrom, true);
    setSubmitError(null);
    try {
      const result = await transport.send(payload, account);
      if (result.ok) {
        // NOTE: a draft that is gone (another account signed in meanwhile) is not this send's to
        // clear, nor to announce.
        if (!completeSend(sentFrom)) return;
        // NOTE: a resend the server deduplicated (a double click, a retry after an answer that was
        // lost) is a sent report for the person; `deduplicated` is for integrations, not this toast.
        showToast(
          t("bugReports.panel.sent", "Report sent. Thank you."),
          "success",
          {
            id: "bug-report-sent",
            action: {
              label: t("bugReports.panel.seeReports", "See my reports"),
              // NOTE: through the unsaved-changes guard: a form being edited behind the panel asks first.
              onClick: () =>
                confirmLeave(() => navigate("/settings/bug-reports")),
            },
          },
        );
        return;
      }
      setSubmitError(
        result.error ??
          t(
            "bugReports.panel.sendFailed",
            "Could not send the report. Try again.",
          ),
      );
    } finally {
      setSending(sentFrom, false);
    }
  }

  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-labelledby={titleId}
      {...{ [BUG_REPORT_UI_ATTR]: "" }}
      className="fixed right-4 bottom-4 z-(--z-floating-card) flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md flex-col overflow-hidden rounded-xl border border-border bg-bg-secondary shadow-xl"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
        {/* NOTE: the icon gives way on a phone, so the title and "See my reports" both fit at 390. */}
        <Bug
          className="hidden size-4 shrink-0 text-text-muted sm:block"
          aria-hidden="true"
        />
        <h2
          id={titleId}
          className="min-w-0 flex-1 truncate text-base font-semibold text-text-primary"
        >
          {t("bugReports.panel.title", "Report a problem")}
        </h2>
        {/* NOTE: the way to the person's own reports (#524), in the header, away from Send and
            Discard. Leaving minimizes the panel, which keeps the draft (the pill stays on every page),
            and goes through the unsaved-changes guard of a form behind it. */}
        <button
          type="button"
          onClick={() =>
            confirmLeave(() => {
              closeReport();
              navigate("/settings/bug-reports");
            })
          }
          disabled={sending}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-1 py-1 text-xs font-medium text-accent hover:bg-bg-hover"
        >
          {t("bugReports.panel.myReports", "See my reports")}
          {reportUpdates && <UpdateDot />}
        </button>
        <button
          type="button"
          onClick={closeReport}
          disabled={sending}
          aria-label={t(
            "bugReports.panel.minimize",
            "Minimize (the draft is kept)",
          )}
          className="rounded-md p-1 text-text-muted hover:bg-bg-hover hover:text-text-primary"
        >
          <Minus className="size-4" aria-hidden="true" />
        </button>
      </header>

      {/* NOTE: the body scrolls between the header and the footer (min-h-0 lets a flex child shrink
          below its content; a fieldset does not scroll reliably itself, so a div does). Nothing in
          the draft changes while a send is in flight: the send carries the payload as it was, and a
          success clears the draft. */}
      <div
        data-testid="bug-report-panel-body"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
      >
        {/* NOTE: an image is pasted into the description or dropped anywhere on the form, as in the
            conversation's reply box (#530); pasted text stays text. */}
        <fieldset
          disabled={sending}
          className={cn(
            "flex min-w-0 flex-col gap-5 border border-dashed px-4 py-4",
            {
              "border-accent-solid bg-accent-soft": dragging,
              "border-transparent": !dragging,
            },
          )}
          onDragOver={(event: DragEvent<HTMLFieldSetElement>) => {
            if (sending || !event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(event: DragEvent<HTMLFieldSetElement>) => {
            if (
              event.currentTarget.contains(event.relatedTarget as Node | null)
            )
              return;
            setDragging(false);
          }}
          onDrop={(event: DragEvent<HTMLFieldSetElement>) => {
            setDragging(false);
            if (sending) return;
            const files = Array.from(event.dataTransfer?.files ?? []);
            if (files.length === 0) return;
            event.preventDefault();
            void onFiles(files);
          }}
        >
          <p className="text-sm text-text-muted">
            {t(
              "bugReports.panel.intro",
              "Describe the problem and check what goes with it below, unchecking anything you do not want to send.",
            )}
          </p>

          <FormField
            label={t("bugReports.panel.description", "What happened?")}
            required
          >
            <Textarea
              ref={descriptionRef}
              value={draft.description}
              onChange={(event) => setDescription(event.target.value)}
              onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
                const files = Array.from(
                  event.clipboardData?.files ?? [],
                ).filter((file) => file.type.startsWith("image/"));
                if (files.length === 0) return;
                event.preventDefault();
                void onFiles(files);
              }}
              maxLength={BUG_REPORT_LIMITS.descriptionMax}
              rows={4}
              placeholder={t(
                "bugReports.panel.descriptionPlaceholder",
                "What did you do, what did you expect, and what happened instead?",
              )}
            />
          </FormField>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-text-primary">
                {t("bugReports.panel.images", "Screenshots")}
              </h3>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void captureScreen()}
                  data-capture-screen=""
                  disabled={!canCapture}
                >
                  <Camera aria-hidden="true" />
                  {t("bugReports.panel.capture", "Capture screen")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => fileInput.current?.click()}
                  disabled={!canAddImage}
                >
                  <ImagePlus aria-hidden="true" />
                  {t("bugReports.panel.attach", "Attach image")}
                </Button>
              </div>
              <input
                ref={fileInput}
                type="file"
                accept={IMAGE_TYPES.join(",")}
                multiple
                className="hidden"
                aria-label={t("bugReports.panel.attach", "Attach image")}
                onChange={(event) => void onFiles(event.target.files)}
              />
            </div>
            <p className="text-xs text-text-muted">
              {t(
                "bugReports.panel.imagesHelp",
                "Paste, drop or attach PNG, JPEG, WebP or GIF, up to {{max}} images of {{size}} each.",
                {
                  max: BUG_REPORT_LIMITS.attachmentsMax,
                  size: formatBytes(BUG_REPORT_LIMITS.attachmentBytesMax),
                },
              )}
            </p>
            {imageError && <ErrorLine>{imageError}</ErrorLine>}
            {unreadable.length > 0 && (
              <ErrorLine>
                {t(
                  "bugReports.panel.imageUnreadable",
                  "Could not read {{names}}. Try attaching again.",
                  { names: unreadable.join(", ") },
                )}
              </ErrorLine>
            )}
            {captureError && (
              <ErrorLine>
                {t(
                  "bugReports.panel.captureFailedPlain",
                  "Could not capture the screen. Try again, or attach an image instead.",
                )}
              </ErrorLine>
            )}
            {captures.map((image) => (
              <CaptureEditor
                key={image.id}
                id={image.id}
                disabled={sending}
                onExpand={() => expand.open(image.id)}
              />
            ))}
            {!imagesKept && draft.images.length > 0 && (
              <p className="text-xs text-warning">
                {t(
                  "bugReports.panel.imagesNotKept",
                  "The images are too big to keep across a reload: they last while this tab is open.",
                )}
              </p>
            )}
            {otherImages.length > 0 && (
              <ul className="grid grid-cols-3 gap-2">
                {otherImages.map((image) => (
                  <li key={image.id} className="relative flex flex-col gap-1">
                    <button
                      type="button"
                      onClick={() =>
                        setExpanded((id) => (id === image.id ? null : image.id))
                      }
                      aria-pressed={expanded === image.id}
                      aria-label={t(
                        "bugReports.panel.viewImage",
                        "Show {{name}} whole",
                        { name: image.filename },
                      )}
                      className="block rounded-md aria-pressed:ring-2 aria-pressed:ring-accent-solid"
                    >
                      <img
                        src={image.dataUrl}
                        alt={image.filename}
                        className="h-20 w-full rounded-md border border-border object-cover"
                      />
                    </button>
                    <span className="truncate text-xs text-text-muted">
                      {image.filename} · {formatBytes(image.size)}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        removeWithUndo(
                          image.id,
                          t("bugReports.panel.imageRemoved", "Image removed"),
                        )
                      }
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
            {otherImages
              .filter((image) => image.id === expanded)
              .map((image) => (
                <img
                  key={image.id}
                  src={image.dataUrl}
                  alt={image.filename}
                  data-bug-report-image-whole=""
                  className="max-h-[60dvh] w-full rounded-md border border-border object-contain"
                />
              ))}
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-text-primary">
              {t("bugReports.panel.contextTitle", "Sent with the report")}
            </h3>
            {draft.snapshot && <FixedContextList snapshot={draft.snapshot} />}
            {settingItems.length > 0 && (
              <ul className="flex flex-col gap-2">
                {settingItems.map((item) => (
                  <ContextRow
                    key={item.key}
                    item={item}
                    checked={!excluded.has(item.key)}
                    onToggle={() => toggleContextItem(item.key)}
                  />
                ))}
              </ul>
            )}
            {/* NOTE: the recent errors stand apart, under their own heading with the count, so a
                failure does not read as one more setting; a long list scrolls inside its own box. */}
            {errorItems.length > 0 && (
              <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
                <legend className="mb-2 flex items-center gap-1.5 p-0 text-xs font-semibold text-text-primary">
                  <AlertTriangle
                    className="size-3.5 shrink-0 text-error"
                    aria-hidden="true"
                  />
                  {t("bugReports.panel.recentErrors", "Recent errors ({{n}})", {
                    n: errorItems.length,
                  })}
                </legend>
                <ul className="flex max-h-72 flex-col gap-3 overflow-y-auto rounded-md border border-border p-2">
                  {errorItems.map((item) => (
                    <ContextRow
                      key={item.key}
                      item={item}
                      checked={!excluded.has(item.key)}
                      onToggle={() => toggleContextItem(item.key)}
                      motive={draft.snapshot?.motive === item.key}
                    />
                  ))}
                </ul>
              </fieldset>
            )}
            {draft.snapshot &&
              draft.snapshot.errors.length === 0 &&
              draft.snapshot.requests.length === 0 && (
                // NOTE: fazer-ai/projects#1343. A line of the report form, so the narrow variant.
                <EmptyState
                  inline
                  icon={CircleCheck}
                  title={t(
                    "bugReports.panel.noRecentErrors",
                    "No errors or failed requests on this page so far",
                  )}
                />
              )}
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-text-primary">
              {t("bugReports.panel.serverTitle", "Added by the server")}
            </h3>
            <dl className="flex flex-col gap-1 text-xs">
              <ServerRow
                label={t("bugReports.server.reporter", "Reported by")}
                value={
                  reporter.name
                    ? `${reporter.name} (${reporter.email})`
                    : reporter.email
                }
              />
              <ServerRow
                label={t("bugReports.server.source", "Sent from")}
                value={t("bugReports.server.sourceWeb", "The app")}
              />
              <ServerRow
                label={t("bugReports.server.status", "Status")}
                value={t("bugReports.status.new", "New")}
              />
              <ServerRow
                label={t("bugReports.server.createdAt", "Sent at")}
                value={t("bugReports.panel.whenSent", "the moment you send it")}
              />
            </dl>
            <p className="text-xs text-text-muted">
              {t(
                "bugReports.panel.notStored",
                "Your IP address and your browser's user agent are not stored.",
              )}
            </p>
          </section>

          <section className="flex flex-col gap-2">
            <Button
              variant="ghost"
              size="sm"
              className="self-start"
              aria-expanded={showPayload}
              onClick={() => setShowPayload(!showPayload)}
            >
              {showPayload
                ? t("bugReports.panel.hidePayload", "Hide what will be sent")
                : t(
                    "bugReports.panel.showPayload",
                    "See exactly what will be sent",
                  )}
            </Button>
            {showPayload && (
              <div className="flex flex-col gap-1">
                {/* NOTE: the line is always there, so the status appearing and going does not move
                    the record under it. */}
                <p
                  className="min-h-4 text-xs text-text-muted"
                  aria-live="polite"
                >
                  {previewStale &&
                    t(
                      "bugReports.panel.previewUpdating",
                      "Updating the record",
                    )}
                </p>
                {preview.error && (
                  <div className="flex items-center gap-2">
                    <ErrorLine>{preview.error}</ErrorLine>
                    {!previewStale && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setPreview({ for: null, text: null, error: null });
                          setPreviewAttempt((n) => n + 1);
                        }}
                      >
                        {t("common.retry", "Retry")}
                      </Button>
                    )}
                  </div>
                )}
                {/* NOTE: mounted once and updated in place: an edit keeps the previous record on
                    screen, dimmed and busy, until the new one arrives. */}
                <section
                  aria-label={t(
                    "bugReports.panel.payloadLabel",
                    "The record that will be stored",
                  )}
                  aria-busy={previewStale}
                  data-testid="bug-report-record"
                  className={cn(
                    "min-h-24 rounded-md bg-bg-tertiary transition-opacity",
                    { "opacity-60": previewStale && preview.text !== null },
                  )}
                >
                  {preview.text !== null && (
                    <pre className="max-h-64 overflow-auto p-2 font-mono text-xs text-text-primary">
                      {preview.text}
                    </pre>
                  )}
                </section>
                <p className="text-xs text-text-muted">
                  {t(
                    "bugReports.panel.payloadHelp",
                    "The images go as they are in the previews above. Here each one is listed by name, type, size and fingerprint (sha256).",
                  )}
                </p>
              </div>
            )}
          </section>
        </fieldset>
      </div>

      <Modal
        modal={expand}
        size="xl"
        title={t(
          "bugReports.panel.captureExpandedTitle",
          "Cover what you do not want to send",
        )}
        footer={({ requestClose }) => (
          <div className="flex justify-end">
            <Button onClick={requestClose}>
              {t("bugReports.panel.captureExpandedDone", "Done")}
            </Button>
          </div>
        )}
      >
        {expand.payload && captureEdits[expand.payload] && (
          <CaptureEditor id={expand.payload} disabled={sending} expanded />
        )}
      </Modal>

      <footer className="flex shrink-0 flex-col gap-2 border-t border-border bg-bg-secondary px-4 py-3">
        {submitError && <ErrorLine>{submitError}</ErrorLine>}
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              // NOTE: no confirmation: the draft goes, and the toast's Undo brings it all back
              // (text, context choices, images, captures with their boxes and history).
              const discarded = discard();
              if (!discarded) return;
              showToast(
                t("bugReports.panel.reportDiscarded", "Report discarded"),
                "info",
                {
                  id: "bug-report-discarded",
                  action: {
                    label: t("bugReports.panel.undo", "Undo"),
                    onClick: () => {
                      restoreDraft(discarded);
                    },
                  },
                },
              );
            }}
            disabled={sending}
          >
            {t("bugReports.panel.discard", "Discard")}
          </Button>
          <Button
            onClick={() => void send()}
            disabled={!canSend}
            loading={sending}
          >
            {t("bugReports.panel.send", "Send report")}
          </Button>
        </div>
      </footer>
    </section>
  );
}

// NOTE: a capture already in the draft (#541), shown with the boxes drawn over it: dragging on the
// image draws a box and shows it under the pointer while the drag goes on, dragging a box moves it,
// dragging one of its corners resizes it. Every change re-encodes the attached image with the boxes
// painted into the pixels, so nothing under a box is ever sent. The same editor opens large in a
// dialog ("Expand"), on the same boxes. The keyboard keeps its own way in: "Add a box", hidden until
// it is focused, then the arrows on a box.
type EditorDrag =
  | {
      kind: "draw";
      from: { x: number; y: number };
      to: { x: number; y: number };
    }
  | {
      kind: "move";
      index: number;
      from: { x: number; y: number };
      start: Redaction;
      to: { x: number; y: number };
    }
  | {
      kind: "resize";
      index: number;
      anchor: { x: number; y: number };
      to: { x: number; y: number };
    };

const CORNERS: RedactionCorner[] = ["nw", "ne", "sw", "se"];

function cornerStyle(r: Redaction, corner: RedactionCorner) {
  const x = corner === "nw" || corner === "sw" ? r.x : r.x + r.width;
  const y = corner === "nw" || corner === "ne" ? r.y : r.y + r.height;
  return { left: `${x * 100}%`, top: `${y * 100}%` };
}

function percentStyle(r: Redaction) {
  return {
    left: `${r.x * 100}%`,
    top: `${r.y * 100}%`,
    width: `${r.width * 100}%`,
    height: `${r.height * 100}%`,
  };
}

// NOTE: what the drag in progress turns the boxes into, the same function for the live view and for
// the commit on release, so what is let go is exactly what was on screen.
function applyDrag(redactions: Redaction[], drag: EditorDrag): Redaction[] {
  if (drag.kind === "draw") {
    const box = boxOrNull(rectBetween(drag.from, drag.to));
    return box ? [...redactions, box] : redactions;
  }
  if (drag.kind === "move") {
    const moved = moveRedaction(
      drag.start,
      drag.to.x - drag.from.x,
      drag.to.y - drag.from.y,
    );
    return redactions.map((r, i) => (i === drag.index ? moved : r));
  }
  const resized = boxOrNull(rectBetween(drag.anchor, drag.to));
  return resized
    ? redactions.map((r, i) => (i === drag.index ? resized : r))
    : redactions;
}

function CaptureEditor({
  id,
  disabled,
  expanded = false,
  onExpand,
}: {
  id: string;
  disabled: boolean;
  expanded?: boolean;
  onExpand?: () => void;
}) {
  const { t } = useTranslation();
  const {
    captureEdits,
    setCaptureRedactions,
    setCaptureDragging,
    undoCapture,
    redoCapture,
  } = useBugReport();
  const removeWithUndo = useRemoveImageWithUndo();
  const edit = captureEdits[id];
  // NOTE: Undo and Redo can take away the box that has the focus, or disable the button that does;
  // the focus then moves to the last box, else to Add a box, instead of falling to the page, where
  // the next shortcut would no longer reach the editor.
  const section = useRef<HTMLElement>(null);
  const [historyStep, setHistoryStep] = useState(0);
  const walkHistory = (step: (id: string) => void) => {
    const hadFocus = section.current?.contains(document.activeElement) ?? false;
    step(id);
    if (hadFocus) setHistoryStep((n) => n + 1);
  };
  const redactions = edit?.redactions ?? [];
  const setRedactions = (next: Redaction[]) => setCaptureRedactions(id, next);
  const [drag, setDrag] = useState<EditorDrag | null>(null);
  const dragKey = useId();
  const dragging = drag !== null;
  // NOTE: until the pointer is let go, the boxes on screen are not in the image yet; Send waits.
  // Unmounting mid-drag (the panel minimized) drops the drag and releases the wait.
  useEffect(() => {
    if (!dragging) return;
    setCaptureDragging(dragKey, true);
    return () => setCaptureDragging(dragKey, false);
  }, [dragging, dragKey, setCaptureDragging]);
  const [selected, setSelected] = useState<number | null>(null);
  const frame = useRef<HTMLDivElement>(null);
  const keyboardHelpId = useId();
  // NOTE: the boxes are buttons, so a keyboard can reach, move, resize and remove them; a box added
  // from the keyboard takes the focus.
  const boxes = useRef<(HTMLButtonElement | null)[]>([]);
  const [focusBox, setFocusBox] = useState<number | null>(null);
  const boxCount = edit?.redactions.length ?? 0;
  useEffect(() => {
    if (historyStep === 0) return;
    const active = document.activeElement;
    const kept =
      active instanceof HTMLElement &&
      section.current?.contains(active) &&
      !(active as HTMLButtonElement).disabled;
    if (!kept) setFocusBox(boxCount > 0 ? boxCount - 1 : -1);
  }, [historyStep, boxCount]);
  // NOTE: -1 is "Add a box", where the focus goes when the last box is removed.
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusBox === null) return;
    if (focusBox < 0) {
      actions.current
        ?.querySelector<HTMLButtonElement>("[data-add-box]")
        ?.focus();
    } else {
      boxes.current[focusBox]?.focus();
    }
    setFocusBox(null);
  }, [focusBox]);

  if (!edit) return null;

  const at = (event: React.PointerEvent) => {
    const r = frame.current?.getBoundingClientRect();
    return pointFraction(
      { x: event.clientX, y: event.clientY },
      r
        ? { left: r.left, top: r.top, width: r.width, height: r.height }
        : { left: 0, top: 0, width: 0, height: 0 },
    );
  };
  const begin = (event: React.PointerEvent, next: EditorDrag) => {
    if (disabled || event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    frame.current?.setPointerCapture?.(event.pointerId);
    setDrag(next);
  };
  const shown = drag ? applyDrag(redactions, drag) : redactions;
  // NOTE: a box being drawn is shown even while it is still too thin to keep.
  const drawing =
    drag?.kind === "draw" ? rectBetween(drag.from, drag.to) : null;

  // NOTE: the removed box had the focus (Delete) or its × did; the focus moves to the box that
  // takes its place, else the previous one, else "Add a box", never to the page.
  const removeBox = (index: number) => {
    const rest = redactions.filter((_, j) => j !== index);
    setRedactions(rest);
    const next = rest.length === 0 ? null : Math.min(index, rest.length - 1);
    setSelected(next);
    setFocusBox(next ?? -1);
  };

  return (
    <section
      ref={section}
      aria-label={t("bugReports.panel.captureLabel", "Captured screen")}
      // NOTE: Undo and Redo of the boxes, for focus anywhere in the editor (a box, its buttons); the
      // description is outside it, so its own Ctrl+Z is never taken.
      onKeyDown={(event) => {
        if (disabled || !(event.metaKey || event.ctrlKey) || event.altKey) {
          return;
        }
        const key = event.key.toLowerCase();
        const redo = (key === "z" && event.shiftKey) || key === "y";
        if (key !== "z" && !redo) return;
        event.preventDefault();
        walkHistory(redo ? redoCapture : undoCapture);
      }}
      className={cn("flex flex-col gap-2", {
        "rounded-md border border-border p-2": !expanded,
      })}
    >
      <p className="text-xs text-text-muted">
        {t(
          "bugReports.panel.captureHelp",
          "Drag over the image to cover what should not go in the report.",
        )}
      </p>
      <div
        ref={frame}
        data-testid="capture-frame"
        className={cn(
          "relative cursor-crosshair touch-none self-center select-none",
          {
            "w-full": !expanded,
            // NOTE: on a phone the dialog's side padding would leave the capture narrower than in
            // the panel itself; it runs edge to edge instead.
            "-mx-6 w-[calc(100%+3rem)] sm:mx-0 sm:w-auto": expanded,
          },
        )}
        onPointerDown={(event) => {
          const p = at(event);
          setSelected(null);
          begin(event, { kind: "draw", from: p, to: p });
        }}
        onPointerMove={(event) => {
          if (!drag) return;
          const to = at(event);
          setDrag({ ...drag, to });
        }}
        onPointerUp={(event) => {
          if (!drag) return;
          const done = { ...drag, to: at(event) };
          setDrag(null);
          const next = applyDrag(redactions, done);
          if (next !== redactions) setRedactions(next);
          // NOTE: the box a pointer selected takes the focus, so Delete and the arrows act on the box
          // the person sees selected (the pointerdown's preventDefault skips the native focus).
          if (done.kind === "draw" && next !== redactions) {
            setSelected(next.length - 1);
            setFocusBox(next.length - 1);
          }
        }}
        onPointerCancel={() => setDrag(null)}
      >
        <img
          src={edit.original}
          alt={t("bugReports.panel.captureLabel", "Captured screen")}
          draggable={false}
          className={cn("block rounded", {
            "w-full": !expanded,
            // NOTE: on a phone the screen's width is the limit, so the capture takes all of it and
            // the dialog scrolls; from sm up it fits the viewport's height instead.
            "w-full sm:max-h-[calc(100dvh-14rem)] sm:w-auto sm:max-w-full":
              expanded,
          })}
        />
        {shown.map((r, i) => (
          <button
            type="button"
            // biome-ignore lint/suspicious/noArrayIndexKey: a box is identified by its place in the list
            key={i}
            ref={(el) => {
              boxes.current[i] = el;
            }}
            aria-label={t("bugReports.panel.captureBox", "Black box {{n}}", {
              n: i + 1,
            })}
            aria-describedby={keyboardHelpId}
            className={cn(
              "absolute cursor-move bg-black focus-visible:outline-none",
              {
                "ring-2 ring-accent-solid": selected === i,
                "focus-visible:ring-2 focus-visible:ring-accent-solid":
                  selected !== i,
              },
            )}
            style={percentStyle(r)}
            onFocus={() => setSelected(i)}
            onPointerDown={(event) => {
              const p = at(event);
              setSelected(i);
              if (!disabled) event.currentTarget.focus({ preventScroll: true });
              begin(event, {
                kind: "move",
                index: i,
                from: p,
                start: r,
                to: p,
              });
            }}
            onKeyDown={(event) => {
              if (disabled) return;
              if (event.key === "Delete" || event.key === "Backspace") {
                event.preventDefault();
                removeBox(i);
                return;
              }
              const next = nudgeRedaction(r, event.key, event.shiftKey);
              if (!next) return;
              event.preventDefault();
              setRedactions(redactions.map((b, j) => (j === i ? next : b)));
            }}
          />
        ))}
        {drawing && (
          <div
            data-testid="capture-drawing"
            aria-hidden="true"
            className="pointer-events-none absolute bg-black ring-1 ring-accent-solid"
            style={percentStyle(drawing)}
          />
        )}
        {selected !== null &&
          !drag &&
          redactions[selected] &&
          CORNERS.map((corner) => (
            <span
              key={corner}
              aria-hidden="true"
              data-corner={corner}
              className={cn(
                "absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-sm border-2 border-accent-solid bg-bg-primary",
                {
                  "cursor-nwse-resize": corner === "nw" || corner === "se",
                  "cursor-nesw-resize": corner === "ne" || corner === "sw",
                },
              )}
              style={cornerStyle(redactions[selected] as Redaction, corner)}
              onPointerDown={(event) => {
                const r = redactions[selected] as Redaction;
                boxes.current[selected]?.focus({ preventScroll: true });
                begin(event, {
                  kind: "resize",
                  index: selected,
                  anchor: anchorFor(r, corner),
                  to: at(event),
                });
              }}
            />
          ))}
        {selected !== null && !drag && redactions[selected] && (
          <button
            type="button"
            aria-label={t(
              "bugReports.panel.captureRemoveBox",
              "Remove box {{n}}",
              {
                n: selected + 1,
              },
            )}
            disabled={disabled}
            className="absolute -translate-y-full rounded-sm border border-border bg-bg-secondary p-0.5 text-text-primary hover:text-error"
            style={{
              left: `${Math.min(1, (redactions[selected] as Redaction).x + (redactions[selected] as Redaction).width) * 100}%`,
              top: `${(redactions[selected] as Redaction).y * 100}%`,
              transform: "translate(-100%, -100%)",
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => removeBox(selected)}
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>
      <p id={keyboardHelpId} className="sr-only">
        {t(
          "bugReports.panel.captureKeyboardHelp",
          "Use arrow keys to move the box, Shift with an arrow key to resize it, and Delete to remove it.",
        )}
      </p>
      <div
        ref={actions}
        className="flex flex-wrap items-center justify-end gap-2"
      >
        <div className="mr-auto flex gap-1">
          <Tooltip content={UNDO_KEYS}>
            <span>
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled || edit.past.length === 0}
                onClick={() => walkHistory(undoCapture)}
              >
                <Undo2 aria-hidden="true" />
                {t("bugReports.panel.undo", "Undo")}
              </Button>
            </span>
          </Tooltip>
          <Tooltip content={REDO_KEYS}>
            <span>
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled || edit.future.length === 0}
                onClick={() => walkHistory(redoCapture)}
              >
                <Redo2 aria-hidden="true" />
                {t("bugReports.panel.redo", "Redo")}
              </Button>
            </span>
          </Tooltip>
        </div>
        {/* NOTE: the keyboard's way to place a box; a mouse or a finger draws one instead, so it only
            shows on a keyboard focus (:focus-visible). Removing the last box focuses it even after a
            mouse click, and a plain :focus would pop it up under the pointer. */}
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          aria-describedby={keyboardHelpId}
          data-add-box=""
          className="sr-only focus-visible:not-sr-only"
          onClick={() => {
            setRedactions([...redactions, KEYBOARD_REDACTION]);
            setFocusBox(redactions.length);
          }}
        >
          {t("bugReports.panel.captureAddBox", "Add a box")}
        </Button>
        {redactions.length > 0 && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setRedactions([]);
              setSelected(null);
              // NOTE: this button goes with the boxes; the focus stays in the editor.
              setFocusBox(-1);
            }}
            disabled={disabled}
          >
            {t("bugReports.panel.captureClear", "Remove the boxes")}
          </Button>
        )}
        {!expanded && (
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                removeWithUndo(
                  id,
                  t("bugReports.panel.captureDiscarded", "Capture discarded"),
                );
                // NOTE: the editor goes with the capture; the focus lands on the way to take another.
                document
                  .querySelector<HTMLButtonElement>("[data-capture-screen]")
                  ?.focus();
              }}
              disabled={disabled}
            >
              <Trash2 aria-hidden="true" />
              {t("bugReports.panel.captureDiscard", "Discard capture")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={onExpand}
              disabled={disabled}
            >
              <Maximize2 aria-hidden="true" />
              {t("bugReports.panel.captureExpand", "Expand capture")}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}

const BUG_REPORT_PILL_ATTR = "data-bug-report-pill";

// NOTE: the minimized panel: a pill in the corner while a draft is in progress, on every page.
export function BugReportPill({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={onOpen}
      {...{ [BUG_REPORT_UI_ATTR]: "", [BUG_REPORT_PILL_ATTR]: "" }}
      className="fixed right-4 bottom-4 z-(--z-floating-card) inline-flex items-center gap-2 rounded-full border border-border bg-bg-secondary px-4 py-2 text-sm font-medium text-text-primary shadow-lg hover:bg-bg-hover"
    >
      <Bug className="size-4" aria-hidden="true" />
      {t("bugReports.pill", "Report in progress")}
    </button>
  );
}
