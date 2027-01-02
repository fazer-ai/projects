import { ChevronRight, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import {
  Button,
  DataBoundary,
  Skeleton,
  Switch,
  useModalController,
  useToast,
} from "@/client/components";
import { DOCS_PATHS, docsUrl } from "@/client/lib/docs";
import { WEBHOOKS_PER_PERSON } from "@/shared/webhooks";
import { SettingsRow, SettingsSection } from "./SettingsSection";
import { useWebhooks } from "./useWebhooks";
import { WebhookFormModal, type WebhookFormPayload } from "./WebhookFormModal";
import { projectText, stopText } from "./webhookTexts";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). Settings → Webhooks: the person's own in this
// organization, their agents' included. Each opens on its page, with its secret and its history.
export function SettingsWebhooksPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const form = useModalController<WebhookFormPayload>();
  const { webhooks, loading, failure, retrying, load, setEnabled, busy } =
    useWebhooks();
  const full = (webhooks?.length ?? 0) >= WEBHOOKS_PER_PERSON;

  return (
    <SettingsSection
      title={t("webhooks.title", "Webhooks")}
      description={t(
        "webhooks.description",
        "Let another system know when something happens to tasks and projects you can see.",
      )}
      guideHref={docsUrl(DOCS_PATHS.webhooks, i18n.language)}
      footer={
        <>
          {full && (
            <p className="mr-auto text-sm text-text-muted">
              {t(
                "webhooks.full",
                "You have {{max}} webhooks, the most one person can have here.",
                { max: WEBHOOKS_PER_PERSON },
              )}
            </p>
          )}
          <Button
            onClick={() => form.open({ webhook: null })}
            disabled={webhooks === null || full}
          >
            <Plus aria-hidden="true" />
            {t("webhooks.add", "Add webhook")}
          </Button>
        </>
      }
    >
      <DataBoundary
        bare
        loading={loading}
        error={failure !== null}
        errorStatus={failure}
        onRetry={load}
        retrying={retrying}
        isEmpty={webhooks?.length === 0}
        empty={null}
        skeleton={<Skeleton className="m-4 h-12" />}
      >
        <div className="divide-y divide-border">
          {webhooks?.map((webhook) => (
            <SettingsRow
              key={webhook.id}
              label={
                <Link
                  to={`/settings/webhooks/${webhook.id}`}
                  className="inline-flex max-w-full items-center gap-1 text-text-primary hover:underline"
                >
                  <span className="min-w-0 wrap-anywhere">{webhook.url}</span>
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-text-muted"
                  />
                </Link>
              }
              description={
                <span className="flex flex-col">
                  <span>
                    {t("webhooks.summary", "{{count}} events · {{where}}", {
                      count: webhook.events.length,
                      where: projectText(t, webhook),
                    })}
                    {webhook.createdBy &&
                      ` · ${t("webhooks.createdBy", "created by @{{handle}}", {
                        handle: webhook.createdBy.handle,
                      })}`}
                  </span>
                  {webhook.stopped && (
                    <span className="text-warning">
                      {stopText(t, webhook.stopped)}
                    </span>
                  )}
                </span>
              }
            >
              <Switch
                checked={webhook.enabled}
                disabled={busy === webhook.id}
                onCheckedChange={(on) => void setEnabled(webhook, on)}
                aria-label={t("webhooks.enable", "Send events to {{url}}", {
                  url: webhook.url,
                })}
              />
            </SettingsRow>
          ))}
        </div>
      </DataBoundary>
      <WebhookFormModal
        modal={form}
        onSaved={(webhook) => {
          showToast(t("webhooks.added", "Webhook added"), "success");
          navigate(`/settings/webhooks/${webhook.id}`);
        }}
      />
    </SettingsSection>
  );
}
