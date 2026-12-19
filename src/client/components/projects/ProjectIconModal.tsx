import {
  Image as ImageIcon,
  ImageUp,
  Palette,
  Smile,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { EmojiPicker } from "@/client/components/EmojiPicker";
import {
  Modal,
  type ModalController,
  useModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import {
  type CropPayload,
  PhotoCropDialog,
} from "@/client/components/people/PhotoControls";
import { Tabs } from "@/client/components/Tabs";
import { useToast } from "@/client/components/Toast";
import { useProjectTree } from "@/client/contexts/ProjectTreeContext";
import {
  isPhotoType,
  PHOTO_PICK_MAX_BYTES,
  PHOTO_TYPES,
} from "@/client/lib/photos";
import type { ProjectNode } from "@/client/lib/projects";
import { cn } from "@/client/lib/utils";
import type { ProjectIcon } from "@/shared/project-icon";
import { ProjectColorPicker } from "./ProjectColorPicker";
import { ProjectGlyph } from "./ProjectGlyph";

// NOTE: fazer-ai/projects#441. What a project is drawn as, chosen in three tabs: its colored circle
// (and the color, which stays whatever the icon is), an emoji from the system's own set with a
// search and the viewer's recent picks, or an uploaded image cropped square, previewed at the tree's
// size on both themes. Each choice applies at once, as the color submenu does, so there is nothing
// unsaved to lose; the dialog follows the project in the tree, where the write lands.

export interface IconPayload {
  node: ProjectNode;
}

type IconTab = ProjectIcon["kind"];

interface Shown {
  color: string | null;
  icon: ProjectIcon;
}

export function ProjectIconModal({
  modal,
  onPatch,
  onUpload,
}: {
  modal: ModalController<IconPayload>;
  // NOTE: resolve `true` when the write landed; the caller reports a failure.
  onPatch: (
    node: ProjectNode,
    body: {
      color?: string | null;
      icon?: { kind: "color" } | { kind: "emoji"; emoji: string };
    },
  ) => Promise<boolean>;
  // NOTE: throws with what went wrong, which the crop dialog shows in place.
  onUpload: (node: ProjectNode, image: Blob) => Promise<Shown>;
}) {
  const { t } = useTranslation();
  const { nodes } = useProjectTree();
  const payload = modal.payload;
  const live = payload
    ? (nodes.find((node) => node.id === payload.node.id) ?? payload.node)
    : null;
  // NOTE: what a write of this dialog answered, ahead of the tree's next read.
  const [answered, setAnswered] = useState<Shown | null>(null);
  const [tab, setTab] = useState<IconTab>("color");
  const [busy, setBusy] = useState(false);
  const crop = useModalController<CropPayload>();

  // NOTE: which opening of the dialog a write belongs to: an answer that lands after the dialog was
  // closed, or opened again for another project, is dropped (Codex r1 on #452).
  const openingRef = useRef(0);

  useOnModalOpen(modal, () => {
    openingRef.current += 1;
    setAnswered(null);
    setBusy(false);
    setTab(modal.payload?.node.icon.kind ?? "color");
  });

  const shown: Shown | null = live
    ? (answered ?? { color: live.color, icon: live.icon })
    : null;
  // NOTE: once the tree read again, it is the truth. Compared by value: every read of the tree
  // hands over new objects.
  const liveKey = live ? JSON.stringify([live.color, live.icon]) : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `liveKey` is the value that changed.
  useEffect(() => {
    setAnswered(null);
  }, [liveKey]);

  const patch = async (
    body: Parameters<typeof onPatch>[1],
    next: Shown,
  ): Promise<boolean> => {
    if (!live || busy) return false;
    const opening = openingRef.current;
    setBusy(true);
    const ok = await onPatch(live, body).catch(() => false);
    if (opening !== openingRef.current) return ok;
    setBusy(false);
    if (ok) setAnswered(next);
    return ok;
  };

  return (
    <>
      <Modal
        modal={modal}
        size="md"
        title={
          live
            ? t("projects.icon.title", "Icon of “{{title}}”", {
                title: live.title,
              })
            : t("projects.icon.titleBare", "Project icon")
        }
        description={t(
          "projects.icon.description",
          "How the project is drawn in the tree, the breadcrumb and the pickers. Its color stays the same whichever you pick.",
        )}
        footer={({ requestClose }) => (
          <div className="flex justify-end">
            <Button variant="secondary" onClick={requestClose}>
              {t("common.done", "Done")}
            </Button>
          </div>
        )}
      >
        {live && shown && (
          <div className="flex flex-col gap-4">
            <IconPreview title={live.title} shown={shown} />
            <Tabs
              aria-label={t("projects.icon.kinds", "Kind of icon")}
              items={[
                {
                  key: "color",
                  label: t("projects.icon.tabColor", "Color"),
                  icon: Palette,
                },
                {
                  key: "emoji",
                  label: t("projects.icon.tabEmoji", "Emoji"),
                  icon: Smile,
                },
                {
                  key: "image",
                  label: t("projects.icon.tabImage", "Image"),
                  icon: ImageIcon,
                },
              ]}
              value={tab}
              onChange={(key) => setTab(key as IconTab)}
              panelClassName="pt-3"
            >
              {tab === "color" && (
                <ColorTab
                  shown={shown}
                  busy={busy}
                  onCircle={() =>
                    patch(
                      { icon: { kind: "color" } },
                      { ...shown, icon: { kind: "color" } },
                    )
                  }
                  onColor={(color) => patch({ color }, { ...shown, color })}
                />
              )}
              {tab === "emoji" && (
                <EmojiPicker
                  current={
                    shown.icon.kind === "emoji" ? shown.icon.emoji : null
                  }
                  busy={busy}
                  onPick={(emoji) =>
                    patch(
                      { icon: { kind: "emoji", emoji } },
                      { ...shown, icon: { kind: "emoji", emoji } },
                    )
                  }
                />
              )}
              {tab === "image" && (
                <ImageTab
                  shown={shown}
                  busy={busy}
                  crop={crop}
                  onUpload={async (image) => {
                    const opening = openingRef.current;
                    const now = await onUpload(live, image);
                    if (opening === openingRef.current) setAnswered(now);
                  }}
                  onRemove={() =>
                    patch(
                      { icon: { kind: "color" } },
                      { ...shown, icon: { kind: "color" } },
                    )
                  }
                />
              )}
            </Tabs>
          </div>
        )}
      </Modal>
      {/* NOTE: rendered unconditionally, see docs/modals.md; the Image tab opens it. */}
      <PhotoCropDialog modal={crop} />
    </>
  );
}

// NOTE: the glyph as the tree draws it, at its size, on the sidebar of each theme: a dark logo on a
// transparent background is checked on the dark one before it ships.
function IconPreview({ title, shown }: { title: string; shown: Shown }) {
  const { t } = useTranslation();
  const row = (theme: "light" | "dark") => (
    <div
      data-preview-theme={theme}
      className={cn("flex min-w-0 flex-1 flex-col gap-1 rounded-md p-2", {
        "bg-preview-dark text-preview-dark-text": theme === "dark",
        "border border-border bg-preview-light text-preview-light-text":
          theme === "light",
      })}
    >
      <span className="text-2xs opacity-70">
        {theme === "dark"
          ? t("projects.icon.previewDark", "Dark theme")
          : t("projects.icon.previewLight", "Light theme")}
      </span>
      <span className="flex min-w-0 items-center gap-2 text-sm">
        <ProjectGlyph project={shown} />
        <span className="truncate">{title}</span>
      </span>
    </div>
  );
  return (
    <div
      role="img"
      aria-label={t("projects.icon.preview", "Preview of the icon in the tree")}
      className="flex gap-2"
    >
      {row("light")}
      {row("dark")}
    </div>
  );
}

function ColorTab({
  shown,
  busy,
  onCircle,
  onColor,
}: {
  shown: Shown;
  busy: boolean;
  onCircle: () => void;
  onColor: (color: string | null) => void;
}) {
  const { t } = useTranslation();
  const labelId = "project-icon-color-label";
  return (
    <div className="flex flex-col gap-3">
      {shown.icon.kind === "color" ? (
        <p className="text-sm text-text-secondary">
          {t(
            "projects.icon.circleInUse",
            "The project is drawn as its colored circle.",
          )}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={onCircle}
            disabled={busy}
          >
            <ProjectGlyph project={{ ...shown, icon: { kind: "color" } }} />
            {t("projects.icon.useCircle", "Use the colored circle")}
          </Button>
        </div>
      )}
      <span id={labelId} className="text-sm text-text-secondary">
        {t("projects.icon.colorLabel", "Color")}
      </span>
      <ProjectColorPicker
        name="project-icon-color"
        labelledBy={labelId}
        value={shown.color?.toLowerCase() ?? null}
        disabled={busy}
        onChange={onColor}
      />
    </div>
  );
}

function ImageTab({
  shown,
  busy,
  crop,
  onUpload,
  onRemove,
}: {
  shown: Shown;
  busy: boolean;
  crop: ModalController<CropPayload>;
  onUpload: (image: Blob) => Promise<void>;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const inputRef = useRef<HTMLInputElement>(null);
  const sourceRef = useRef<string | null>(null);
  const hasImage = shown.icon.kind === "image";

  useEffect(
    () => () => {
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current);
    },
    [],
  );

  const pick = (file: File | undefined) => {
    if (!file) return;
    // NOTE: SVG is never taken (it can carry script), and the server refuses it too.
    if (!isPhotoType(file.type)) {
      showToast(
        t(
          "projects.icon.wrongType",
          "Pick a PNG, JPEG or WebP image. SVG is not accepted.",
        ),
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
      shape: "square",
      title: t("projects.icon.cropTitle", "Crop the image"),
      hint: t(
        "projects.icon.cropHint",
        "Drag the image or use the arrow keys to place it in the square, and zoom. Zoomed out, the whole logo fits and the rest stays transparent.",
      ),
      saveLabel: t("projects.icon.save", "Use this image"),
      onSave: onUpload,
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <ProjectGlyph
          project={{
            color: shown.color,
            icon: hasImage ? shown.icon : { kind: "color" },
          }}
          size="lg"
        />
        <p className="text-sm text-text-secondary">
          {hasImage
            ? t(
                "projects.icon.imageInUse",
                "The project is drawn with this image.",
              )
            : t(
                "projects.icon.imageHint",
                "A client's or a product's logo: PNG, JPEG or WebP, cropped square.",
              )}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => inputRef.current?.click()}
          disabled={busy}
        >
          <ImageUp aria-hidden="true" />
          {hasImage
            ? t("projects.icon.change", "Change image")
            : t("projects.icon.upload", "Upload image")}
        </Button>
        {hasImage && (
          <Button variant="ghost" size="sm" onClick={onRemove} disabled={busy}>
            <Trash2 aria-hidden="true" />
            {t("projects.icon.remove", "Remove")}
          </Button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={PHOTO_TYPES.join(",")}
        data-testid="project-icon-input"
        aria-label={t("projects.icon.upload", "Upload image")}
        onChange={(event) => {
          pick(event.target.files?.[0]);
          event.target.value = "";
        }}
      />
    </div>
  );
}
