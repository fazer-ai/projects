import { type FormEvent, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { SwitchField } from "@/client/components/SwitchField";
import {
  type SubmissionAttempt,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import type { ProjectNode } from "@/client/lib/projects";
import { PROJECT_TITLE_MAX_LENGTH } from "@/shared/text-limits";
import { ProjectColorPicker } from "./ProjectColorPicker";

export type ProjectFormPayload =
  | { mode: "create"; parent: ProjectNode | null }
  | { mode: "rename"; node: ProjectNode };

export interface ProjectFormValues {
  title: string;
  color: string | null;
  isPrivate: boolean;
}

// NOTE: Create (with the parent fixed by where it was asked from) and rename share one form: the
// title rules are the same, and a rename is the create form without the fields that have their own
// entry in the menu.
export function ProjectFormModal({
  modal,
  onSubmit,
}: {
  modal: ModalController<ProjectFormPayload>;
  // NOTE: resolves `true` when the write went through; the modal only closes then, so a refusal
  // (shown as a toast by the caller) leaves the typed title in place for another try.
  onSubmit: (
    payload: ProjectFormPayload,
    values: ProjectFormValues,
    attempt: SubmissionAttempt,
  ) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  const [color, setColor] = useState<string | null>(null);
  const [isPrivate, setIsPrivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState(false);
  const colorLabelId = useId();
  const payload = modal.payload;
  const initialTitle = payload?.mode === "rename" ? payload.node.title : "";

  // NOTE: the Idempotency-Key of the submission in flight or last failed (#128): a retry of the same
  // submission after a lost answer finds the write the server already did instead of doing it again.
  const [keys] = useState(() => new SubmissionKeys());
  useOnModalOpen(modal, () => {
    keys.reset();
    setTitle(modal.payload?.mode === "rename" ? modal.payload.node.title : "");
    setColor(null);
    setIsPrivate(false);
    setBusy(false);
    setTouched(false);
  });

  const trimmed = title.trim();
  const blank = trimmed === "";
  const unchanged = payload?.mode === "rename" && trimmed === initialTitle;

  // NOTE: `onSubmit` captures `title`/`color`/`isPrivate` as they are RIGHT NOW; editing any of
  // them while this await is in flight only changes what's on screen, not what already went out.
  // A successful save then closes the modal, silently discarding that edit as if it had been
  // saved. Every field below is disabled by `busy` for the same window this closes over (round 10
  // review, same class as round 9's ProjectSharingModal finding).
  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!payload || blank || busy) return;
    if (unchanged) {
      modal.close();
      return;
    }
    setBusy(true);
    // NOTE: a rejected call counts as a failure (#66): without the catch it escaped this handler,
    // `busy` stayed set and `closeDisabled` shut every way out of the dialog. Busy is cleared only on
    // failure, never in a `finally`: after a success it stays set through the exit animation, when
    // Save is still clickable (docs/modals.md). The caller reports what went wrong.
    const values = { title: trimmed, color, isPrivate };
    const target =
      payload.mode === "rename" ? payload.node.id : payload.parent?.id;
    const attempt = keys.for(JSON.stringify([payload.mode, target, values]));
    const ok = await onSubmit(payload, values, attempt).catch(() => false);
    if (ok) modal.close();
    else setBusy(false);
  }

  const isCreate = payload?.mode === "create";
  const parent = isCreate ? payload.parent : null;
  const parentTitle = parent?.title ?? null;

  return (
    <Modal
      modal={modal}
      title={
        isCreate
          ? parentTitle
            ? t("projects.form.createChildTitle", "New sub-project")
            : t("projects.form.createTitle", "New project")
          : t("projects.form.renameTitle", "Rename project")
      }
      description={
        parentTitle
          ? t("projects.form.createChildDescription", "Inside {{parent}}.", {
              parent: parentTitle,
            })
          : undefined
      }
      closeDisabled={busy}
      // NOTE: `color`/`isPrivate` only render in create mode (see below), but picking a color or
      // flipping "Private" before ever typing a name left this expression false while the name
      // stayed empty — Escape, an outside click or Cancel then discarded both choices with no
      // confirmation, since `docs/unsaved-changes.md`'s create-form rule is "at least one field
      // differs from its default", not "the name field differs" (round 21 review).
      unsavedChanges={
        !busy &&
        (trimmed !== initialTitle ||
          (isCreate && (color !== null || isPrivate)))
      }
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => requestClose()}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button type="submit" form="project-form" loading={busy}>
            {isCreate
              ? t("projects.form.create", "Create")
              : t("projects.form.save", "Save")}
          </Button>
        </div>
      )}
    >
      <form
        id="project-form"
        onSubmit={handleSubmit}
        className="flex flex-col gap-4"
        noValidate
      >
        <FormField
          label={t("projects.form.name", "Name")}
          required
          error={
            touched && blank
              ? t("projects.form.nameRequired", "Give the project a name.")
              : null
          }
        >
          <Input
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={PROJECT_TITLE_MAX_LENGTH}
            disabled={busy}
            autoFocus
            autoComplete="off"
          />
        </FormField>
        {isCreate && (
          <>
            <div className="flex flex-col gap-2">
              <span
                id={colorLabelId}
                className="text-sm font-medium text-text-secondary"
              >
                {t("projects.form.color", "Color")}
              </span>
              <ProjectColorPicker
                name="project-color"
                value={color}
                onChange={setColor}
                labelledBy={colorLabelId}
                disabled={busy}
              />
            </div>
            <div className="flex flex-col gap-1">
              <SwitchField
                checked={isPrivate}
                onCheckedChange={setIsPrivate}
                disabled={busy}
                label={
                  parent
                    ? t(
                        "projects.sharing.restricted",
                        "Restrict to the people of this project",
                      )
                    : t("projects.form.private", "Private project")
                }
              />
              <p className="text-xs text-text-muted">
                {isPrivate
                  ? parent
                    ? t(
                        "projects.form.restrictedHelp",
                        "Only you, the members you add later and admins can see it, even people who see {{parent}}.",
                        { parent: parent.title },
                      )
                    : t(
                        "projects.form.privateHelp",
                        "Only you, the members you add later and admins can see it.",
                      )
                  : parent
                    ? parent.visibility === "public"
                      ? t(
                          "projects.sharing.inheritsPublicHelp",
                          "It inherits who sees it from {{parent}}: everyone in the workspace.",
                          { parent: parent.title },
                        )
                      : t(
                          "projects.sharing.inheritsMembersHelp",
                          "It inherits who sees it from {{parent}}: its people, plus the members below.",
                          { parent: parent.title },
                        )
                    : t(
                        "projects.sharing.publicHelp",
                        "Everyone in the workspace can see it.",
                      )}
              </p>
            </div>
          </>
        )}
      </form>
    </Modal>
  );
}
