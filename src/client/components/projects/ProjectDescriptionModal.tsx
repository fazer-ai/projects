import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import {
  type SubmissionAttempt,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import type { ProjectNode } from "@/client/lib/projects";
import { PROJECT_DESCRIPTION_MAX_LENGTH } from "@/shared/text-limits";

export interface DescriptionPayload {
  node: ProjectNode;
  description: string | null;
}

export function ProjectDescriptionModal({
  modal,
  onSave,
}: {
  modal: ModalController<DescriptionPayload>;
  // NOTE: `null` clears the description. Resolves `true` when the modal may close.
  onSave: (
    node: ProjectNode,
    description: string | null,
    attempt: SubmissionAttempt,
  ) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const initial = modal.payload?.description ?? "";
  // NOTE: the Idempotency-Key of the submission in flight or last failed (#128): a retry of the same
  // submission after a lost answer finds the write the server already did instead of doing it again.
  const [keys] = useState(() => new SubmissionKeys());

  useOnModalOpen(modal, () => {
    keys.reset();
    setText(modal.payload?.description ?? "");
    setBusy(false);
  });

  // NOTE: `onSave` captures `text` as it is RIGHT NOW; typing while this await is in flight only
  // changes what's on screen, not what already went out. A successful save then closes the modal,
  // silently discarding that edit as if it had been saved. `MarkdownEditor` is disabled by `busy`
  // for the same window this closes over (round 10 review, same class as round 9's
  // ProjectSharingModal finding).
  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const payload = modal.payload;
    if (!payload || busy) return;
    if (text === initial) {
      modal.close();
      return;
    }
    setBusy(true);
    // NOTE: a rejected call counts as a failure (#66): without the catch it escaped this handler,
    // `busy` stayed set and `closeDisabled` shut every way out of the dialog. Busy is cleared only on
    // failure, never in a `finally`: after a success it stays set through the exit animation, when
    // Save is still clickable (docs/modals.md). The caller reports what went wrong.
    const description = text.trim() === "" ? null : text;
    const attempt = keys.for(JSON.stringify([payload.node.id, description]));
    const ok = await onSave(payload.node, description, attempt).catch(
      () => false,
    );
    if (ok) modal.close();
    else setBusy(false);
  }

  return (
    <Modal
      modal={modal}
      size="lg"
      title={t("projects.description.title", "Project description")}
      description={modal.payload?.node.title}
      closeDisabled={busy}
      unsavedChanges={!busy && text !== initial}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={() => requestClose()}
            disabled={busy}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button type="submit" form="project-description" loading={busy}>
            {t("projects.description.save", "Save")}
          </Button>
        </div>
      )}
    >
      <form ref={formRef} id="project-description" onSubmit={handleSubmit}>
        <MarkdownEditor
          rows={10}
          maxLength={PROJECT_DESCRIPTION_MAX_LENGTH}
          value={text}
          onChange={(value) =>
            setText(value.slice(0, PROJECT_DESCRIPTION_MAX_LENGTH))
          }
          label={t("projects.description.label", "Description")}
          placeholder={t(
            "projects.description.placeholder",
            "What this project is for, links, decisions. Markdown works.",
          )}
          onSubmit={() => formRef.current?.requestSubmit()}
          disabled={busy}
          autoFocus
        />
      </form>
    </Modal>
  );
}
