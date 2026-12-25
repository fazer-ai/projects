import { TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, useToast } from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";

type AccountDeletionAnswer = Awaited<
  ReturnType<typeof api.api.v1.me.deletion.get>
>["data"];
export type AccountDeletionState = Extract<
  NonNullable<AccountDeletionAnswer>,
  { blockers: unknown }
>;

// NOTE: fired after this tab schedules or cancels the deletion of the account, so the banner and the
// profile settings follow each other at once.
export const ACCOUNT_DELETION_CHANGED = "account-deletion-changed";

export function announceAccountDeletionChanged(): void {
  window.dispatchEvent(new Event(ACCOUNT_DELETION_CHANGED));
}

// NOTE: fazer-ai/projects#942 (docs/deletion.md). A person whose account deletion is scheduled sees the
// date on every page, in every organization and on the no-organization screen, with the button that
// cancels it: signing in does not cancel it on its own. It reads only the open request, through the
// session's own route, which needs no organization. Read on load, after a change in this tab and when
// the tab comes back into view; a failed read keeps what was shown.
export function AccountDeletionBanner() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [deletion, setDeletion] = useState<
    AccountDeletionState["deletion"] | null
  >(null);
  const [canceling, setCanceling] = useState(false);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data } = await api.api.v1.me["account-deletion"].get();
      if (requestId === requestIdRef.current && data && "deletion" in data)
        setDeletion(data.deletion);
    } catch {}
  }, []);

  useEffect(() => {
    void load();
    const reload = () => void load();
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener(ACCOUNT_DELETION_CHANGED, reload);
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      requestIdRef.current++;
      window.removeEventListener(ACCOUNT_DELETION_CHANGED, reload);
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  if (!deletion) return null;

  // NOTE: cancelling loses nothing, so it needs no confirmation. It names the request on screen: a
  // retry after a lost answer finds it settled (a 404), which is the outcome asked for.
  const cancel = async () => {
    if (canceling) return;
    setCanceling(true);
    try {
      const { error } = await api.api.v1.me["account-deletion"].delete(
        undefined,
        { query: { id: deletion.id } },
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
    <section
      aria-label={t("account.deletion.bannerLabel", "Account deletion")}
      className="flex items-start gap-2 border-b border-border bg-warning-soft px-4 py-1.5 text-xs text-text-primary md:px-6"
    >
      {/* NOTE: a box as tall as the button (h-7), as the first line of the text is, so the icon stays
          on that line when the text wraps (fazer-ai/projects#1417). */}
      <span className="flex h-7 shrink-0 items-center text-warning">
        <TriangleAlert className="h-3.5 w-3.5" aria-hidden="true" />
      </span>
      {/* NOTE: `basis` is the least width the text accepts beside the button, which goes under it on a
          phone instead of squeezing it. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1 basis-64 py-[calc((--spacing(7)-1lh)/2)]">
          {t(
            "account.deletion.banner",
            "Your account will be deleted on {{date}}. Signing in does not cancel it.",
            { date: formatDate(deletion.dueAt, i18n.language) },
          )}
        </span>
        <Button
          size="sm"
          variant="secondary"
          loading={canceling}
          onClick={cancel}
        >
          {t("account.deletion.cancel", "Cancel deletion")}
        </Button>
      </div>
    </section>
  );
}
