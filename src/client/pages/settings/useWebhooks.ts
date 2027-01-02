import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/utils";
import type { Webhook } from "./webhookTexts";

// NOTE: fazer-ai/projects#684. The person's webhooks, which are ten at most: the list and the page of one
// both read them whole.
export function useWebhooks() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [webhooks, setWebhooks] = useState<Webhook[] | null>(null);
  const [failure, setFailure] = useState<number | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const readRef = useRef(0);

  const load = useCallback(async () => {
    const read = ++readRef.current;
    setRetrying(true);
    try {
      const { data, error } = await api.api.v1.webhooks.get();
      if (read !== readRef.current) return;
      if (data && "data" in data) {
        setWebhooks(data.data);
        setFailure(null);
      } else setFailure(typeof error?.status === "number" ? error.status : 0);
    } catch {
      if (read === readRef.current) setFailure(0);
    } finally {
      if (read === readRef.current) setRetrying(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const put = useCallback((webhook: Webhook) => {
    // NOTE: a read already on its way is older than this answer.
    readRef.current += 1;
    setWebhooks(
      (current) =>
        current?.map((item) => (item.id === webhook.id ? webhook : item)) ??
        current,
    );
  }, []);

  const setEnabled = async (webhook: Webhook, enabled: boolean) => {
    const fallback = enabled
      ? t("webhooks.turnOnFailed", "Could not turn the webhook on.")
      : t("webhooks.turnOffFailed", "Could not turn the webhook off.");
    setBusy(webhook.id);
    try {
      const { data, error } = await api.api.v1
        .webhooks({ id: webhook.id })
        .patch({ enabled });
      if (data && "url" in data) put(data as Webhook);
      else showToast(apiErrorMessage(t, error, fallback), "error");
    } catch {
      showToast(fallback, "error");
    } finally {
      setBusy(null);
    }
  };

  return {
    webhooks,
    loading: webhooks === null && failure === null,
    failure: webhooks === null ? failure : null,
    retrying,
    load,
    put,
    setEnabled,
    busy,
  };
}
