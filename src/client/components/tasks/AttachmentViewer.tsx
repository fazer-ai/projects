import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button, buttonClasses } from "@/client/components/Button";
import {
  Modal,
  type ModalController,
  useModal,
  useModalController,
  useRequestClose,
} from "@/client/components/Modal";
import { PersonCard } from "@/client/components/people/PersonCard";
import { Tooltip } from "@/client/components/Tooltip";
import {
  EXPIRY_MARGIN_MS,
  MediaStage,
  StageLoading,
  StageMessage,
  TextStage,
} from "@/client/components/tasks/AttachmentPreviews";
import {
  type AttachmentViewerApi,
  AttachmentViewerContext,
  type ViewerItem,
} from "@/client/components/tasks/attachmentViewerContext";
import {
  ImageStage,
  type ImageStageHandle,
  NO_ZOOM,
  type ZoomLimits,
} from "@/client/components/tasks/ImageStage";
import { useResource } from "@/client/hooks/useResource";
import { useShortcut } from "@/client/hooks/useShortcut";
import { FILE_KIND_ICONS } from "@/client/lib/attachmentIcons";
import {
  attachmentDownloadUrl,
  fetchAttachmentPreview,
  formatBytes,
} from "@/client/lib/attachments";
import {
  attachmentKindOf,
  fileExtension,
  shownName,
  splitFileName,
} from "@/client/lib/attachmentUrl";
import { errorMessage, formatDate } from "@/client/lib/utils";

// The task panel's viewer (fazer-ai/projects#268, docs/attachments.md): an image at its natural size up
// to the screen, with its zoom (#1380, `ImageStage.tsx`), a PDF framed from a link signed inline on the bucket's own origin
// (`GET /attachments/:id/preview`), never from the app's, text, code, markdown, CSV/TSV and JSON from the
// app's text route and audio and video in the browser's own controls (#294, `AttachmentPreviews.tsx`),
// and every other type (SVG and HTML included, which are never rendered, Office files and archives) as a
// no-preview panel with its details and its download. The arrows move
// through every file of the task in list order. The dialog has a fixed height from its first frame, so a file that loads
// never moves its edges (docs/modals.md, #250).

export type { ViewerItem } from "@/client/components/tasks/attachmentViewerContext";

interface ViewerPayload {
  items: ViewerItem[];
  index: number;
}

const CONTENT_ID = /^\/api\/v1\/attachments\/(\d+)\/content(?:\?|$)/;

export function AttachmentViewerProvider({
  children,
}: {
  children: ReactNode;
}) {
  const modal = useModalController<ViewerPayload>();
  const taskFiles = useRef<ViewerItem[]>([]);
  const { open } = modal;
  const api = useMemo<AttachmentViewerApi>(
    () => ({
      open: (items, index) => open({ items, index }),
      openImage: (src, alt) => {
        const id = CONTENT_ID.exec(src)?.[1];
        const files = taskFiles.current;
        const at = files.findIndex((item) => item.id === id);
        if (at >= 0) {
          open({ items: files, index: at });
          return;
        }
        open({
          items: [
            {
              id: id ?? src,
              fileName: alt,
              url: src.split("?")[0] ?? src,
              kind: "image",
            },
          ],
          index: 0,
        });
      },
      openAttachment: (src) => {
        const id = CONTENT_ID.exec(src)?.[1];
        const files = taskFiles.current;
        const at = files.findIndex((item) => item.id === id);
        if (at < 0) return false;
        open({ items: files, index: at });
        return true;
      },
      setTaskFiles: (items) => {
        taskFiles.current = items;
      },
    }),
    [open],
  );
  return (
    <AttachmentViewerContext.Provider value={api}>
      {children}
      <AttachmentViewer modal={modal} />
    </AttachmentViewerContext.Provider>
  );
}

// NOTE: what the viewer calls an item whose name is empty or blank: the dialog, the header, the image
// and the frame all need one (Codex r2 on #291).
function useShownName(item: ViewerItem | undefined): string {
  const { t } = useTranslation();
  const untitledImage = t(
    "task.attachments.viewer.untitledImage",
    "Untitled image",
  );
  const untitledFile = t(
    "task.attachments.viewer.untitledFile",
    "Untitled file",
  );
  return shownName(
    item?.fileName,
    item?.kind === "image" ? untitledImage : untitledFile,
  );
}

function AttachmentViewer({
  modal,
}: {
  modal: ModalController<ViewerPayload>;
}) {
  const item = modal.payload?.items[modal.payload.index];
  const name = useShownName(item);
  const close = useRef<HTMLButtonElement>(null);
  return (
    <Modal
      modal={modal}
      size="xl"
      ariaLabel={name}
      initialFocus={close}
      className="h-[calc(100dvh-2rem)] overflow-hidden"
    >
      <ViewerBody close={close} />
    </Modal>
  );
}

function ViewerBody({ close }: { close: RefObject<HTMLButtonElement | null> }) {
  const { t } = useTranslation();
  const { payload, open } = useModal<ViewerPayload>();
  const requestClose = useRequestClose();
  const rootRef = useRef<HTMLDivElement>(null);
  const items = payload?.items ?? [];
  const index = payload?.index ?? 0;
  const item = items[index];
  const name = useShownName(item);
  const many = items.length > 1;
  const go = (step: number) => {
    const next = index + step;
    if (!payload || next < 0 || next >= items.length) return;
    open({ items: payload.items, index: next });
  };
  useShortcut("ArrowLeft", () => go(-1), { scope: rootRef, enabled: many });
  useShortcut("ArrowRight", () => go(1), { scope: rootRef, enabled: many });
  // NOTE: a text the server would not show (not UTF-8): this item opens the no-preview panel (#294).
  const [refused, setRefused] = useState<string | null>(null);
  const itemId = item?.id;
  const refuse = useCallback(() => setRefused(itemId ?? null), [itemId]);
  const image = useRef<ImageStageHandle>(null);
  const [zoom, setZoom] = useState<ZoomLimits>(NO_ZOOM);

  if (!item) return null;
  const { stem, extension } = splitFileName(name);
  const kind = refused === item.id ? "file" : item.kind;
  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 sm:px-4">
        <p className="flex min-w-0 flex-1 text-sm font-medium text-text-primary">
          <span className="truncate">{stem}</span>
          <span className="shrink-0">{extension}</span>
        </p>
        {kind === "image" && (
          <div className="flex shrink-0 items-center gap-1">
            <HeaderButton
              label={t("task.attachments.viewer.zoomOut", "Zoom out")}
              enabled={zoom.canZoomOut}
              onClick={() => image.current?.zoomOut()}
            >
              <ZoomOut className="h-5 w-5" aria-hidden="true" />
            </HeaderButton>
            <HeaderButton
              label={t("task.attachments.viewer.zoomIn", "Zoom in")}
              enabled={zoom.canZoomIn}
              onClick={() => image.current?.zoomIn()}
            >
              <ZoomIn className="h-5 w-5" aria-hidden="true" />
            </HeaderButton>
          </div>
        )}
        {/* NOTE: the no-preview panel carries its own, prominent Download; one per dialog. */}
        {kind !== "file" && (
          <a
            href={attachmentDownloadUrl(item.url)}
            // NOTE: an empty value keeps the name the content route's Content-Disposition gives.
            download={item.fileName.trim()}
            className={buttonClasses("secondary", "sm")}
          >
            <Download aria-hidden="true" />
            {t("task.attachments.download", "Download")}
          </a>
        )}
        <button
          ref={close}
          type="button"
          onClick={() => requestClose()}
          aria-label={t("common.close", "Close")}
          className="rounded-lg p-1 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center bg-bg-primary p-2 sm:p-4">
        {kind === "image" && (
          <ImageStage
            key={item.id}
            item={item}
            name={name}
            scope={rootRef}
            ref={image}
            onLimits={setZoom}
          />
        )}
        {kind === "pdf" && <PdfStage key={item.id} item={item} name={name} />}
        {(kind === "text" ||
          kind === "markdown" ||
          kind === "csv" ||
          kind === "tsv" ||
          kind === "json") && (
          <TextStage
            key={item.id}
            item={item}
            kind={kind}
            taskFiles={items}
            onNoPreview={refuse}
          />
        )}
        {(kind === "audio" || kind === "video") && (
          <MediaStage key={item.id} item={item} kind={kind} name={name} />
        )}
        {kind === "file" && (
          <FileStage
            key={item.id}
            item={item}
            name={name}
            notText={refused === item.id}
          />
        )}
      </div>

      {many && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-3 py-2 sm:px-4">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => go(-1)}
            disabled={index === 0}
          >
            <ChevronLeft aria-hidden="true" />
            {t("task.attachments.viewer.previous", "Previous")}
          </Button>
          <span className="text-xs text-text-muted tabular-nums">
            {index + 1} / {items.length}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => go(1)}
            disabled={index === items.length - 1}
          >
            {t("task.attachments.viewer.next", "Next")}
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      )}
    </div>
  );
}

// NOTE: `aria-disabled` and not `disabled`, which would drop the keyboard's focus, and the shortcuts with
// it, when a step reaches the limit.
function HeaderButton({
  label,
  enabled,
  onClick,
  children,
}: {
  label: string;
  enabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={label} side="bottom">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-disabled={!enabled || undefined}
        className="rounded-lg p-1 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary aria-disabled:cursor-default aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-text-muted"
      >
        {children}
      </button>
    </Tooltip>
  );
}

function PdfStage({ item, name }: { item: ViewerItem; name: string }) {
  const { t } = useTranslation();
  const link = useResource(
    (signal) => fetchAttachmentPreview(item.id, signal),
    [item.id],
  );
  // NOTE: what "Open in a new tab" points at. The frame keeps the link it loaded (a new src would
  // reload the document and lose the reader's page); the tab needs a live one, so a click on a link
  // past its `expiresAt` asks for a fresh one first (Codex r1 on #291).
  const [tabLink, setTabLink] = useState<{
    url: string;
    expiresAt: string;
  } | null>(null);
  const [tabFailed, setTabFailed] = useState(false);
  const current = tabLink ?? link.data;
  const openTab = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!current) return;
    if (Date.parse(current.expiresAt) - EXPIRY_MARGIN_MS > Date.now()) return;
    event.preventDefault();
    setTabFailed(false);
    // NOTE: the tab is opened inside the click, where a popup blocker allows it, and pointed at the
    // fresh link once it arrives; a `window.open` after the request would be blocked. Without
    // `noopener` (which would hand back no window to point), so the opener is cut by hand first.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    fetchAttachmentPreview(item.id)
      .then((fresh) => {
        setTabLink(fresh);
        if (tab) tab.location.href = fresh.url;
      })
      .catch(() => {
        tab?.close();
        setTabFailed(true);
      });
  };
  if (link.loading) return <StageLoading />;
  if (!link.data) {
    return (
      <StageMessage
        action={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => void link.reload()}
          >
            {t("common.retry", "Retry")}
          </Button>
        }
      >
        {errorMessage(
          t,
          link.error,
          t("task.attachments.viewer.pdfFailed", "Could not open this PDF."),
        )}
      </StageMessage>
    );
  }
  return (
    <div className="flex h-full w-full flex-col gap-2">
      {/* NOTE: no `sandbox`: Chrome and Firefox refuse to render a PDF in a sandboxed frame. The
          frame is on the bucket's origin, which shares nothing with the app (docs/attachments.md). */}
      <iframe
        src={link.data.url}
        title={name}
        referrerPolicy="no-referrer"
        className="min-h-0 w-full flex-1 rounded border border-border bg-bg-secondary"
      />
      <a
        href={(current ?? link.data).url}
        target="_blank"
        rel="noopener noreferrer"
        referrerPolicy="no-referrer"
        onClick={openTab}
        className="inline-flex items-center gap-1 self-center text-xs text-accent hover:underline"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        {t("task.attachments.viewer.openTab", "Open in a new tab")}
      </a>
      {tabFailed && (
        <p role="alert" className="self-center text-xs text-error">
          {t(
            "task.attachments.viewer.openTabFailed",
            "Could not open this PDF in a new tab. Try again.",
          )}
        </p>
      )}
    </div>
  );
}

// NOTE: a type the viewer does not render: never an <img>, a frame or an object, whatever the file
// says it is, so an SVG or an HTML file opens here like a ZIP (docs/attachments.md).
function FileStage({
  item,
  name,
  notText = false,
}: {
  item: ViewerItem;
  name: string;
  // NOTE: a text file whose bytes are not UTF-8 (#294): the same panel, saying why.
  notText?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const headingId = useId();
  const kind = attachmentKindOf(item.fileName, item.contentType ?? "");
  const Icon = FILE_KIND_ICONS[kind];
  const badge = fileExtension(item.fileName);
  const { stem, extension } = splitFileName(name);
  const uploader = item.uploadedBy;
  return (
    <section
      aria-labelledby={headingId}
      className="flex w-full max-w-md flex-col items-center gap-4 text-center"
    >
      <span className="flex size-24 items-center justify-center rounded-xl border border-border bg-bg-tertiary">
        <Icon
          data-kind={kind}
          aria-hidden="true"
          className="size-12 text-text-muted"
        />
      </span>
      <p className="flex w-full min-w-0 justify-center text-base font-medium text-text-primary">
        <span className="truncate">{stem}</span>
        {extension && <span className="shrink-0">{extension}</span>}
      </p>
      <p className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-sm text-text-muted">
        {badge && (
          <span className="rounded border border-border px-1 text-xs font-medium text-text-secondary">
            {badge}
          </span>
        )}
        {item.size !== undefined && (
          <span>{formatBytes(item.size, i18n.language)}</span>
        )}
        {uploader && (
          <span className="flex min-w-0 gap-1.5">
            <span aria-hidden="true">·</span>
            <PersonCard
              person={{ handle: uploader.handle, name: uploader.name }}
              className="min-w-0"
            >
              <span className="truncate">
                {shownName(uploader.name, `@${uploader.handle}`)}
              </span>
            </PersonCard>
          </span>
        )}
        {item.createdAt && (
          <span className="flex gap-1.5 whitespace-nowrap">
            <span aria-hidden="true">·</span>
            <time dateTime={item.createdAt}>
              {formatDate(item.createdAt, i18n.language)}
            </time>
          </span>
        )}
      </p>
      <h3 id={headingId} className="text-sm text-text-secondary">
        {notText
          ? t(
              "task.attachments.viewer.notText",
              "This file is not UTF-8 text, so it has no preview. Download it to open it.",
            )
          : t(
              "task.attachments.viewer.noPreview",
              "This type of file has no preview. Download it to open it.",
            )}
      </h3>
      <a
        href={attachmentDownloadUrl(item.url)}
        download={item.fileName.trim()}
        className={buttonClasses("primary", "lg")}
      >
        <Download aria-hidden="true" />
        {t("task.attachments.download", "Download")}
      </a>
    </section>
  );
}
