import type { TFunction } from "i18next";
import { Mail, Plus, Send, Ticket, Trash2, Webhook } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate } from "react-router";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  FormField,
  Input,
  Modal,
  type ModalController,
  Select,
  Switch,
  Textarea,
  useModal,
  useModalController,
  useOnModalOpen,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { settled } from "@/client/lib/settled";
import { apiErrorMessage } from "@/client/lib/utils";

// NOTE: where reports go besides the admin inbox (#508, docs/bug-reports.md). Email and webhook
// destinations get every new report; a tracker destination only creates an issue an admin writes
// from a report in the inbox. Configured here, as the house rule asks: a setting ships with its screen.

// NOTE: derived from the treaty, never declared by hand (docs/eden-treaty.md).
export type Destination = NonNullable<
  Awaited<
    ReturnType<(typeof api.api.admin)["bug-report-destinations"]["get"]>
  >["data"]
>["destinations"][number];
export type DestinationKind = Destination["kind"];

// NOTE: `null` opens the form to add one.
type EditPayload = Destination | null;

// NOTE: Codex r3 on #1015. The secret a create or a rotation answers stays in the editor that showed
// it: the list keeps the destination without it, as it reads from the server (#528), so editing it
// later offers "Show secret" and reads the current one instead of a copy another operator may have
// rotated since.
function withoutSecret(destination: Destination): Destination {
  if (!destination.webhook || !("secret" in destination.webhook))
    return destination;
  const { secret: _secret, ...webhook } = destination.webhook;
  return { ...destination, webhook } as Destination;
}

const KIND_ICON = { email: Mail, webhook: Webhook, tracker: Ticket };

// NOTE: fazer-ai/projects#654. A refusal's words go through `apiErrorMessage`, which decides whether
// the server's text is fit to show (error-message-fence).
function errorOf(t: TFunction, error: unknown, fallback: string): string {
  return apiErrorMessage(
    t,
    error as { status?: unknown; value?: unknown } | null,
    fallback,
  );
}

export function AdminBugReportDestinationsPage() {
  const { t } = useTranslation();
  const { bugReportsEnabled } = useAuth();
  const { showToast } = useToast();
  const [destinations, setDestinationsState] = useState<Destination[]>([]);
  // NOTE: counts the changes made on this page; a read that left before one of them answers with the
  // list as it was, so it is read again instead of replacing what the change put on screen (#533).
  const changes = useRef(0);
  const setDestinations = useCallback(
    (next: (list: Destination[]) => Destination[]) => {
      changes.current += 1;
      setDestinationsState(next);
    },
    [],
  );
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const edit = useModalController<EditPayload>();
  const confirm = useModalController<ConfirmPayload>();

  const load = useCallback(async () => {
    setLoading(true);
    for (;;) {
      const before = changes.current;
      try {
        const { data, error } =
          await api.api.admin["bug-report-destinations"].get();
        if (changes.current !== before) continue;
        if (error || !data) {
          setFailed(true);
          break;
        }
        setFailed(false);
        setDestinationsState(data.destinations);
      } catch {
        if (changes.current !== before) continue;
        setFailed(true);
      }
      break;
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (bugReportsEnabled) void load();
  }, [load, bugReportsEnabled]);

  // NOTE: one test at a time per destination: a slow receiver must not get a second test email or
  // event because Test was clicked again while the first was in flight.
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  const testingRef = useRef(new Set<string>());

  if (!bugReportsEnabled) return <Navigate to="/admin" replace />;

  const toggle = async (destination: Destination, enabled: boolean) => {
    const { data, error } = await settled(
      api.api.admin["bug-report-destinations"]({
        id: destination.id,
      }).patch({ enabled }),
    );
    if (error || !data || !("destination" in data)) {
      showToast(
        errorOf(
          t,
          error,
          t("bugReportDestinations.saveFailed", "Could not save."),
        ),
        "error",
      );
      return;
    }
    setDestinations((list) =>
      list.map((d) => (d.id === destination.id ? data.destination : d)),
    );
  };

  const test = async (destination: Destination) => {
    if (testingRef.current.has(destination.id)) return;
    testingRef.current.add(destination.id);
    setTesting(new Set(testingRef.current));
    try {
      await runTest(destination);
    } finally {
      testingRef.current.delete(destination.id);
      setTesting(new Set(testingRef.current));
    }
  };
  const runTest = async (destination: Destination) => {
    const { data, error } = await settled(
      api.api.admin["bug-report-destinations"]({
        id: destination.id,
      }).test.post(),
    );
    if (!data || !("ok" in data)) {
      // NOTE: the test could not run at all (the destination is gone, the server is down).
      const reason = errorOf(
        t,
        error,
        t("bugReportDestinations.testUnavailable", "The test did not run."),
      );
      showToast(
        t("bugReportDestinations.testFailed", "The test failed."),
        "error",
        { id: `destination-test-${destination.id}`, description: reason },
      );
      return;
    }
    // NOTE: worded here, not in the server's English `detail` (#524), when the answer carries the facts.
    const okText =
      data.sent !== undefined
        ? t(
            "bugReportDestinations.testSent",
            "Test sent to {{count}} addresses",
            {
              count: data.sent,
            },
          )
        : data.public !== undefined
          ? data.public
            ? t(
                "bugReportDestinations.testRepoPublic",
                "Tracker reached: the repository is public",
              )
            : t(
                "bugReportDestinations.testRepoPrivate",
                "Tracker reached: the repository is private",
              )
          : t("bugReportDestinations.testOk", "Test sent: {{detail}}", {
              detail: data.detail,
            });
    showToast(
      data.ok
        ? okText
        : t("bugReportDestinations.testFailed", "The test failed."),
      data.ok ? "success" : "error",
      {
        id: `destination-test-${destination.id}`,
        description: data.ok ? undefined : data.detail,
      },
    );
  };

  const askDelete = (destination: Destination) =>
    confirm.open({
      title: t("bugReportDestinations.deleteTitle", "Delete {{name}}?", {
        name: destination.name,
      }),
      message: t(
        "bugReportDestinations.deleteMessage",
        "New reports stop going there. Reports already sent stay where they went.",
      ),
      confirmLabel: t("bugReportDestinations.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        const { error } = await settled(
          api.api.admin["bug-report-destinations"]({
            id: destination.id,
          }).delete(),
        );
        if (error) {
          // NOTE: ConfirmDialog only re-enables its buttons on a throw; the reason is ours to show.
          showToast(
            errorOf(
              t,
              error,
              t("bugReportDestinations.deleteFailed", "Could not delete."),
            ),
            "error",
          );
          throw new Error("delete failed");
        }
        setDestinations((list) => list.filter((d) => d.id !== destination.id));
      },
    });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        {/* NOTE: `basis` is the least width the text accepts beside the button, which goes under it on
            a phone instead of squeezing it (fazer-ai/projects#1417). A row below has a badge short
            enough to still fit beside its text, so on a phone the text takes the whole line. */}
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
          <h2 className="text-lg font-semibold text-text-primary">
            {t("bugReportDestinations.title", "Report destinations")}
          </h2>
          <p className="text-sm text-text-muted">
            {t(
              "bugReportDestinations.subtitle",
              "Reports always land in the Admin. Email and webhook destinations also get every new report. A tracker only gets the issue you write from a report and approve.",
            )}
          </p>
        </div>
        <Button onClick={() => edit.open(null)}>
          <Plus aria-hidden="true" />
          {t("bugReportDestinations.add", "Add destination")}
        </Button>
      </div>

      <DataBoundary
        loading={loading && destinations.length === 0}
        error={failed}
        onRetry={() => void load()}
        isEmpty={!loading && destinations.length === 0}
        empty={
          <EmptyState
            icon={Send}
            title={t("bugReportDestinations.empty", "No destinations")}
            description={t(
              "bugReportDestinations.emptyHint",
              "Reports stay in the Admin only. Add an email list, a webhook or a tracker.",
            )}
          />
        }
      >
        <ul className="flex flex-col gap-2">
          {destinations.map((destination) => {
            const Icon = KIND_ICON[destination.kind];
            return (
              <li key={destination.id}>
                <Card className="flex flex-wrap items-center gap-3 p-4">
                  <div className="flex min-w-0 flex-1 basis-full gap-3 sm:basis-56">
                    <span className="flex h-lh shrink-0 items-center text-text-muted">
                      <Icon className="size-5" aria-hidden="true" />
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="font-medium wrap-anywhere text-text-primary">
                        {destination.name}
                      </span>
                      <span className="truncate text-xs text-text-muted">
                        <DestinationSummary destination={destination} />
                      </span>
                    </div>
                  </div>
                  <Badge variant="secondary">
                    <KindLabel kind={destination.kind} />
                  </Badge>
                  <Switch
                    checked={destination.enabled}
                    onCheckedChange={(on) => void toggle(destination, on)}
                    aria-label={t(
                      "bugReportDestinations.enabledLabel",
                      "{{name}} on",
                      { name: destination.name },
                    )}
                  />
                  <div className="flex gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void test(destination)}
                      loading={testing.has(destination.id)}
                    >
                      {t("bugReportDestinations.test", "Test")}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => edit.open(destination)}
                    >
                      {t("bugReportDestinations.edit", "Edit")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={t(
                        "bugReportDestinations.deleteLabel",
                        "Delete {{name}}",
                        { name: destination.name },
                      )}
                      onClick={() => askDelete(destination)}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                </Card>
              </li>
            );
          })}
        </ul>
      </DataBoundary>

      <DestinationModal
        modal={edit}
        onSaved={(saved) =>
          setDestinations((list) =>
            list.some((d) => d.id === saved.id)
              ? list.map((d) => (d.id === saved.id ? saved : d))
              : [...list, saved],
          )
        }
      />
      <ConfirmDialog modal={confirm} />
    </div>
  );
}

// t('bugReportDestinations.kind.email', 'Email')
// t('bugReportDestinations.kind.webhook', 'Webhook')
// t('bugReportDestinations.kind.tracker', 'Tracker')
function KindLabel({ kind }: { kind: DestinationKind }) {
  const { t } = useTranslation();
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above KindLabel
  return <>{t(`bugReportDestinations.kind.${kind}`)}</>;
}

function DestinationSummary({ destination }: { destination: Destination }) {
  if (destination.email) return <>{destination.email.addresses.join(", ")}</>;
  if (destination.webhook) return <>{destination.webhook.url}</>;
  if (destination.tracker) {
    return (
      <>
        {destination.tracker.provider} · {destination.tracker.repo}
      </>
    );
  }
  return null;
}

function DestinationModal({
  modal,
  onSaved,
}: {
  modal: ModalController<EditPayload>;
  onSaved: (destination: Destination) => void;
}) {
  const { t } = useTranslation();
  // NOTE: a save in flight keeps the modal open (docs/modals.md, async flows): its answer belongs to
  // this session, and a dismissal now would let it land on another destination's editor.
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      modal={modal}
      closeDisabled={busy}
      title={
        modal.payload
          ? t("bugReportDestinations.editTitle", "Edit destination")
          : t("bugReportDestinations.addTitle", "Add destination")
      }
      description={t(
        "bugReportDestinations.formDescription",
        "Where reports go besides the Admin.",
      )}
    >
      <DestinationForm onSaved={onSaved} onBusy={setBusy} />
    </Modal>
  );
}

function DestinationForm({
  onSaved,
  onBusy,
}: {
  onSaved: (destination: Destination) => void;
  onBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const modal = useModal<EditPayload>();
  const [kind, setKind] = useState<DestinationKind>("email");
  const [name, setName] = useState("");
  const [addresses, setAddresses] = useState("");
  const [url, setUrl] = useState("");
  const [provider, setProvider] = useState<"forgejo" | "github">("forgejo");
  const [apiUrl, setApiUrl] = useState("");
  const [repo, setRepo] = useState("");
  const [token, setToken] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  // NOTE: a destination created in this session (a new webhook stays open to show its secret): the
  // next Save updates it instead of creating a second one.
  const [created, setCreated] = useState<Destination | null>(null);
  const existing = modal.payload ?? created;
  const session = useRef(0);

  useOnModalOpen(modal, () => {
    session.current += 1;
    setCreated(null);
    const d = modal.payload;
    setKind(d?.kind ?? "email");
    setName(d?.name ?? "");
    setAddresses(d?.email?.addresses.join("\n") ?? "");
    setUrl(d?.webhook?.url ?? "");
    setSecret(d?.webhook?.secret ?? null);
    setProvider(d?.tracker?.provider ?? "forgejo");
    setApiUrl(d?.tracker?.apiUrl ?? "");
    setRepo(d?.tracker?.repo ?? "");
    setToken("");
    setError(null);
    setSaving(false);
    setRevealing(false);
    setDirty(false);
  });
  useUnsavedChanges(dirty);

  const change =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      setDirty(true);
    };

  // NOTE: the list never carries the secret (#528); it is read here when the admin asks, which also
  // covers a webhook created or rotated over MCP. A rotation started while a read is in flight makes
  // that read's secret the old one, so the read is dropped and the rotation's answer stays on screen.
  const secretReads = useRef(0);
  const reveal = async (id: string) => {
    const opened = session.current;
    const read = ++secretReads.current;
    setRevealing(true);
    setError(null);
    const { data, error: failure } = await settled(
      api.api.admin["bug-report-destinations"]({ id }).secret.get(),
    );
    if (opened !== session.current || read !== secretReads.current) return;
    setRevealing(false);
    if (!data || !("secret" in data)) {
      setError(
        errorOf(
          t,
          failure,
          t("bugReportDestinations.secretFailed", "Could not read the secret."),
        ),
      );
      return;
    }
    setSecret(data.secret);
  };

  const save = async (rotateSecret = false) => {
    const mine = session.current;
    if (rotateSecret) {
      secretReads.current += 1;
      setRevealing(false);
    }
    setSaving(true);
    onBusy(true);
    setError(null);
    const fields = {
      name,
      ...(kind === "email"
        ? {
            addresses: addresses
              .split(/[\s,;]+/)
              .map((a) => a.trim())
              .filter(Boolean),
          }
        : {}),
      ...(kind === "webhook"
        ? { url, ...(rotateSecret ? { rotateSecret } : {}) }
        : {}),
      ...(kind === "tracker"
        ? { provider, apiUrl, repo, ...(token ? { token } : {}) }
        : {}),
    };
    try {
      const { data, error: failure } = existing
        ? await settled(
            api.api.admin["bug-report-destinations"]({
              id: existing.id,
            }).patch(fields),
          )
        : await settled(
            api.api.admin["bug-report-destinations"].post({
              kind,
              ...fields,
            }),
          );
      if (mine !== session.current) {
        // NOTE: the list still learns what was saved; the editor on screen is another session's.
        if (data && "destination" in data)
          onSaved(withoutSecret(data.destination));
        return;
      }
      if (!data || !("destination" in data)) {
        setError(
          errorOf(
            t,
            failure,
            t("bugReportDestinations.saveFailed", "Could not save."),
          ),
        );
        return;
      }
      const saved = data.destination;
      onSaved(withoutSecret(saved));
      setDirty(false);
      if (!existing) setCreated(saved);
      if (saved.kind === "webhook" && (!existing || rotateSecret)) {
        // NOTE: stays open on a new or rotated secret, so the admin copies it to the receiver.
        setSecret(saved.webhook?.secret ?? null);
        return;
      }
      modal.close();
    } finally {
      onBusy(false);
      if (mine === session.current) setSaving(false);
    }
  };

  return (
    <fieldset disabled={saving} className="flex min-w-0 flex-col gap-4">
      {!existing && (
        <FormField label={t("bugReportDestinations.kindLabel", "Kind")}>
          <Select
            value={kind}
            onChange={(e) => change(setKind)(e.target.value as DestinationKind)}
          >
            <option value="email">
              {t("bugReportDestinations.kind.email", "Email")}
            </option>
            <option value="webhook">
              {t("bugReportDestinations.kind.webhook", "Webhook")}
            </option>
            <option value="tracker">
              {t("bugReportDestinations.kind.tracker", "Tracker")}
            </option>
          </Select>
        </FormField>
      )}
      <FormField label={t("bugReportDestinations.name", "Name")} required>
        <Input value={name} onChange={(e) => change(setName)(e.target.value)} />
      </FormField>

      {kind === "email" && (
        <FormField
          label={t("bugReportDestinations.addresses", "Addresses")}
          helperText={t(
            "bugReportDestinations.addressesHelp",
            "One per line, up to 20. Each new report is emailed to every address.",
          )}
          required
        >
          <Textarea
            rows={3}
            value={addresses}
            onChange={(e) => change(setAddresses)(e.target.value)}
          />
        </FormField>
      )}

      {kind === "webhook" && (
        <>
          <FormField
            label={t("bugReportDestinations.url", "URL")}
            helperText={t(
              "bugReportDestinations.urlHelp",
              "Each new report is POSTed here as JSON, signed in the X-Bug-Report-Signature header.",
            )}
            required
          >
            <Input
              type="url"
              value={url}
              placeholder="https://"
              onChange={(e) => change(setUrl)(e.target.value)}
            />
          </FormField>
          {secret && (
            <FormField
              label={t("bugReportDestinations.secret", "Signing secret")}
              helperText={t(
                "bugReportDestinations.secretHelp",
                'The receiver checks t=<time>,v1=<HMAC-SHA256 of "<time>.<body>" with this secret>.',
              )}
            >
              <Input value={secret} readOnly className="font-mono" />
            </FormField>
          )}
          {!secret && existing?.kind === "webhook" && (
            <FormField
              label={t("bugReportDestinations.secret", "Signing secret")}
              group
            >
              <div>
                <Button
                  variant="secondary"
                  loading={revealing}
                  onClick={() => void reveal(existing.id)}
                >
                  {t("bugReportDestinations.showSecret", "Show secret")}
                </Button>
              </div>
            </FormField>
          )}
        </>
      )}

      {kind === "tracker" && (
        <>
          <FormField label={t("bugReportDestinations.provider", "Tracker")}>
            <Select
              value={provider}
              onChange={(e) =>
                change(setProvider)(e.target.value as "forgejo" | "github")
              }
            >
              <option value="forgejo">
                {t("bugReportDestinations.forgejo", "Forgejo")}
              </option>
              <option value="github">
                {t("bugReportDestinations.github", "GitHub")}
              </option>
            </Select>
          </FormField>
          <FormField
            label={t("bugReportDestinations.apiUrl", "API URL")}
            helperText={t(
              "bugReportDestinations.apiUrlHelp",
              "For Forgejo, https://<host>/api/v1. Empty for GitHub uses https://api.github.com.",
            )}
          >
            <Input
              type="url"
              value={apiUrl}
              onChange={(e) => change(setApiUrl)(e.target.value)}
            />
          </FormField>
          <FormField
            label={t("bugReportDestinations.repo", "Repository")}
            helperText={t(
              "bugReportDestinations.repoHelp",
              "owner/name. Nothing goes there on its own: you write each issue from a report and approve it.",
            )}
            required
          >
            <Input
              value={repo}
              placeholder="owner/name"
              onChange={(e) => change(setRepo)(e.target.value)}
            />
          </FormField>
          <FormField
            label={t("bugReportDestinations.token", "Token")}
            helperText={
              existing?.tracker?.tokenSet
                ? t(
                    "bugReportDestinations.tokenKept",
                    "A token is stored. Leave empty to keep it. A new API URL needs it typed again.",
                  )
                : t(
                    "bugReportDestinations.tokenHelp",
                    "With permission to create issues in the repository. Stored encrypted and never shown again.",
                  )
            }
            required={!existing}
          >
            <Input
              type="password"
              showPasswordToggle
              secret
              value={token}
              onChange={(e) => change(setToken)(e.target.value)}
            />
          </FormField>
        </>
      )}

      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {existing?.kind === "webhook" && (
          <Button variant="secondary" onClick={() => void save(true)}>
            {t("bugReportDestinations.rotate", "New secret")}
          </Button>
        )}
        <Button onClick={() => void save()} loading={saving}>
          {t("common.save", "Save")}
        </Button>
      </div>
    </fieldset>
  );
}
