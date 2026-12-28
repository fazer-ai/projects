import { type FormEvent, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { Modal, type ModalController } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/utils";
import { ORGANIZATION_LIMIT_MAX } from "@/shared/organization-limit";

export interface LimitedPerson {
  id: string;
  email: string | null;
  organizationLimit: number | null;
}

// How many organizations one person may own (fazer-ai/projects#859, docs/saas.md, section 3.8): the
// operator's exception, in Admin > Users. Empty is the default.
export function UserOrganizationLimitModal({
  modal,
  byDefault,
  onSaved,
}: {
  modal: ModalController<LimitedPerson>;
  byDefault: number;
  onSaved: (userId: string, limit: number | null) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const id = useId();
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const person = modal.payload;
  const kept = person?.organizationLimit?.toString() ?? "";

  // NOTE: reset during the render that opens the modal, so another person's number never shows.
  const [wasOpen, setWasOpen] = useState(modal.isOpen);
  if (modal.isOpen !== wasOpen) {
    setWasOpen(modal.isOpen);
    if (modal.isOpen) {
      setValue(kept);
      setSaving(false);
    }
  }

  const typed = value.trim();
  const limit = typed === "" ? null : Number(typed);
  const valid =
    limit === null ||
    (/^\d+$/.test(typed) && limit >= 1 && limit <= ORGANIZATION_LIMIT_MAX);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!person || !valid || saving) return;
    setSaving(true);
    const failed = t(
      "admin.organizationLimit.failed",
      "Could not change the limit",
    );
    try {
      const { error } = await api.api.admin
        .users({ id: person.id })
        ["organization-limit"].patch({ limit });
      if (error) {
        showToast(apiErrorMessage(t, error, failed), "error");
        setSaving(false);
        return;
      }
    } catch {
      showToast(failed, "error");
      setSaving(false);
      return;
    }
    showToast(t("admin.organizationLimit.saved", "Limit changed"), "success");
    onSaved(person.id, limit);
    // NOTE: still busy through the exit animation (docs/modals.md), reset on the next open.
    modal.close();
  };

  return (
    <Modal
      modal={modal}
      title={t("admin.organizationLimit.title", "Organization limit")}
      description={person?.email ?? undefined}
      size="sm"
      closeDisabled={saving}
      unsavedChanges={value !== kept}
      footer={({ requestClose }) => (
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" onClick={requestClose} disabled={saving}>
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            type="submit"
            form={`${id}-form`}
            disabled={!valid || value === kept}
            loading={saving}
          >
            {t("common.save", "Save")}
          </Button>
        </div>
      )}
    >
      <form id={`${id}-form`} onSubmit={save} className="flex flex-col gap-2">
        <label
          htmlFor={`${id}-limit`}
          className="text-sm font-medium text-text-primary"
        >
          {t("admin.organizationLimit.field", "Organizations")}
        </label>
        <input
          id={`${id}-limit`}
          type="number"
          min={1}
          max={ORGANIZATION_LIMIT_MAX}
          step={1}
          inputMode="numeric"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          disabled={saving}
          placeholder={t(
            "admin.organizationLimit.default",
            "{{limit}} (default)",
            { limit: byDefault },
          )}
          aria-invalid={!valid || undefined}
          aria-describedby={`${id}-help`}
          className="h-8 w-40 rounded-md border border-border-hover bg-bg-tertiary px-2 text-sm text-text-primary placeholder-text-placeholder focus:border-border-focus focus:outline-none"
        />
        <p id={`${id}-help`} className="text-sm text-text-secondary">
          {t(
            "admin.organizationLimit.help",
            "How many organizations this person can own. If you lower the limit, they keep the ones they already own and can only take ownership of more once they're below the limit.",
          )}
        </p>
      </form>
    </Modal>
  );
}
