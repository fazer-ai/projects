import { ShieldAlert, TriangleAlert } from "lucide-react";
import {
  type FormEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ConnectWithKeySteps } from "@/client/components/api-keys/ConnectWithKeySteps";
import { Button } from "@/client/components/Button";
import { CopyField } from "@/client/components/CopyField";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import { Modal, type ModalController } from "@/client/components/Modal";
import { Select } from "@/client/components/Select";
import { SwitchField } from "@/client/components/SwitchField";
import { generateId } from "@/client/lib/utils";
import { ADMIN_KEY_DEFAULT_TTL_MS } from "@/shared/api-key-expiry";
import type { ApiKeyScope } from "@/shared/api-key-token";
import { API_KEY_NAME_MAX_LENGTH } from "@/shared/text-limits";

export interface ApiKeyCreateInput {
  name: string;
  scopes: ApiKeyScope[];
  expiresAt?: string;
  instanceOperator?: boolean;
}

export interface CreatedApiKey {
  id: string;
  prefix: string;
  token: string;
}

// NOTE: `retryable` says whether the request may have gone unanswered rather than been refused (a
// network failure or a 5xx). A retryable failure keeps the same body and Idempotency-Key for the
// next attempt, so a key the server did mint is replayed instead of minted twice; a refusal (4xx)
// is final, and the next attempt is a new request.
export type ApiKeyCreateResult =
  | { ok: true; key: CreatedApiKey }
  | { ok: false; message: string; retryable: boolean };

interface ApiKeyCreateModalProps {
  modal: ModalController<void>;
  title: string;
  description?: string;
  // NOTE: the scopes this person may grant, in display order. The server refuses anything beyond
  // the minter's own (403), so offering it would only produce that error.
  scopes: readonly ApiKeyScope[];
  onCreate: (
    input: ApiKeyCreateInput,
    idempotencyKey: string,
  ) => Promise<ApiKeyCreateResult>;
  onCreated?: (key: CreatedApiKey) => void;
  // NOTE: when set, the token screen also shows how to connect Claude Code to this origin. The
  // commands reference PROJECTS_TOKEN and never carry the token (fazer-ai/projects#181).
  mcpOrigin?: string;
  // NOTE: fazer-ai/projects#887. The person is the instance operator: an `admin` key may be minted for
  // the operator's MCP tools, on purpose, with its own switch (no other key reaches them).
  operator?: boolean;
}

const HOUR_MS = 60 * 60 * 1000;
// NOTE: presets in hours. An `admin` key always expires, 7 days at most, and starts at 24 hours
// (fazer-ai/projects#80); the server refuses anything else with a 422, so the form never offers it.
const EXPIRY_PRESETS = ["never", "168", "720", "2160", "8760"] as const;
const ADMIN_EXPIRY_PRESETS = ["24", "72", "168"] as const;
type ExpiryPreset =
  | (typeof EXPIRY_PRESETS)[number]
  | (typeof ADMIN_EXPIRY_PRESETS)[number];
const DEFAULT_EXPIRY: ExpiryPreset = "never";
const DEFAULT_ADMIN_EXPIRY: ExpiryPreset = String(
  ADMIN_KEY_DEFAULT_TTL_MS / HOUR_MS,
) as ExpiryPreset;

interface Attempt {
  signature: string;
  input: ApiKeyCreateInput;
  idempotencyKey: string;
}

const defaultScopes = (scopes: readonly ApiKeyScope[]) =>
  scopes.filter((scope) => scope !== "admin");

// The "new key" flow for one of a person's agents (Settings, Agents): a form, then the token, shown
// exactly once. Closing the modal is the end of the token: nothing outside this
// component ever holds it, and the next open starts a new key.
export function ApiKeyCreateModal({
  modal,
  title,
  description,
  scopes,
  onCreate,
  onCreated,
  mcpOrigin,
  operator = false,
}: ApiKeyCreateModalProps) {
  const { t } = useTranslation();
  const formId = useId();
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<ApiKeyScope[]>(() =>
    defaultScopes(scopes),
  );
  const [expiry, setExpiry] = useState<ExpiryPreset>(DEFAULT_EXPIRY);
  const [forOperator, setForOperator] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const attemptRef = useRef<Attempt | null>(null);
  // NOTE: bumped on EVERY open/close transition, not just opening, so a `handleSubmit` already
  // awaiting `onCreate` when the session ends belongs to nobody by the time it resolves. Two ways a
  // session can end out from under it: the browser's Back button can still discard this modal
  // mid-submit despite `closeDisabled` (Modal's own back-guard, not this one, is what closes that
  // gap; docs/modals.md's "drop stale responses with a session token"), and the same modal instance
  // is reused across "New key" targets (a different agent, on the admin page), so reopening it for
  // someone else while a request for the PREVIOUS target is still in flight must not let that
  // request's eventual token screen or `onCreated` land on the session now on screen.
  const sessionRef = useRef(0);

  // NOTE: reset during the render that OPENS the modal, not from an effect (the same move Modal.tsx
  // makes for its open order). The previous session's token is still in state when the modal
  // reopens, and any effect, layout or passive, runs after that render has been committed, so the
  // old token would reach the DOM before being cleared. A state update made during render is
  // discarded and redone before anything commits. Not on close either: the content stays mounted
  // through the exit animation and would flash back to the form.
  const [wasOpen, setWasOpen] = useState(modal.isOpen);
  if (modal.isOpen !== wasOpen) {
    setWasOpen(modal.isOpen);
    sessionRef.current += 1;
    if (modal.isOpen) {
      setName("");
      setSelected(defaultScopes(scopes));
      setExpiry(DEFAULT_EXPIRY);
      setForOperator(false);
      setSubmitting(false);
      setError(null);
      setCreated(null);
    }
  }
  // NOTE: the pending request belongs to the session that made it. A ref is not reset during
  // render, and nothing on screen depends on it.
  useLayoutEffect(() => {
    if (modal.isOpen) attemptRef.current = null;
  }, [modal.isOpen]);

  const trimmedName = name.trim();
  const canSubmit =
    trimmedName.length > 0 && selected.length > 0 && !submitting;
  const isDirty =
    created === null &&
    (trimmedName !== "" ||
      expiry !== DEFAULT_EXPIRY ||
      forOperator ||
      selected.join() !== defaultScopes(scopes).join());

  const isAdminKey = selected.includes("admin");
  const operatorKey = operator && isAdminKey && forOperator;
  const presets: readonly ExpiryPreset[] = isAdminKey
    ? ADMIN_EXPIRY_PRESETS
    : EXPIRY_PRESETS;

  const toggleScope = (scope: ApiKeyScope, on: boolean) => {
    setSelected((current) =>
      scopes.filter((s) => (s === scope ? on : current.includes(s))),
    );
    // NOTE: turning `admin` on moves the expiry to the admin default (24 hours) unless it is already
    // one of the admin presets; turning it off goes back to the ordinary default.
    if (scope === "admin") {
      setExpiry((current) =>
        on
          ? (ADMIN_EXPIRY_PRESETS as readonly string[]).includes(current)
            ? current
            : DEFAULT_ADMIN_EXPIRY
          : DEFAULT_EXPIRY,
      );
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const session = sessionRef.current;
    const signature = JSON.stringify([
      trimmedName,
      selected,
      expiry,
      operatorKey,
    ]);
    let attempt = attemptRef.current;
    if (!attempt || attempt.signature !== signature) {
      const input: ApiKeyCreateInput = { name: trimmedName, scopes: selected };
      if (operatorKey) input.instanceOperator = true;
      if (expiry !== "never") {
        input.expiresAt = new Date(
          Date.now() + Number(expiry) * HOUR_MS,
        ).toISOString();
      }
      attempt = { signature, input, idempotencyKey: generateId() };
      attemptRef.current = attempt;
    }

    setSubmitting(true);
    setError(null);
    let result: ApiKeyCreateResult;
    try {
      result = await onCreate(attempt.input, attempt.idempotencyKey);
    } catch {
      result = {
        ok: false,
        message: t("apiKeys.createFailed", "Could not create the key."),
        retryable: true,
      };
    }
    // NOTE: the session that made this request is gone (the modal closed, or reopened for a
    // different target) by the time it resolved. Touch nothing from here: not `submitting`, whose
    // own session already reset it, and especially not the token screen or `onCreated`, which would
    // otherwise show or record this token against whatever the page is showing now.
    if (session !== sessionRef.current) return;
    setSubmitting(false);
    if (result.ok) {
      attemptRef.current = null;
      setCreated(result.key);
      onCreated?.(result.key);
      return;
    }
    if (!result.retryable) attemptRef.current = null;
    setError(result.message);
  };

  // t('apiKeys.scopeRead', 'read: see tasks, projects and people')
  // t('apiKeys.scopeWrite', 'write: create and change them')
  // t('apiKeys.scopeAdmin', 'admin: act as an administrator (see and change everything)')
  const scopeLabel = (scope: ApiKeyScope) =>
    scope === "read"
      ? t("apiKeys.scopeRead", "read: see tasks, projects and people")
      : scope === "write"
        ? t("apiKeys.scopeWrite", "write: create and change them")
        : t(
            "apiKeys.scopeAdmin",
            "admin: act as an administrator (see and change everything)",
          );

  const expiryLabel = (preset: ExpiryPreset) => {
    switch (preset) {
      case "never":
        return t("apiKeys.expiryNever", "No expiration");
      case "24":
        return t("apiKeys.expiry24h", "24 hours");
      case "72":
        return t("apiKeys.expiry3", "3 days");
      case "168":
        return t("apiKeys.expiry7", "7 days");
      case "720":
        return t("apiKeys.expiry30", "30 days");
      case "2160":
        return t("apiKeys.expiry90", "90 days");
      case "8760":
        return t("apiKeys.expiry365", "1 year");
    }
  };

  return (
    <Modal
      modal={modal}
      title={title}
      description={created ? undefined : description}
      unsavedChanges={isDirty}
      // NOTE: while the request runs the key may already exist; closing now would lose the only
      // response that carries its token.
      closeDisabled={submitting}
      // NOTE: once the token is on screen a stray click on the backdrop would throw it away for
      // good. Esc, the X and Done still close.
      closeOnOutsideClick={created === null}
      footer={({ requestClose }) =>
        created ? (
          <div className="flex justify-end">
            <Button size="sm" onClick={() => modal.close()}>
              {t("common.done", "Done")}
            </Button>
          </div>
        ) : (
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
              {t("apiKeys.create", "Create key")}
            </Button>
          </div>
        )
      }
    >
      {created ? (
        <div className="flex flex-col gap-4">
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2 text-sm text-text-primary"
          >
            <TriangleAlert
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 shrink-0 text-warning"
            />
            <span>
              {t(
                "apiKeys.tokenOnce",
                "Copy the token now. It will not be shown again.",
              )}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-text-secondary">
              {t("apiKeys.token", "Token")}
            </span>
            <CopyField
              value={created.token}
              copyLabel={t("apiKeys.copyToken", "Copy token")}
            />
          </div>
          {mcpOrigin && (
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-text-secondary">
                {t("apiKeys.connectWithKey", "Connect Claude Code or Codex")}
              </span>
              <ConnectWithKeySteps origin={mcpOrigin} freshKey />
            </div>
          )}
        </div>
      ) : (
        <form
          id={formId}
          onSubmit={handleSubmit}
          className="flex flex-col gap-4"
          noValidate
        >
          <FormField label={t("apiKeys.name", "Name")} required>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={API_KEY_NAME_MAX_LENGTH}
              placeholder={t("apiKeys.namePlaceholder", "e.g. laptop")}
              autoComplete="off"
              disabled={submitting}
            />
          </FormField>
          <FormField label={t("apiKeys.scopes", "Scopes")} group>
            <div className="flex flex-col gap-2">
              {scopes.map((scope) => (
                <SwitchField
                  key={scope}
                  checked={selected.includes(scope)}
                  onCheckedChange={(on) => toggleScope(scope, on)}
                  label={scopeLabel(scope)}
                  disabled={submitting}
                />
              ))}
            </div>
          </FormField>
          <FormField label={t("apiKeys.expiresAt", "Expiration")}>
            <Select
              value={expiry}
              onChange={(e) => setExpiry(e.target.value as ExpiryPreset)}
              disabled={submitting}
            >
              {presets.map((preset) => (
                <option key={preset} value={preset}>
                  {expiryLabel(preset)}
                </option>
              ))}
            </Select>
          </FormField>
          {isAdminKey && (
            <div
              role="note"
              className="flex items-start gap-2 rounded-lg bg-warning-soft px-3 py-2 text-sm text-text-primary"
            >
              <ShieldAlert
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-warning"
              />
              <span>
                {t(
                  "apiKeys.adminWarning",
                  "An admin key acts with your administrator powers, so it always expires (7 days at most) and every action taken with it is recorded with the key. It stops working the moment you stop being an admin.",
                )}
              </span>
            </div>
          )}
          {operator && isAdminKey && (
            <SwitchField
              checked={forOperator}
              onCheckedChange={setForOperator}
              label={t(
                "apiKeys.instanceOperatorLabel",
                "Instance operator tools: organizations and accounts waiting for verification, through MCP",
              )}
              disabled={submitting}
            />
          )}
          {operator && isAdminKey && forOperator && (
            <p className="text-sm text-text-secondary">
              {t(
                "apiKeys.instanceOperatorReach",
                "This key reaches every organization of the instance, not only this one: it lists them with their internal suspension reasons and can suspend and reactivate any of them. It also lists the addresses of the accounts waiting for verification and can verify or refuse them.",
              )}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm text-error">
              {error}
            </p>
          )}
        </form>
      )}
    </Modal>
  );
}
