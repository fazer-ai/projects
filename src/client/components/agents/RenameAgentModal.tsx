import { type FormEvent, useId, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import { Modal, type ModalController } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/utils";
import { NAME_MAX_LENGTH } from "@/shared/handles";

export interface RenameAgentTarget {
  id: string;
  handle: string;
  name: string | null;
}

// NOTE: Renames one of the person's agents. Only the name: the handle is fixed at creation, because
// it is how people mention the agent.
export function RenameAgentModal({
  modal,
  agent,
  onRenamed,
}: {
  modal: ModalController<void>;
  agent: RenameAgentTarget | null;
  onRenamed: () => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const formId = useId();
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (!modal.isOpen) return;
    setName(agent?.name ?? "");
    setSubmitting(false);
    setFormError(null);
  }, [modal.isOpen, agent]);

  const trimmed = name.trim();
  const canSubmit =
    agent !== null && trimmed !== "" && trimmed !== agent.name && !submitting;
  const isDirty = agent !== null && name !== (agent.name ?? "");

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || !agent) return;
    setSubmitting(true);
    setFormError(null);
    let done = false;
    try {
      const { error } = await api.api.v1
        .agents({ id: agent.id })
        .patch({ name: trimmed });
      if (error) {
        setFormError(
          apiErrorMessage(
            t,
            error,
            t("agents.updateFailed", "Could not update the agent."),
          ),
        );
        return;
      }
      done = true;
      showToast(t("agents.renamed", "Agent renamed"), "success");
      modal.close();
      onRenamed();
    } catch {
      setFormError(t("agents.updateFailed", "Could not update the agent."));
    } finally {
      if (!done) setSubmitting(false);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("agents.renameTitle", "Rename @{{handle}}", {
        handle: agent?.handle ?? "",
      })}
      unsavedChanges={isDirty}
      closeDisabled={submitting}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={requestClose}
            disabled={submitting}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            size="sm"
            type="submit"
            form={formId}
            loading={submitting}
            disabled={!canSubmit}
          >
            {t("common.save", "Save")}
          </Button>
        </div>
      )}
    >
      <form
        id={formId}
        onSubmit={handleSubmit}
        className="flex flex-col gap-4"
        noValidate
      >
        <FormField label={t("common.name", "Name")} required>
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setFormError(null);
            }}
            maxLength={NAME_MAX_LENGTH}
            autoComplete="off"
            disabled={submitting}
          />
        </FormField>
        {formError && (
          <p role="alert" className="text-sm text-error">
            {formError}
          </p>
        )}
      </form>
    </Modal>
  );
}
