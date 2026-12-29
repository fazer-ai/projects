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
  FormField,
  Input,
  Modal,
  type ModalController,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import {
  ACCOUNT_DELETION_CHANGED,
  type AccountDeletionState,
  announceAccountDeletionChanged,
} from "@/client/components/AccountDeletionBanner";
import { DataBoundary } from "@/client/components/DataBoundary";
import {
  IdentityProofFields,
  useIdentityProof,
} from "@/client/components/IdentityProof";
import { useMe } from "@/client/contexts/MeContext";
import { useRefreshInView } from "@/client/hooks/useRefreshInView";
import { api } from "@/client/lib/api";
import {
  isRetryableIdempotentWriteStatus,
  SubmissionKeys,
} from "@/client/lib/idempotency";
import { appHref, pageOrganizationSlug } from "@/client/lib/pageOrganization";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#942 (docs/deletion.md). Settings → Profile → Delete my account. The person
// schedules the deletion of their own account (typing their handle again) and cancels it. While an
// organization would be left without an owner the button is not offered and the section lists those
// organizations, each with the way to its settings; the ones where the person is alone are listed as
// going with the account.

type Organization = AccountDeletionState["blockers"][number];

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

// NOTE: every organization by its own slug, organization 1 included (an address with no slug lands
// on the organization opened last, which may be this one). Only a page with no slug at all, the
// single mode, links without one.
function organizationSettingsHref(organization: Organization): string {
  return appHref(
    "/settings/organization",
    pageOrganizationSlug() ? organization.slug : null,
  );
}

export function AccountDeletionSection({ handle }: { handle: string }) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const { showToast } = useToast();
  const scheduleModal = useModalController();
  const [cancelKeys] = useState(() => new SubmissionKeys());
  const [state, setState] = useState<AccountDeletionState | null>(null);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const [retrying, setRetrying] = useState(false);
  const [canceling, setCanceling] = useState(false);

  const requestIdRef = useRef(0);
  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.v1.me.deletion.get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("blockers" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setState(data);
    } catch {
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    }
  }, []);

  // NOTE: read again on the banner's signals, so a cancel there (or another owner taking over an
  // organization meanwhile) shows here at once.
  useRefreshInView(load, ACCOUNT_DELETION_CHANGED);
  useEffect(
    () => () => {
      requestIdRef.current++;
    },
    [],
  );

  const title = t("account.deletion.title", "Delete my account");

  // NOTE: a failed read after one that worked keeps what is on screen, and with it an open dialog:
  // the error screen is only for the first read.
  if (loadError && !state)
    return (
      <SettingsSection title={title}>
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
  if (!state) return null;
  const scheduled = state.deletion;

  const cancelDeletion = async () => {
    if (!scheduled || canceling) return;
    setCanceling(true);
    const attempt = cancelKeys.for(`cancel:${scheduled.id}`);
    try {
      const { error } = await api.api.v1.me.deletion.delete(undefined, {
        query: { id: scheduled.id },
        headers: { "idempotency-key": attempt.key },
      });
      attempt.finish(
        error ? isRetryableIdempotentWriteStatus(error.status) : false,
      );
      if (error && error.status !== 404) {
        showToast(
          apiErrorMessage(
            t,
            error,
            t(
              "account.deletion.cancelFailed",
              "Could not cancel the deletion.",
            ),
          ),
          "error",
        );
        return;
      }
      if (!error)
        showToast(
          t("account.deletion.canceled", "Deletion cancelled."),
          "success",
        );
      announceAccountDeletionChanged();
    } catch {
      attempt.finish(true);
      showToast(
        t(
          "common.networkError",
          "Could not reach the server. Check your connection and try again.",
        ),
        "error",
      );
    } finally {
      setCanceling(false);
    }
  };

  return (
    <SettingsSection
      title={title}
      description={t(
        "account.deletion.subtitle",
        "Deleting is scheduled for 30 days later, and you can cancel until then.",
      )}
    >
      {scheduled ? (
        <SettingsRow
          label={t(
            "account.deletion.scheduledLabel",
            "Deletion scheduled for {{date}}",
            { date: formatDate(scheduled.dueAt, i18n.language, timezone) },
          )}
          description={t(
            "account.deletion.scheduledDescription",
            "Asked on {{date}}. Until then your account works as usual. Signing in does not cancel the deletion.",
            {
              date: formatDate(scheduled.requestedAt, i18n.language, timezone),
            },
          )}
        >
          <Button
            variant="secondary"
            loading={canceling}
            onClick={cancelDeletion}
          >
            {t("account.deletion.cancel", "Cancel deletion")}
          </Button>
        </SettingsRow>
      ) : (
        <SettingsRow
          label={t("account.deletion.label", "Delete my account")}
          description={
            state.blockers.length > 0
              ? t(
                  "account.deletion.blocked",
                  "You are the only owner of organizations that have other people in them, or of a suspended one. For each one, make someone else an owner or schedule the organization's deletion first. A suspended organization is settled by whoever runs the instance.",
                )
              : t(
                  "account.deletion.description",
                  "Your name, e-mail, sign-in methods, photo and preferences are erased for good 30 days after you ask. What you wrote in organizations other people use stays there, signed as a deleted account.",
                )
          }
        >
          {state.blockers.length === 0 && (
            <Button variant="danger" onClick={() => scheduleModal.open()}>
              {t("account.deletion.action", "Delete my account")}
            </Button>
          )}
        </SettingsRow>
      )}
      {/* NOTE: fazer-ai/projects#943. With a request open, a blocker means the deletion waits on its date
        (the person became the only owner after asking): the list says so. */}
      {state.blockers.length > 0 && (
        <OrganizationList
          label={
            scheduled
              ? t(
                  "account.deletion.heldLabel",
                  "The deletion waits until these organizations have another owner",
                )
              : t(
                  "account.deletion.blockersLabel",
                  "Organizations that need another owner",
                )
          }
          organizations={state.blockers}
          linkLabel={t("account.deletion.openSettings", "Open settings")}
        />
      )}
      {state.goesWith.length > 0 && (
        <OrganizationList
          label={t(
            "account.deletion.goesWithLabel",
            "Organizations deleted with your account, since you are the only person in them",
          )}
          organizations={state.goesWith}
        />
      )}
      <ScheduleAccountDeletionModal
        modal={scheduleModal}
        handle={handle}
        goesWith={state.goesWith}
        onDone={async () => {
          await load();
          announceAccountDeletionChanged();
        }}
      />
    </SettingsSection>
  );
}

function OrganizationList({
  label,
  organizations,
  linkLabel,
}: {
  label: string;
  organizations: Organization[];
  linkLabel?: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2 px-4 py-3.5">
      <p className="text-sm font-medium text-text-primary">{label}</p>
      <ul className="space-y-1">
        {organizations.map((organization) => (
          <li
            key={organization.id}
            className="flex items-center justify-between gap-2 text-sm text-text-secondary"
          >
            <span className="min-w-0 truncate">{organization.name}</span>
            {/* NOTE: fazer-ai/projects#887. A suspended organization's settings are closed to its
              members, so the row says who settles it instead of linking there. */}
            {linkLabel && organization.suspended ? (
              <span className="shrink-0">
                {t("account.deletion.suspended", "Suspended: contact support")}
              </span>
            ) : (
              linkLabel && (
                <a
                  href={organizationSettingsHref(organization)}
                  className="shrink-0 font-medium text-accent hover:underline"
                >
                  {linkLabel}
                </a>
              )
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ScheduleAccountDeletionModal({
  modal,
  handle,
  goesWith,
  onDone,
}: {
  modal: ModalController;
  handle: string;
  goesWith: Organization[];
  onDone: () => Promise<void>;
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
      const { error: apiError } = await api.api.v1.me.deletion.post(
        { confirm: confirmed, goesWith: ids, proof: identity.body() },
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
      description={t(
        "account.deletion.modalDescription",
        "In 30 days your account is deleted for good. Until then it works as usual, and you can cancel in your profile settings or from the notice on every page.",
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
