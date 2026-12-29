import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AccountDeletionState } from "@/client/components/AccountDeletionBanner";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import {
  IdentityProofFields,
  useIdentityProof,
} from "@/client/components/IdentityProof";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import { apiErrorMessage } from "@/client/lib/utils";

type Organization = AccountDeletionState["goesWith"][number];

// NOTE: the organizations that go with the account now, when that is why the server refused; null for
// any other refusal.
function changedGoesWith(error: { value: unknown }): Organization[] | null {
  const value = error.value as {
    code?: string;
    organizations?: Organization[];
  } | null;
  return value?.code === "account_deletion_goes_with_changed"
    ? (value.organizations ?? [])
    : null;
}

export function ScheduleAccountDeletionModal({
  modal,
  handle,
  goesWith,
  onDone,
  noOrganization = false,
}: {
  modal: ModalController;
  handle: string;
  goesWith: Organization[];
  onDone: () => Promise<void>;
  // NOTE: fazer-ai/projects#1627. On the screen of no organization, where the session's own route
  // schedules and there is no profile to cancel in.
  noOrganization?: boolean;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // NOTE: fazer-ai/projects#1603. The organizations this confirmation shows, and so the ones it sends:
  // taken when the dialog opens and not refreshed with the section behind it, so one that joins the
  // list meanwhile is refused and said, never slipped in under someone already typing.
  const [shown, setShown] = useState(goesWith);
  const submittingRef = useRef(false);
  // NOTE: the Idempotency-Key of this confirmation, kept across a retry after a lost answer, so a
  // retry finds the schedule the server already made instead of making another.
  const [keys] = useState(() => new SubmissionKeys());
  const identity = useIdentityProof(modal);

  useOnModalOpen(modal, () => {
    keys.reset();
    submittingRef.current = false;
    setTyped("");
    setError("");
    setSaving(false);
    setShown(goesWith);
  });

  const confirmed = typed.trim().replace(/^@/, "").toLowerCase();
  const matches = confirmed === handle.toLowerCase();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!matches || !identity.ready || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError("");
    identity.clearFailure();
    const ids = shown.map((organization) => organization.id);
    const attempt = keys.for([confirmed, ...ids].join(" "));
    try {
      const body = {
        confirm: confirmed,
        goesWith: ids,
        proof: identity.body(),
      };
      const { error: apiError } = await (noOrganization
        ? api.api.v1.me["account-deletion"].post(body)
        : api.api.v1.me.deletion.post(body, {
            headers: { "idempotency-key": attempt.key },
          }));
      attempt.finish(
        apiError ? isRetryableIdempotentWriteStatus(apiError.status) : false,
      );
      if (apiError && identity.refused(apiError)) {
        submittingRef.current = false;
        setSaving(false);
        return;
      }
      if (apiError) {
        setError(
          apiErrorMessage(
            t,
            apiError,
            t("account.deletion.failed", "Could not schedule the deletion."),
          ),
        );
        const changed = changedGoesWith(apiError);
        if (changed) {
          setShown(changed);
          setTyped("");
        }
        submittingRef.current = false;
        setSaving(false);
        // NOTE: a refusal can mean the state changed meanwhile (an organization lost its other
        // owner): the section reads it again behind the dialog.
        await onDone();
        return;
      }
      // NOTE: the guards stay set through the exit animation, so the button cannot send a second
      // schedule; the next open resets them (docs/modals.md).
      modal.close();
      showToast(
        t("account.deletion.scheduledToast", "Deletion scheduled."),
        "success",
      );
      await onDone();
    } catch {
      attempt.finish(true);
      setError(
        t("account.deletion.failed", "Could not schedule the deletion."),
      );
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("account.deletion.modalTitle", "Delete your account?")}
      description={
        noOrganization
          ? t(
              "account.deletion.modalDescriptionNoOrganization",
              "In 30 days your account is deleted for good. Until then it works as usual, and you can cancel from the notice on this screen.",
            )
          : t(
              "account.deletion.modalDescription",
              "In 30 days your account is deleted for good. Until then it works as usual, and you can cancel in your profile settings or from the notice on every page.",
            )
      }
      closeDisabled={saving || identity.asking}
      unsavedChanges={typed !== "" || identity.dirty}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={requestClose}
            disabled={saving}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            size="sm"
            type="submit"
            form="account-deletion"
            variant="danger"
            loading={saving}
            disabled={!matches || !identity.ready}
          >
            {t("account.deletion.confirm", "Schedule deletion")}
          </Button>
        </div>
      )}
    >
      <form id="account-deletion" onSubmit={submit} className="space-y-4">
        {shown.length > 0 && (
          <p className="text-sm text-text-secondary">
            {t(
              "account.deletion.goesWithNotice",
              "These organizations are deleted with your account, with everything in them: {{names}}.",
              { names: shown.map((o) => o.name).join(", ") },
            )}
          </p>
        )}
        <FormField
          label={t(
            "account.deletion.typeHandle",
            "Type your username to confirm: {{handle}}",
            { handle },
          )}
          error={error || null}
          required
        >
          <Input
            value={typed}
            autoComplete="off"
            spellCheck={false}
            disabled={saving}
            onChange={(e) => {
              setTyped(e.target.value);
              setError("");
            }}
          />
        </FormField>
        <IdentityProofFields identity={identity} disabled={saving} />
      </form>
    </Modal>
  );
}
