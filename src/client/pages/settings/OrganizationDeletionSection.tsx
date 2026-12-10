import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  type ConfirmPayload,
  FormField,
  Input,
  Modal,
  type ModalController,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { DataBoundary } from "@/client/components/DataBoundary";
import {
  announceOrganizationDeletionChanged,
  ORGANIZATION_DELETION_CHANGED,
} from "@/client/components/OrganizationDeletionBanner";
import { api } from "@/client/lib/api";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#885 (docs/deletion.md). Settings → Organization → Delete organization. Every
// member sees a scheduled deletion and its date; an owner schedules it (typing the address again) and
// cancels it. Nothing is drawn where this organization cannot be deleted (`available`), and the
// server refuses whatever the role cannot do.

type DeletionAnswer = Awaited<
  ReturnType<typeof api.api.v1.organization.deletion.get>
>["data"];
export type OrganizationDeletionState = Extract<
  NonNullable<DeletionAnswer>,
  { available: boolean }
>;

export function OrganizationDeletionSection({
  slug,
  confirm,
  onChange,
}: {
  slug: string;
  confirm: ModalController<ConfirmPayload>;
  onChange?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const scheduleModal = useModalController();
  const [cancelKeys] = useState(() => new SubmissionKeys());
  const [state, setState] = useState<OrganizationDeletionState | null>(null);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const [retrying, setRetrying] = useState(false);

  // NOTE: mount, focus, visibility and a finished change can each start a read; only the latest
  // one's answer, or its failure, is shown.
  const requestIdRef = useRef(0);
  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.v1.organization.deletion.get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("available" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setState(data);
    } catch {
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    }
  }, []);

  // NOTE: read again on the same signals as the banner (another owner or the operator may have
  // scheduled or cancelled meanwhile), so the page never warns of a deletion while offering to
  // schedule one.
  useEffect(() => {
    void load();
    const reload = () => void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener(ORGANIZATION_DELETION_CHANGED, reload);
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener(ORGANIZATION_DELETION_CHANGED, reload);
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const changed = async () => {
    await load();
    announceOrganizationDeletionChanged();
    onChange?.();
  };

  // NOTE: a failed read is not "cannot be deleted here": an owner who came from the warning e-mail
  // must be able to try again and reach the cancel button. A failed refresh after a schedule or a
  // cancel shows the same retry rather than the state from before the change.
  if (loadError)
    return (
      <SettingsSection
        title={t("organizations.deletion.title", "Delete organization")}
      >
        <DataBoundary
          loading={false}
          error
          errorStatus={loadError.status}
          retrying={retrying}
          onRetry={async () => {
            setRetrying(true);
            try {
              await load();
            } finally {
              setRetrying(false);
            }
          }}
        >
          {null}
        </DataBoundary>
      </SettingsSection>
    );
  // NOTE: a request already open is shown, with its cancel, even where new ones are no longer
  // available (an instance switched to `single` during the 30 days still carries it out).
  // NOTE: the section is the owners' (where they schedule and cancel); every member sees the date and
  // who asked in the banner on every page.
  if (!state?.canManage || (!state.available && !state.deletion)) return null;
  const scheduled = state.deletion;

  // NOTE: one Idempotency-Key per confirmed cancel, kept across a retry of that same cancel after a
  // lost answer, so a retry never cancels a newer request.
  const cancelDeletion = () => {
    cancelKeys.reset();
    // NOTE: the request on screen, so a cancel never reaches one scheduled while the dialog was open.
    const scheduledId = state.deletion?.id;
    confirm.open({
      title: t("organizations.deletion.cancelTitle", "Cancel the deletion?"),
      message: t(
        "organizations.deletion.cancelMessage",
        "The organization stays as it is, with everything in it. The owners get an e-mail saying the deletion was cancelled.",
      ),
      confirmLabel: t(
        "organizations.deletion.cancelConfirm",
        "Keep the organization",
      ),
      onConfirm: async () => {
        const attempt = cancelKeys.for(`cancel:${scheduledId}`);
        const { error } = await api.api.v1.organization.deletion
          .delete(undefined, {
            query: { id: scheduledId },
            headers: { "idempotency-key": attempt.key },
          })
          .catch((caught: unknown) => {
            // NOTE: no answer: the key is kept, so confirming again finds a cancel that did land.
            attempt.finish(true);
            showToast(
              t(
                "common.networkError",
                "Could not reach the server. Check your connection and try again.",
              ),
              "error",
            );
            throw caught;
          });
        attempt.finish(
          error ? isRetryableIdempotentWriteStatus(error.status) : false,
        );
        if (error) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t(
                "organizations.deletion.cancelFailed",
                "Could not cancel the deletion.",
              ),
            ),
            "error",
          );
          throw error;
        }
        showToast(
          t("organizations.deletion.canceled", "Deletion cancelled."),
          "success",
        );
        await changed();
      },
    });
  };

  const requester = scheduled?.requestedBy
    ? (scheduled.requestedBy.name ?? `@${scheduled.requestedBy.handle}`)
    : null;

  return (
    <SettingsSection
      title={t("organizations.deletion.title", "Delete organization")}
      description={t(
        "organizations.deletion.subtitle",
        "Deleting is scheduled for 30 days later, and any owner can cancel until then.",
      )}
    >
      {scheduled ? (
        <SettingsRow
          label={t(
            "organizations.deletion.scheduledLabel",
            "Deletion scheduled for {{date}}",
            {
              date: formatDate(scheduled.dueAt, i18n.language),
            },
          )}
          description={
            requester
              ? t(
                  "organizations.deletion.scheduledBy",
                  "Asked by {{name}} on {{date}}. Until then the organization works as usual.",
                  {
                    name: requester,
                    date: formatDate(scheduled.requestedAt, i18n.language),
                  },
                )
              : scheduled.via === "operator"
                ? t(
                    "organizations.deletion.scheduledBySupport",
                    "Scheduled by the support team on {{date}}, at an owner's request. Until then the organization works as usual.",
                    { date: formatDate(scheduled.requestedAt, i18n.language) },
                  )
                : t(
                    "organizations.deletion.scheduledByFormer",
                    "An owner who has since left the organization asked for the deletion on {{date}}. Until then the organization works as usual.",
                    { date: formatDate(scheduled.requestedAt, i18n.language) },
                  )
          }
        >
          {state.canManage && (
            <Button variant="secondary" onClick={cancelDeletion}>
              {t("organizations.deletion.cancel", "Cancel deletion")}
            </Button>
          )}
        </SettingsRow>
      ) : (
        <SettingsRow
          label={t("organizations.deletion.label", "Delete this organization")}
          description={
            state.canManage
              ? t(
                  "organizations.deletion.description",
                  "Its projects, tasks, comments and files are deleted for good 30 days after you ask. The members keep their accounts.",
                )
              : t(
                  "organizations.deletion.ownersOnly",
                  "Only an owner can delete the organization.",
                )
          }
        >
          {state.canManage && state.available && (
            <Button variant="danger" onClick={() => scheduleModal.open()}>
              {t("organizations.deletion.action", "Delete organization")}
            </Button>
          )}
        </SettingsRow>
      )}
      <ScheduleDeletionModal
        modal={scheduleModal}
        slug={slug}
        communityGrant={state.communityGrant}
        onDone={changed}
      />
    </SettingsSection>
  );
}

function ScheduleDeletionModal({
  modal,
  slug,
  communityGrant,
  onDone,
}: {
  modal: ModalController;
  slug: string;
  communityGrant: boolean;
  onDone: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  // NOTE: the Idempotency-Key of this confirmation, kept across a retry after a lost answer, so a
  // retry finds the schedule the server already made instead of making another.
  const [keys] = useState(() => new SubmissionKeys());

  useOnModalOpen(modal, () => {
    keys.reset();
    submittingRef.current = false;
    setTyped("");
    setError("");
    setSaving(false);
  });

  const matches = typed.trim().toLowerCase() === slug.toLowerCase();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!matches || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError("");
    const confirmed = typed.trim().toLowerCase();
    const attempt = keys.for(confirmed);
    try {
      const { error: apiError } = await api.api.v1.organization.deletion.post(
        { confirm: confirmed },
        { headers: { "idempotency-key": attempt.key } },
      );
      attempt.finish(
        apiError ? isRetryableIdempotentWriteStatus(apiError.status) : false,
      );
      if (apiError) {
        setError(
          apiErrorMessage(
            t,
            apiError,
            t(
              "organizations.deletion.failed",
              "Could not schedule the deletion.",
            ),
          ),
        );
        submittingRef.current = false;
        setSaving(false);
        return;
      }
      // NOTE: the guards stay set through the exit animation, so the button cannot send a second
      // schedule; the next open resets them (docs/modals.md).
      modal.close();
      showToast(
        t("organizations.deletion.scheduledToast", "Deletion scheduled."),
        "success",
      );
      await onDone();
    } catch {
      attempt.finish(true);
      setError(
        t("organizations.deletion.failed", "Could not schedule the deletion."),
      );
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("organizations.deletion.modalTitle", "Delete the organization?")}
      description={t(
        "organizations.deletion.modalDescription",
        "In 30 days every project, task, comment and file of this organization is deleted for good. Until then it works as usual, every member sees the date, and any owner can cancel. Everyone, you included, is asked to export their own Pessoal.",
      )}
      closeDisabled={saving}
      unsavedChanges={typed !== ""}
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
            form="organization-deletion"
            variant="danger"
            loading={saving}
            disabled={!matches}
          >
            {t("organizations.deletion.confirm", "Schedule deletion")}
          </Button>
        </div>
      )}
    >
      <form id="organization-deletion" onSubmit={submit} className="space-y-4">
        {communityGrant && (
          <p className="text-sm text-text-secondary">
            {t(
              "organizations.deletion.communityGrant",
              "The community's Pro used here keeps working until the deletion. Then whoever activated it can use it in another organization.",
            )}
          </p>
        )}
        <FormField
          label={t(
            "organizations.deletion.typeSlug",
            "Type the organization's address to confirm: {{slug}}",
            { slug },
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
      </form>
    </Modal>
  );
}
