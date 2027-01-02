import type { TFunction } from "i18next";
import {
  ArrowLeft,
  Eye,
  EyeOff,
  Pencil,
  RefreshCw,
  Send,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "react-router";
import {
  Badge,
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  CopyField,
  DataBoundary,
  EmptyState,
  Skeleton,
  Switch,
  useModalController,
  useToast,
} from "@/client/components";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import { api } from "@/client/lib/api";
import { apiErrorMessage, formatDateTime } from "@/client/lib/utils";
import { WEBHOOK_HISTORY_DAYS } from "@/shared/webhooks";
import { SettingsRow, SettingsSection } from "./SettingsSection";
import { useWebhooks } from "./useWebhooks";
import { WebhookFormModal, type WebhookFormPayload } from "./WebhookFormModal";
import {
  attemptText,
  fullEventText,
  projectText,
  stopText,
  type Webhook,
} from "./webhookTexts";

type Endpoint = ReturnType<typeof api.api.v1.webhooks>;
type Delivery = Extract<
  NonNullable<Awaited<ReturnType<Endpoint["deliveries"]["get"]>>["data"]>,
  { data: unknown }
>["data"][number];

const DELIVERIES_PAGE_SIZE = 10;
const POLL_MS = 5_000;
const SKELETON_KEYS = ["delivery-0", "delivery-1", "delivery-2"];

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). One webhook: what it sends, its secret, and what went
// out with how each attempt ended.
export function SettingsWebhookPage() {
  const { t } = useTranslation();
  const { webhookId = "" } = useParams();
  const state = useWebhooks();
  const webhook = state.webhooks?.find((item) => item.id === webhookId);

  return (
    <div className="flex flex-col gap-6">
      <Link
        to="/settings/webhooks"
        className="inline-flex w-fit items-center gap-1 text-sm text-accent"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />
        {t("webhooks.title", "Webhooks")}
      </Link>
      <DataBoundary
        loading={state.loading}
        error={state.failure !== null}
        errorStatus={state.failure}
        onRetry={state.load}
        retrying={state.retrying}
        isEmpty={!webhook}
        empty={
          <EmptyState
            title={t("webhooks.notFound", "This webhook no longer exists")}
          />
        }
        skeleton={<Skeleton className="h-48" />}
      >
        {webhook && (
          <>
            <Details webhook={webhook} state={state} />
            <Secret key={webhook.id} webhook={webhook} />
            <Deliveries key={`deliveries-${webhook.id}`} webhook={webhook} />
          </>
        )}
      </DataBoundary>
    </div>
  );
}

function Details({
  webhook,
  state,
}: {
  webhook: Webhook;
  state: ReturnType<typeof useWebhooks>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const form = useModalController<WebhookFormPayload>();
  const confirm = useModalController<ConfirmPayload>();

  const remove = () =>
    confirm.open({
      title: t("webhooks.deleteTitle", "Delete this webhook?"),
      message: t(
        "webhooks.deleteMessage",
        "Nothing more goes to {{url}}, and its history is deleted too.",
        { url: webhook.url },
      ),
      confirmLabel: t("common.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        const fallback = t(
          "webhooks.deleteFailed",
          "Could not delete the webhook.",
        );
        const { error } = await api.api.v1
          .webhooks({ id: webhook.id })
          .delete()
          .catch((transport: unknown) => {
            showToast(fallback, "error");
            throw transport;
          });
        if (error && error.status !== 404) {
          showToast(apiErrorMessage(t, error, fallback), "error");
          throw new Error("delete failed");
        }
        showToast(t("webhooks.deleted", "Webhook deleted"), "success");
        navigate("/settings/webhooks", { replace: true });
      },
    });

  return (
    <SettingsSection
      title={webhook.url}
      footer={
        <>
          <Button variant="ghost" onClick={remove}>
            <Trash2 aria-hidden="true" />
            {t("common.delete", "Delete")}
          </Button>
          <Button variant="secondary" onClick={() => form.open({ webhook })}>
            <Pencil aria-hidden="true" />
            {t("common.edit", "Edit")}
          </Button>
        </>
      }
    >
      <SettingsRow
        label={t("webhooks.sending", "Send events")}
        description={
          webhook.stopped ? (
            <span className="text-warning">
              {stopText(t, webhook.stopped)}{" "}
              {t(
                "webhooks.stoppedHelp",
                "Turn it on and it goes on in your name, without the agent.",
              )}
            </span>
          ) : webhook.enabled ? undefined : (
            t(
              "webhooks.offHelp",
              "What happens while it is off is not sent later.",
            )
          )
        }
      >
        <Switch
          checked={webhook.enabled}
          disabled={state.busy === webhook.id}
          onCheckedChange={(on) => void state.setEnabled(webhook, on)}
          aria-label={t("webhooks.sending", "Send events")}
        />
      </SettingsRow>
      <SettingsRow
        stacked
        label={t("webhooks.eventsLabel", "Events")}
        description={
          <span className="mt-1 flex flex-wrap gap-1.5">
            {webhook.events.map((event) => (
              <Badge key={event}>{fullEventText(t, event)}</Badge>
            ))}
          </span>
        }
      />
      <SettingsRow label={t("webhooks.where", "Where")}>
        <span className="text-sm wrap-anywhere text-text-secondary">
          {projectText(t, webhook)}
        </span>
      </SettingsRow>
      {webhook.createdBy && (
        <SettingsRow label={t("webhooks.createdByLabel", "Created by")}>
          <span className="text-sm text-text-secondary">
            {webhook.createdBy.app
              ? t("webhooks.byApp", "@{{handle}}, through {{app}}", {
                  handle: webhook.createdBy.handle,
                  app: webhook.createdBy.app,
                })
              : `@${webhook.createdBy.handle}`}
          </span>
        </SettingsRow>
      )}
      <WebhookFormModal
        modal={form}
        onSaved={(saved) => {
          state.put(saved);
          showToast(t("webhooks.saved", "Webhook saved"), "success");
        }}
      />
      <ConfirmDialog modal={confirm} />
    </SettingsSection>
  );
}

function Secret({ webhook }: { webhook: Webhook }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const confirm = useModalController<ConfirmPayload>();
  const [secret, setSecret] = useState<string | null>(null);
  const [reading, setReading] = useState(false);

  const show = async () => {
    const fallback = t("webhooks.secretFailed", "Could not read the secret.");
    setReading(true);
    try {
      const { data, error } = await api.api.v1
        .webhooks({ id: webhook.id })
        .secret.get();
      if (data && "secret" in data) setSecret(data.secret);
      else showToast(apiErrorMessage(t, error, fallback), "error");
    } catch {
      showToast(fallback, "error");
    } finally {
      setReading(false);
    }
  };

  const replace = () =>
    confirm.open({
      title: t("webhooks.replaceTitle", "Generate another secret?"),
      message: t(
        "webhooks.replaceMessage",
        "The current one stops being used right away. Until you put the new one in the system that receives the events, it will refuse them.",
      ),
      confirmLabel: t("webhooks.replaceSecret", "Generate another"),
      onConfirm: async () => {
        const fallback = t(
          "webhooks.replaceFailed",
          "Could not generate another secret.",
        );
        const { data, error } = await api.api.v1
          .webhooks({ id: webhook.id })
          .secret.post()
          .catch((transport: unknown) => {
            showToast(fallback, "error");
            throw transport;
          });
        if (!data || !("secret" in data)) {
          showToast(apiErrorMessage(t, error, fallback), "error");
          throw new Error("replace failed");
        }
        setSecret(data.secret);
      },
    });

  return (
    <SettingsSection
      title={t("webhooks.secret", "Secret")}
      description={t(
        "webhooks.secretHelp",
        "Signs each delivery, so the system that receives it knows it came from here.",
      )}
      footer={
        <>
          <Button variant="ghost" onClick={replace}>
            <RefreshCw aria-hidden="true" />
            {t("webhooks.replaceSecret", "Generate another")}
          </Button>
          {secret === null ? (
            <Button
              variant="secondary"
              loading={reading}
              onClick={() => void show()}
            >
              <Eye aria-hidden="true" />
              {t("webhooks.showSecret", "Show secret")}
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => setSecret(null)}>
              <EyeOff aria-hidden="true" />
              {t("webhooks.hideSecret", "Hide secret")}
            </Button>
          )}
        </>
      }
    >
      {secret !== null && (
        <div className="px-4 py-3.5">
          <CopyField
            value={secret}
            copyLabel={t("webhooks.copySecret", "Copy secret")}
          />
        </div>
      )}
      <ConfirmDialog modal={confirm} />
    </SettingsSection>
  );
}

const STATUS_TONES = {
  pending: "info",
  delivered: "success",
  failed: "error",
} as const;

// t('webhooks.status.pending', 'Waiting')
// t('webhooks.status.delivered', 'Delivered')
// t('webhooks.status.failed', 'Failed')
const statusText = (t: TFunction, delivery: Delivery) =>
  delivery.status === "pending" && delivery.attempts.length > 0
    ? t("webhooks.status.retrying", "Trying again")
    : // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
      t(`webhooks.status.${delivery.status}`);

function Deliveries({ webhook }: { webhook: Webhook }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const sectionRef = useRef<HTMLElement>(null);
  const [testing, setTesting] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const endpoint = api.api.v1.webhooks({ id: webhook.id });

  const list = usePagedList<Delivery>(
    async ({ page, pageSize }, signal) => {
      const { data, error } = await endpoint.deliveries.get({
        query: { limit: pageSize, offset: (page - 1) * pageSize },
        fetch: { signal },
      });
      if (!data || !("data" in data))
        throw new PageLoadError(
          typeof error?.status === "number" ? error.status : null,
        );
      return {
        items: data.data,
        total: data.total,
        page,
        totalPages: Math.max(1, Math.ceil(data.total / pageSize)),
      };
    },
    [webhook.id],
    { pageSize: DELIVERIES_PAGE_SIZE },
  );

  const reloadRef = useRef(list.reload);
  reloadRef.current = list.reload;
  // NOTE: read again while something is about to go out, not while it waits hours for its next attempt.
  const soon = list.items.some(
    (item) =>
      item.nextAttemptAt !== null &&
      Date.parse(item.nextAttemptAt) - Date.now() < 60_000,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: each answer arms the next read
  useEffect(() => {
    if (!soon) return;
    const timer = setTimeout(() => void reloadRef.current(), POLL_MS);
    return () => clearTimeout(timer);
  }, [soon, list.items]);

  const test = async () => {
    const fallback = t("webhooks.testFailed", "Could not send the test.");
    setTesting(true);
    try {
      const { data, error } = await endpoint.test.post();
      if (data && "attempts" in data) {
        const [attempt] = data.attempts;
        if (data.status === "delivered")
          showToast(t("webhooks.testDelivered", "Test delivered"), "success");
        else
          showToast(
            t("webhooks.testRefused", "The test failed. {{reason}}.", {
              reason: attempt ? attemptText(t, attempt) : "",
            }),
            "error",
          );
        void reloadRef.current();
      } else showToast(apiErrorMessage(t, error, fallback), "error");
    } catch {
      showToast(fallback, "error");
    } finally {
      setTesting(false);
    }
  };

  const resend = async (delivery: Delivery) => {
    const fallback = t("webhooks.resendFailed", "Could not send it again.");
    setSending(delivery.id);
    try {
      const { data, error } = await endpoint
        .deliveries({ deliveryId: delivery.id })
        .redeliver.post();
      if (data && "attempts" in data) await reloadRef.current();
      else showToast(apiErrorMessage(t, error, fallback), "error");
    } catch {
      showToast(fallback, "error");
    } finally {
      setSending(null);
    }
  };

  return (
    <SettingsSection
      ref={sectionRef}
      title={t("webhooks.deliveries", "Deliveries")}
      description={t(
        "webhooks.deliveriesHelp",
        "What was sent in the last {{days}} days.",
        { days: WEBHOOK_HISTORY_DAYS },
      )}
      footer={
        <Button
          variant="secondary"
          loading={testing}
          disabled={webhook.stopped !== null}
          onClick={() => void test()}
        >
          <Send aria-hidden="true" />
          {t("webhooks.sendTest", "Send a test")}
        </Button>
      }
    >
      {list.items.length > 0 && (
        <div className="px-4 py-2.5">
          <PagedListBar
            list={list}
            label={t("webhooks.pages", "Pages of deliveries")}
            noun={(count) => t("webhooks.noun", "deliveries", { count })}
          />
        </div>
      )}
      <PagedListBoundary
        bare
        list={list}
        empty={
          <p className="px-4 py-3.5 text-sm text-text-muted">
            {t("webhooks.noDeliveries", "Nothing was sent yet.")}
          </p>
        }
        skeleton={
          <div className="flex flex-col gap-2 px-4 py-3.5">
            {SKELETON_KEYS.map((key) => (
              <Skeleton key={key} className="h-10 w-full" />
            ))}
          </div>
        }
      >
        <div className="divide-y divide-border">
          {list.items.map((delivery) => (
            <DeliveryRow
              key={delivery.id}
              delivery={delivery}
              canResend={webhook.enabled}
              sending={sending === delivery.id}
              onResend={() => void resend(delivery)}
            />
          ))}
          <PageFillerRows as="div" className="px-4" fields={<FillerDash />} />
        </div>
      </PagedListBoundary>
    </SettingsSection>
  );
}

function DeliveryRow({
  delivery,
  canResend,
  sending,
  onResend,
}: {
  delivery: Delivery;
  canResend: boolean;
  sending: boolean;
  onResend: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [open, setOpen] = useState(false);
  const last = delivery.attempts.at(-1);
  const earlier = delivery.attempts.slice(0, -1).reverse();
  const when = (at: string) => formatDateTime(at, i18n.language);
  return (
    <SettingsRow
      pageRow
      alignStart={open}
      label={
        <span className="flex flex-wrap items-center gap-2">
          <span>{fullEventText(t, delivery.type)}</span>
          {delivery.entity && (
            <Link
              to={
                delivery.entity.type === "TASK"
                  ? `/t/${delivery.entity.id}`
                  : `/p/${delivery.entity.id}`
              }
              className="font-normal text-accent hover:underline"
            >
              {`${delivery.entity.type === "TASK" ? "#" : "##"}${delivery.entity.id}`}
            </Link>
          )}
          <Badge variant={STATUS_TONES[delivery.status]}>
            {statusText(t, delivery)}
          </Badge>
        </span>
      }
      description={
        <span className="flex flex-col">
          <span>
            {last
              ? `${when(last.at)} · ${attemptText(t, last)}`
              : when(delivery.createdAt)}
            {delivery.nextAttemptAt !== null &&
              delivery.attempts.length > 0 &&
              ` · ${t("webhooks.nextAttempt", "tries again on {{date}}", {
                date: when(delivery.nextAttemptAt),
              })}`}
          </span>
          {earlier.length > 0 && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
              className="w-fit text-accent hover:underline"
            >
              {open
                ? t("webhooks.hideAttempts", "Hide earlier attempts")
                : t("webhooks.showAttempts", "See {{count}} earlier attempts", {
                    count: earlier.length,
                  })}
            </button>
          )}
          {open && (
            <ol className="mt-1 flex flex-col gap-0.5">
              {earlier.map((attempt) => (
                <li key={attempt.at}>
                  {`${when(attempt.at)} · ${attemptText(t, attempt)}`}
                </li>
              ))}
            </ol>
          )}
        </span>
      }
    >
      {delivery.status === "failed" && canResend && (
        <Button variant="secondary" loading={sending} onClick={onResend}>
          <Send aria-hidden="true" />
          {t("webhooks.resend", "Send again")}
        </Button>
      )}
    </SettingsRow>
  );
}
