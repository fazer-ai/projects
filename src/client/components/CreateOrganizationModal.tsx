import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { Modal, type ModalController } from "@/client/components/Modal";
import { useConfirmLeave } from "@/client/components/NavGuard";
import {
  NewOrganizationFields,
  useNewOrganizationForm,
} from "@/client/components/NewOrganizationFields";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { appHref } from "@/client/lib/pageOrganization";
import { afterHistorySettles } from "@/client/lib/unsavedGuard";
import { apiErrorMessage } from "@/client/lib/utils";
import { organizationCodeCandidate } from "@/shared/organization-codes";

// NOTE: fazer-ai/projects#651 (docs/organizations.md, sections 8.1 and 8.2). "New organization", from
// the switcher, with `ORGANIZATIONS_MODE=multi`: a name and an address, the address following the
// name until the person types one of their own. The person owns what they create, and the page then
// opens it, a full navigation like every switch between organizations.
// NOTE: the full navigation into the organization just created, through the page's guard.
function leaveFor(confirmLeave: (run: () => void) => void, slug: string) {
  confirmLeave(() => window.location.assign(appHref("/", slug)));
}

export function CreateOrganizationModal({
  modal,
}: {
  modal: ModalController<void>;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const confirmLeave = useConfirmLeave();
  const confirmLeaveRef = useRef(confirmLeave);
  confirmLeaveRef.current = confirmLeave;
  const formId = useId();
  // NOTE: fazer-ai/projects#851. With no name the organization is "My organization" at a friendly
  // code, drawn when the dialog opens and shown as the address, so it opens where the person saw.
  const [code, setCode] = useState(() => organizationCodeCandidate(0));
  const organization = useNewOrganizationForm({ blankSlug: code });
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // NOTE: the address of the organization just created. The form counts as unsaved until then, the
  // request in flight included, so Back and a reload stay guarded while the answer may still be an
  // organization that exists (Codex r1 on #797). Once it is set the dialog says it was created, and
  // the page leaves for it after the dialog's history cleanup has landed, through the page's own
  // guard: a form left dirty under the dialog asks first, and keeping it leaves the dialog closable,
  // with a way to open the organization later (Codex r5 on #797).
  const [created, setCreated] = useState<{ slug: string; name: string } | null>(
    null,
  );

  // NOTE: reset during the render that opens the modal, as ApiKeyCreateModal does, so the previous
  // attempt's text never reaches the screen again.
  const [wasOpen, setWasOpen] = useState(modal.isOpen);
  if (modal.isOpen !== wasOpen) {
    setWasOpen(modal.isOpen);
    if (modal.isOpen) {
      organization.reset();
      setCode(organizationCodeCandidate(0));
      setSubmitting(false);
      setFormError(null);
      setCreated(null);
    }
  }

  const openCreated = (slug: string) => leaveFor(confirmLeaveRef.current, slug);
  const createdSlug = created?.slug ?? null;
  useEffect(() => {
    if (!createdSlug) return;
    return afterHistorySettles(() =>
      leaveFor(confirmLeaveRef.current, createdSlug),
    );
  }, [createdSlug]);

  const canSubmit = organization.valid && !submitting && created === null;
  const isDirty = organization.isDirty;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setFormError(null);
    organization.setSlugServerError(null);
    try {
      const { data, error } = await api.api.v1.organizations.post(
        organization.body(),
      );
      if (!data || !("slug" in data)) {
        const message = apiErrorMessage(
          t,
          error,
          t("organizations.createFailed", "Could not create the organization."),
        );
        // NOTE: fazer-ai/projects#859. The limit of organizations is no fault of the address typed.
        if (
          (error?.value as { code?: unknown } | undefined)?.code ===
          "organization_limit"
        )
          showToast(message, "error");
        else if (
          error?.status === 422 &&
          (organization.slugTouched || organization.trimmedName === "")
        )
          organization.setSlugServerError(message);
        else setFormError(message);
        setSubmitting(false);
        return;
      }
      setCreated({ slug: data.slug, name: data.name });
      setSubmitting(false);
    } catch {
      setFormError(
        t("organizations.createFailed", "Could not create the organization."),
      );
      setSubmitting(false);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("organizations.createTitle", "New organization")}
      description={t(
        "organizations.createDescription",
        "A separate space with its own projects, tasks and members. You will be its owner.",
      )}
      size="sm"
      closeDisabled={submitting}
      // NOTE: and while the request runs, even with both fields blank (a code is created then), so
      // Back or a reload never drops an organization that is being created (Codex r5 on #864).
      unsavedChanges={(isDirty || submitting) && created === null}
      footer={({ requestClose }) =>
        created ? (
          <div className="flex items-center justify-end gap-2">
            <p role="status" className="mr-auto text-sm text-text-secondary">
              {t("organizations.created", "Organization {{name}} created", {
                name: created.name,
              })}
            </p>
            <Button type="button" onClick={() => openCreated(created.slug)}>
              {t("organizations.open", "Open organization")}
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2">
            {formError && (
              <p role="alert" className="mr-auto text-sm text-error">
                {formError}
              </p>
            )}
            <Button
              variant="ghost"
              onClick={requestClose}
              disabled={submitting}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              type="submit"
              form={formId}
              loading={submitting}
              disabled={!canSubmit}
            >
              {t("organizations.create", "Create organization")}
            </Button>
          </div>
        )
      }
    >
      <form id={formId} onSubmit={handleSubmit} noValidate>
        <div className="flex flex-col gap-4">
          <NewOrganizationFields
            form={organization}
            disabled={submitting || created !== null}
            onEdit={() => setFormError(null)}
          />
        </div>
      </form>
    </Modal>
  );
}
