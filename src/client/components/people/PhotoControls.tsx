import { Camera, Trash2 } from "lucide-react";
import {
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import {
  Modal,
  type ModalController,
  useModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import {
  type CropFrame,
  centredCrop,
  clampCrop,
  croppedPhoto,
  isPhotoType,
  isUploadedPhoto,
  PHOTO_MAX_ZOOM,
  PHOTO_PICK_MAX_BYTES,
  PHOTO_TYPES,
  removePhoto,
  scaleOf,
  uploadPhoto,
  zoomCrop,
} from "@/client/lib/photos";
import { cn, errorMessage } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#208, part 2. The square the picture is cropped in, in CSS pixels: it fits
// the small dialog at 390 px wide.
const FRAME = 256;
// NOTE: how far an arrow key moves the picture, in CSS pixels.
const KEY_STEP = 8;
const ZOOM_STEP = 0.1;
// NOTE: zoom per pixel of scroll, multiplied: a 100px wheel notch is about 16%, whatever the zoom.
const WHEEL_ZOOM = 0.0015;

export interface CropPayload {
  // NOTE: an object URL of the picked file.
  src: string;
  // NOTE: awaited; throws to keep the dialog open with the message.
  onSave: (photo: Blob) => Promise<void>;
  // NOTE: fazer-ai/projects#441. A project's icon is cut square and may be zoomed out until the whole
  // logo fits (the rest transparent); a profile photo, the default, is a circle the picture covers.
  shape?: "circle" | "square";
  title?: string;
  hint?: string;
  saveLabel?: string;
}

// NOTE: the picked picture in a square, with the circle the avatar shows drawn over it. Drag (mouse,
// pen or finger) or the arrow keys move it, the slider or `+` and `-` zoom it; Save draws the square
// at 512 px and hands it over.
export function PhotoCropDialog({
  modal,
}: {
  modal: ModalController<CropPayload>;
}) {
  const { t } = useTranslation();
  const payload = modal.payload;
  const imageRef = useRef<HTMLImageElement>(null);
  const dragRef = useRef<{ x: number; y: number; pointer: number } | null>(
    null,
  );
  const [crop, setCrop] = useState<CropFrame | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useOnModalOpen(modal, () => {
    setCrop(null);
    setBusy(false);
    setError(null);
  });

  const move = (dx: number, dy: number) =>
    setCrop((current) =>
      current
        ? clampCrop({ ...current, x: current.x + dx, y: current.y + dy })
        : current,
    );
  const zoom = (next: number) =>
    setCrop((current) => (current ? zoomCrop(current, next) : current));

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!crop || busy) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      x: event.clientX,
      y: event.clientY,
      pointer: event.pointerId,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointer !== event.pointerId) return;
    move(event.clientX - drag.x, event.clientY - drag.y);
    dragRef.current = { ...drag, x: event.clientX, y: event.clientY };
  };
  const endDrag = () => {
    dragRef.current = null;
  };

  // NOTE: fazer-ai/projects#424. Scrolling over the picture zooms it, up to zoom in, within the
  // slider's limits; the dialog and the page behind do not scroll meanwhile. A native listener,
  // since React's `onWheel` is passive and cannot hold the scroll back. A line or a page of scroll
  // (a mouse wheel on some systems) counts as its pixels.
  const frameRef = useRef<HTMLDivElement>(null);
  const wheelState = useRef({ crop, busy });
  wheelState.current = { crop, busy };
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const { crop: current, busy: saving } = wheelState.current;
      if (!current || saving) return;
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? FRAME : 1;
      setCrop((now) =>
        now
          ? zoomCrop(
              now,
              now.zoom * Math.exp(-event.deltaY * unit * WHEEL_ZOOM),
            )
          : now,
      );
    };
    frame.addEventListener("wheel", onWheel, { passive: false });
    return () => frame.removeEventListener("wheel", onWheel);
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!crop || busy) return;
    const steps: Record<string, () => void> = {
      ArrowLeft: () => move(KEY_STEP, 0),
      ArrowRight: () => move(-KEY_STEP, 0),
      ArrowUp: () => move(0, KEY_STEP),
      ArrowDown: () => move(0, -KEY_STEP),
      "+": () => zoom(crop.zoom + ZOOM_STEP),
      "=": () => zoom(crop.zoom + ZOOM_STEP),
      "-": () => zoom(crop.zoom - ZOOM_STEP),
    };
    const step = steps[event.key];
    if (!step) return;
    event.preventDefault();
    step();
  };

  const save = async () => {
    const image = imageRef.current;
    if (!payload || !crop || !image) return;
    setBusy(true);
    setError(null);
    try {
      await payload.onSave(await croppedPhoto(image, crop));
      modal.close();
    } catch (failure) {
      setBusy(false);
      setError(
        errorMessage(
          t,
          failure,
          t("photo.saveFailed", "Could not save the photo."),
        ),
      );
    }
  };

  const scale = crop ? scaleOf(crop) : 1;
  const square = payload?.shape === "square";

  return (
    <Modal
      modal={modal}
      size="sm"
      title={payload?.title ?? t("photo.cropTitle", "Crop photo")}
      description={
        payload?.hint ??
        t(
          "photo.cropHint",
          "Drag the picture or use the arrow keys to place it in the circle, and zoom to fit.",
        )
      }
      closeDisabled={busy}
      // NOTE: a picture in the frame is unsaved work: Escape, the backdrop, Cancel and Back ask
      // before dropping it (Codex r4 on #386, docs/unsaved-changes.md). A successful save closes
      // with `modal.close()`, which the guard does not stop.
      unsavedChanges={crop !== null}
      footer={({ requestClose }) => (
        <div className="flex items-center justify-end gap-2">
          {error && (
            <p role="alert" className="mr-auto text-sm text-error">
              {error}
            </p>
          )}
          <Button variant="secondary" onClick={requestClose} disabled={busy}>
            {t("common.cancel", "Cancel")}
          </Button>
          <Button onClick={save} loading={busy} disabled={!crop}>
            {payload?.saveLabel ?? t("photo.save", "Save photo")}
          </Button>
        </div>
      )}
    >
      <div className="flex flex-col items-center gap-4">
        <div
          role="img"
          aria-label={t(
            "photo.frameLabel",
            "Photo position: arrow keys move it, + and - zoom",
          )}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys move the picture from here.
          tabIndex={0}
          data-testid="photo-crop-frame"
          ref={frameRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={onKeyDown}
          className="relative cursor-grab touch-none overflow-hidden rounded-lg bg-bg-tertiary outline-none select-none focus-visible:ring-2 focus-visible:ring-accent active:cursor-grabbing"
          style={{ width: FRAME, height: FRAME }}
        >
          {payload && (
            <img
              ref={imageRef}
              src={payload.src}
              alt=""
              draggable={false}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                setCrop(
                  centredCrop(
                    naturalWidth,
                    naturalHeight,
                    FRAME,
                    square ? "contain" : "cover",
                  ),
                );
              }}
              onError={() =>
                setError(
                  t(
                    "photo.unreadable",
                    "This image could not be read. Pick a JPEG, PNG or WebP image.",
                  ),
                )
              }
              className="pointer-events-none absolute top-0 left-0 max-w-none origin-top-left"
              style={
                crop
                  ? {
                      width: crop.width * scale,
                      height: crop.height * scale,
                      transform: `translate(${crop.x}px, ${crop.y}px)`,
                    }
                  : { visibility: "hidden" }
              }
            />
          )}
          {!square && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{
                // NOTE: dims what falls outside the circle the avatar shows.
                background:
                  "radial-gradient(circle closest-side, transparent 99%, var(--color-overlay) 100%)",
              }}
            />
          )}
          <div
            aria-hidden="true"
            // NOTE: fazer-ai/projects#424. Drawn inside its box: a ring is a shadow outside it, and
            // the frame's overflow cut it flat where the circle meets the frame's edges.
            className={cn(
              "pointer-events-none absolute inset-0 ring-2 ring-accent ring-inset",
              { "rounded-full": !square, "rounded-lg": square },
            )}
          />
        </div>
        <label className="flex w-full items-center gap-3 text-sm text-text-secondary">
          {t("photo.zoom", "Zoom")}
          <input
            type="range"
            min={crop?.minZoom ?? 1}
            max={PHOTO_MAX_ZOOM}
            step={0.01}
            value={crop?.zoom ?? 1}
            disabled={!crop || busy}
            onChange={(event) => zoom(Number(event.target.value))}
            className="flex-1 accent-accent"
          />
        </label>
      </div>
    </Modal>
  );
}

// NOTE: the buttons that set and remove a photo, mine (no `agentId`) or one of my agents'. A picked
// file is checked here first (type and a generous size; the server checks again on what it decodes),
// then cropped in the dialog and sent; `onChange` gets the avatarUrl the server answers.
export function PhotoControls({
  avatarUrl,
  agentId,
  onChange,
  size = "md",
}: {
  avatarUrl: string | null | undefined;
  agentId?: string;
  onChange: (avatarUrl: string | null) => void;
  size?: "sm" | "md";
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const sourceRef = useRef<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const crop = useModalController<CropPayload>();
  const hasPhoto = isUploadedPhoto(avatarUrl);

  // NOTE: the object URL of the last pick lives until the next pick or until the controls go away;
  // the dialog keeps drawing it through its exit animation.
  useEffect(
    () => () => {
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current);
    },
    [],
  );

  const pick = (file: File | undefined) => {
    if (!file) return;
    if (!isPhotoType(file.type)) {
      showToast(
        t("photo.wrongType", "Pick a JPEG, PNG or WebP image."),
        "error",
      );
      return;
    }
    if (file.size > PHOTO_PICK_MAX_BYTES) {
      showToast(
        t("photo.tooLarge", "This image is larger than 25 MB."),
        "error",
      );
      return;
    }
    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current);
    const src = URL.createObjectURL(file);
    sourceRef.current = src;
    crop.open({
      src,
      onSave: async (photo) => {
        onChange(await uploadPhoto(photo, agentId));
        showToast(t("photo.saved", "Photo saved"), "success");
      },
    });
  };

  // NOTE: fazer-ai/projects#424. Removing asks first: a photo removed by mistake has to be picked and
  // cropped again. A failure keeps the dialog open (ConfirmDialog's contract) with its toast.
  const confirm = useModalController<ConfirmPayload>();
  const remove = async () => {
    setRemoving(true);
    try {
      onChange(await removePhoto(agentId));
      showToast(t("photo.removed", "Photo removed"), "success");
    } catch (failure) {
      showToast(
        errorMessage(
          t,
          failure,
          t("photo.removeFailed", "Could not remove the photo."),
        ),
        "error",
      );
      throw failure;
    } finally {
      setRemoving(false);
    }
  };
  const askRemove = () =>
    confirm.open({
      title: t("photo.removeTitle", "Remove the photo?"),
      message: agentId
        ? t(
            "photo.removeAgentMessage",
            "The agent goes back to its icon. You can upload a photo again at any time.",
          )
        : t(
            "photo.removeMessage",
            "Your avatar goes back to your Google picture or your initials. You can upload a photo again at any time.",
          ),
      confirmLabel: t("photo.removeConfirm", "Remove photo"),
      danger: true,
      onConfirm: remove,
    });

  const buttonSize = size === "sm" ? "sm" : "md";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        size={buttonSize}
        onClick={() => inputRef.current?.click()}
        disabled={removing}
      >
        <Camera aria-hidden="true" />
        {hasPhoto
          ? t("photo.change", "Change photo")
          : t("photo.upload", "Upload photo")}
      </Button>
      {hasPhoto && (
        <Button
          variant="ghost"
          size={buttonSize}
          onClick={askRemove}
          loading={removing}
        >
          <Trash2 aria-hidden="true" />
          {t("photo.remove", "Remove photo")}
        </Button>
      )}
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={PHOTO_TYPES.join(",")}
        data-testid="photo-input"
        aria-label={t("photo.upload", "Upload photo")}
        onChange={(event) => {
          pick(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
      <PhotoCropDialog modal={crop} />
      <ConfirmDialog modal={confirm} />
    </div>
  );
}
