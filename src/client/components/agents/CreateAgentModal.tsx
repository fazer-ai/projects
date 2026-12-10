import {
  type FormEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import { Modal, type ModalController } from "@/client/components/Modal";
import { TimezoneSelect } from "@/client/components/TimezoneSelect";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { isRetryableIdempotentWriteStatus } from "@/client/lib/idempotency";
import { organizationHeaders } from "@/client/lib/pageOrganization";
import { apiErrorMessage, generateId } from "@/client/lib/utils";
import {
  DEFAULT_TIMEZONE,
  HANDLE_RE,
  NAME_MAX_LENGTH,
  normalizeHandle,
} from "@/shared/handles";

// NOTE: A new agent for the person signed in (Settings, Agents). It is theirs: it sees what they
// see, and only they manage it and its keys.
interface AgentForm {
  handle: string;
  name: string;
  timezone: string;
}

const EMPTY_AGENT_FORM: AgentForm = {
  handle: "",
  name: "",
  timezone: DEFAULT_TIMEZONE,
};

export function CreateAgentModal({
  modal,
  onCreated,
  organization,
  organizationId,
}: {
  modal: ModalController<void>;
  onCreated: (agent: { id: string; handle: string }) => void;
  // NOTE: fazer-ai/projects#651. The organization to create it in when the page has none in its
  // address: the OAuth consent screen, whose organization is the one its `org` names. Without it the
  // request goes out with the page's, and a page with no slug means organization 1.
  organization?: string;
  // NOTE: fazer-ai/projects#851. The id of the organization the screen shows, pinned with its slug.
  organizationId?: string;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const formId = useId();
  const [form, setForm] = useState<AgentForm>(EMPTY_AGENT_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [handleServerError, setHandleServerError] = useState<string | null>(
    null,
  );
  const [formError, setFormError] = useState<string | null>(null);
  // NOTE: one Idempotency-Key per distinct request. A retry after an unanswered attempt reuses it,
  // so an agent the server did create comes back as a replayed 201 instead of a 409 against the
  // caller's own handle; any answer that is not a 5xx ends it.
  const attemptRef = useRef<{ signature: string; key: string } | null>(null);

  useLayoutEffect(() => {
    if (!modal.isOpen) return;
    setForm(EMPTY_AGENT_FORM);
    setSubmitting(false);
    setHandleServerError(null);
    setFormError(null);
    attemptRef.current = null;
  }, [modal.isOpen]);

  const handle = normalizeHandle(form.handle);
  const name = form.name.trim();
  const handleFormatError =
    handle !== "" && !HANDLE_RE.test(handle)
      ? t(
          "profile.handleFormat",
          "2 to 32 characters: lowercase letters, digits, dots, hyphens and underscores, starting with a letter or digit.",
        )
      : null;
  const canSubmit =
    handle !== "" && name !== "" && !handleFormatError && !submitting;
  const isDirty =
    form.handle !== "" ||
    form.name !== "" ||
    form.timezone !== EMPTY_AGENT_FORM.timezone;

  const update = (patch: Partial<AgentForm>) => {
    setForm((current) => ({ ...current, ...patch }));
    if (patch.handle !== undefined) setHandleServerError(null);
    setFormError(null);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const body = { handle, name, timezone: form.timezone };
    const signature = JSON.stringify(body);
    if (attemptRef.current?.signature !== signature) {
      attemptRef.current = { signature, key: generateId() };
    }
    setSubmitting(true);
    setFormError(null);
    // NOTE: on success `submitting` stays set through the exit animation (the modal is still
    // clickable for it, see docs/modals.md); the next open resets it.
    let created = false;
    try {
      const { data, error } = await api.api.v1.agents.post(body, {
        headers: {
          "idempotency-key": attemptRef.current.key,
          ...(organization
            ? organizationHeaders(organization, organizationId)
            : {}),
        },
      });
      if (data && "id" in data) {
        created = true;
        attemptRef.current = null;
        showToast(
          t("agents.created", "Agent @{{handle}} created", {
            handle: data.handle,
          }),
          "success",
        );
        modal.close();
        onCreated(data);
        return;
      }
      const status = error?.status ?? 0;
      // NOTE: a 409 here is `errors.idempotencyKeyInFlight` (a concurrent or earlier attempt under
      // this same key is still completing) just as often as it is the domain refusal below (the
      // handle really is taken), and the two are indistinguishable by status code alone. Keeping
      // the key on EITHER is correct: an in-flight conflict resolves once the original request
      // finishes, and a domain refusal is deterministic on the body, so a fresh key would only
      // throw away the chance to recover the original response. Discarding it here is what made a
      // caller who legitimately created the agent on their first (unanswered) attempt keep hearing
      // "handle already taken" forever, from their OWN second attempt racing the first under a new
      // key. See `isRetryableIdempotentWriteStatus`.
      if (!isRetryableIdempotentWriteStatus(status)) attemptRef.current = null;
      if (status === 409) {
        setHandleServerError(
          apiErrorMessage(
            t,
            error,
            t("profile.handleTaken", "This handle is already taken."),
          ),
        );
        return;
      }
      setFormError(
        apiErrorMessage(
          t,
          error,
          t("agents.createFailed", "Could not create the agent."),
        ),
      );
    } catch {
      // NOTE: Eden rejects instead of resolving `{ error }` for a request that never reached the
      // server or came back with a body it could not parse. The key stays: a rejection means we
      // cannot tell whether the server actually received and processed this attempt, so a retry
      // under the SAME key is what recovers it if it did (see the 409 handling above).
      setFormError(t("agents.createFailed", "Could not create the agent."));
    } finally {
      if (!created) setSubmitting(false);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("agents.newTitle", "New agent")}
      // NOTE: review found this ANDing `!submitting` into the guard, which docs/unsaved-changes.md
      // already says to exclude ("saving" is one of the flags it explicitly names). Clearing the
      // guard here does not just skip the confirm dialog, it drops `guardActive` inside Modal.tsx
      // to false, which unregisters BOTH the Back-button blocker and the unload prompt entirely
      // while submitting, the same class of bug fixed for Modal.tsx itself: a real Back press
      // during creation fell through to actual navigation instead of doing nothing. `closeDisabled`
      // is what exists to suppress dismissal while an action runs; `unsavedChanges` only has to say
      // whether the form has unsaved input, same as ApiKeyCreateModal already does.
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
            {t("agents.create", "Create agent")}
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
        <FormField
          label={t("agents.handle", "Handle")}
          error={handleFormatError ?? handleServerError}
          helperText={t(
            "agents.handleHelp",
            "How people mention it, e.g. @ops-bot. It cannot be changed later.",
          )}
          required
        >
          <Input
            value={form.handle}
            onChange={(e) => update({ handle: e.target.value })}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="ops-bot"
            disabled={submitting}
          />
        </FormField>
        <FormField label={t("common.name", "Name")} required>
          <Input
            value={form.name}
            onChange={(e) => update({ name: e.target.value })}
            maxLength={NAME_MAX_LENGTH}
            autoComplete="off"
            disabled={submitting}
          />
        </FormField>
        <FormField
          label={t("profile.timezone", "Timezone")}
          helperText={t(
            "agents.timezoneHelp",
            "What “today” means for this agent.",
          )}
        >
          <TimezoneSelect
            value={form.timezone}
            onChange={(timezone) => update({ timezone })}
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
