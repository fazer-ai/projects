import {
  type FormEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useSearchParams } from "react-router";
import {
  Button,
  type ConfirmPayload,
  FormField,
  Input,
  Modal,
  type ModalController,
  useLeaveModal,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { DataBoundary } from "@/client/components/DataBoundary";
import {
  IdentityProofFields,
  useIdentityProof,
} from "@/client/components/IdentityProof";
import { useMe } from "@/client/contexts/MeContext";
import { useOrganizationDeletion } from "@/client/contexts/OrganizationDeletionContext";
import { api } from "@/client/lib/api";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";
import { CANCEL_DELETION_PARAM, EXPORT_PATH } from "@/shared/deepLinks";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#885 (docs/deletion.md). Settings → Organization → Delete organization. Every
// member sees a scheduled deletion and its date; an owner schedules it (typing the address again) and
// cancels it. Nothing is drawn where this organization cannot be deleted (`available`), and the
// server refuses whatever the role cannot do.

export function OrganizationDeletionSection({
  slug,
  confirm,
  isOwner,
}: {
  slug: string;
  confirm: ModalController<ConfirmPayload>;
  // NOTE: the role the page knows. It only decides who sees a read that failed: the section itself
  // follows `canManage`, which is read again while the page is open.
  isOwner: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const { showToast } = useToast();
  const scheduleModal = useModalController();
  const [cancelKeys] = useState(() => new SubmissionKeys());
  const { state, loadError, refresh } = useOrganizationDeletion();
  const [retrying, setRetrying] = useState(false);

  // NOTE: the banner may have read minutes ago, on another page.
  const readOnOpen = useRef(state !== null || loadError !== null);
  useEffect(() => {
    if (readOnOpen.current) void refresh();
    readOnOpen.current = false;
  }, [refresh]);

  // NOTE: fazer-ai/projects#900. A replayed answer (the first one was lost) tells what was done then,
  // and another owner may have undone it meanwhile, so the message waits for the state it left.
  // Where no read says how it stands now, the message only tells what was done (fazer-ai/projects#1587).
  const replaced = () =>
    showToast(
      t(
        "organizations.deletion.canceledThenScheduled",
        "That deletion was cancelled, but another one has been scheduled since.",
      ),
      "info",
    );
  const gone = () =>
    showToast(
      t(
        "organizations.deletion.cancelGone",
        "That deletion had already been cancelled.",
      ),
      "info",
    );
  const scheduleDone = async (id: string) => {
    const now = await refresh(true);
    if (!now)
      showToast(
        t(
          "organizations.deletion.scheduledUnread",
          "The deletion was scheduled. Could not check whether it still is.",
        ),
        "info",
      );
    else if (now.deletion?.id === id)
      showToast(
        t("organizations.deletion.scheduledToast", "Deletion scheduled."),
        "success",
      );
    else if (now.deletion) replaced();
    else
      showToast(
        t(
          "organizations.deletion.scheduledThenCanceled",
          "The deletion was scheduled, but it has been cancelled since.",
        ),
        "info",
      );
  };
  const cancelDone = async (landed: boolean) => {
    const now = await refresh(true);
    if (now?.deletion) replaced();
    else if (landed)
      showToast(
        t("organizations.deletion.canceled", "Deletion cancelled."),
        "success",
      );
    else if (!now)
      showToast(
        t(
          "organizations.deletion.cancelUnread",
          "That deletion was no longer scheduled. Could not check whether there is another one.",
        ),
        "info",
      );
    else gone();
  };

  // NOTE: one Idempotency-Key per confirmed cancel, kept across a retry of that same cancel after a
  // lost answer, so a retry never cancels a newer request.
  // NOTE: the id is the request on screen's, so a cancel never reaches one scheduled while the dialog was
  // open.
  const cancelDeletion = (scheduledId: string) => {
    cancelKeys.reset();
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
      // NOTE: never "Cancel", which reads as the very thing the question is about.
      cancelLabel: t("common.goBack", "Go back"),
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
        // NOTE: settled by someone else while the dialog was open: nothing to retry, so it closes.
        if (error && isNotScheduled(error)) {
          await cancelDone(false);
          return;
        }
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
        await cancelDone(true);
      },
    });
  };

  // NOTE: fazer-ai/projects#1597. The button of the e-mail about a scheduled deletion lands here with the
  // confirmation open, for the request the e-mail names and no other. It is answered once, by a read
  // made since the page opened (the banner may hold an older one), and leaves the address, so a
  // reload does not ask again.
  const [params, setParams] = useSearchParams();
  const asked = params.get(CANCEL_DELETION_PARAM);
  const stateOnOpen = useRef(state);
  const answered = useRef<string | null>(null);
  const answerLink = useEffectEvent((id: string) => {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete(CANCEL_DELETION_PARAM);
        return next;
      },
      { replace: true },
    );
    if (!state?.canManage) return;
    if (state.deletion?.id === id) cancelDeletion(id);
    else if (state.deletion) replaced();
    else gone();
  });
  useEffect(() => {
    if (asked === null) {
      answered.current = null;
      return;
    }
    if (!state || state === stateOnOpen.current) return;
    if (answered.current === asked) return;
    answered.current = asked;
    answerLink(asked);
  }, [asked, state]);

  // NOTE: a failed read is not "cannot be deleted here": an owner who came from the warning e-mail
  // must be able to try again and reach the cancel button. A failed refresh after a schedule or a
  // cancel shows the same retry rather than the state from before the change, and any other keeps
  // what is on screen, and with it an open dialog.
  if (loadError && (!state || loadError.outdated)) {
    if (!(state ? state.canManage : isOwner)) return null;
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
              await refresh();
            } finally {
              setRetrying(false);
            }
          }}
        >
          {null}
        </DataBoundary>
      </SettingsSection>
    );
  }
  // NOTE: a request already open is shown, with its cancel, even where new ones are no longer
  // available (an instance switched to `single` during the 30 days still carries it out).
  // NOTE: the section is the owners' (where they schedule and cancel); every member sees the date and
  // who asked in the banner on every page.
  if (!state?.canManage || (!state.available && !state.deletion)) return null;
  const scheduled = state.deletion;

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
              date: formatDate(scheduled.dueAt, i18n.language, timezone),
            },
          )}
          description={
            requester
              ? t(
                  "organizations.deletion.scheduledBy",
                  "Asked by {{name}} on {{date}}. Until then the organization works as usual.",
                  {
                    name: requester,
                    date: formatDate(
                      scheduled.requestedAt,
                      i18n.language,
                      timezone,
                    ),
                  },
                )
              : scheduled.via === "operator"
                ? t(
                    "organizations.deletion.scheduledBySupport",
                    "Scheduled by the support team on {{date}}, at an owner's request. Until then the organization works as usual.",
                    {
                      date: formatDate(
                        scheduled.requestedAt,
                        i18n.language,
                        timezone,
                      ),
                    },
                  )
                : t(
                    "organizations.deletion.scheduledByFormer",
                    "An owner who has since left the organization asked for the deletion on {{date}}. Until then the organization works as usual.",
                    {
                      date: formatDate(
                        scheduled.requestedAt,
                        i18n.language,
                        timezone,
                      ),
                    },
                  )
          }
        >
          {state.canManage && (
            <Button
              variant="secondary"
              onClick={() => cancelDeletion(scheduled.id)}
            >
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
        onDone={scheduleDone}
      />
    </SettingsSection>
  );
}

function isNotScheduled(error: { value: unknown }): boolean {
  return (
    (error.value as { code?: string } | null)?.code ===
    "organization_deletion_not_scheduled"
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
  onDone: (id: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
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
  });

  const matches = typed.trim().toLowerCase() === slug.toLowerCase();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!matches || !identity.ready || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError("");
    identity.clearFailure();
    const confirmed = typed.trim().toLowerCase();
    const attempt = keys.for(confirmed);
    try {
      const { data, error: apiError } =
        await api.api.v1.organization.deletion.post(
          { confirm: confirmed, proof: identity.body() },
          { headers: { "idempotency-key": attempt.key } },
        );
      attempt.finish(
        apiError ? isRetryableIdempotentWriteStatus(apiError.status) : false,
      );
      if (apiError && identity.refused(apiError)) {
        submittingRef.current = false;
        setSaving(false);
        return;
      }
      if (apiError || !data || !("deletion" in data)) {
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
      await onDone(data.deletion.id);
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
            form="organization-deletion"
            variant="danger"
            loading={saving}
            disabled={!matches || !identity.ready}
          >
            {t("organizations.deletion.confirm", "Schedule deletion")}
          </Button>
        </div>
      )}
    >
      <form id="organization-deletion" onSubmit={submit} className="space-y-4">
        <ExportFirst />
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
        <IdentityProofFields identity={identity} disabled={saving} />
      </form>
    </Modal>
  );
}

// NOTE: fazer-ai/projects#1597. Rendered inside the modal, whose draft is asked about before the link
// leaves (docs/unsaved-changes.md).
function ExportFirst() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const leave = useLeaveModal();
  return (
    <p className="text-sm text-text-secondary">
      {t(
        "organizations.deletion.exportFirst",
        "To keep a copy, export the organization before the date.",
      )}{" "}
      <Link
        to={EXPORT_PATH}
        className="font-medium text-accent hover:underline"
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          void leave(() => navigate(EXPORT_PATH));
        }}
      >
        {t("settings.exportImport", "Export and import")}
      </Link>
    </p>
  );
}
