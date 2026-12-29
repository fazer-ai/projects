import { TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, useToast } from "@/client/components";
import { useMe } from "@/client/contexts/MeContext";
import { useRefreshInView } from "@/client/hooks/useRefreshInView";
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

// NOTE: what the session's own route says of the account's deletion, which needs no organization. A
// failed read keeps what was shown.
export function useAccountDeletionNotice() {
  // NOTE: fazer-ai/projects#1626. The account's timezone comes with the date for the pages of no
  // organization, where `useMe()` knows none.
  const [notice, setNotice] = useState<{
    deletion: AccountDeletionState["deletion"];
    timezone: string;
    handle: string;
  } | null>(null);
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data } = await api.api.v1.me["account-deletion"].get();
      if (requestId === requestIdRef.current && data && "deletion" in data)
        setNotice(data);
    } catch {}
  }, []);

  useRefreshInView(load, ACCOUNT_DELETION_CHANGED);
  useEffect(
    () => () => {
      requestIdRef.current++;
    },
    [],
  );
  return notice;
}

// NOTE: fazer-ai/projects#942 (docs/deletion.md). A person whose account deletion is scheduled sees the
// date on every page, in every organization and on the no-organization screen, with the button that
// cancels it: signing in does not cancel it on its own.
export function AccountDeletionBanner() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [canceling, setCanceling] = useState(false);
  const notice = useAccountDeletionNotice();
  const { me } = useMe();
  if (!notice?.deletion) return null;
  const { deletion } = notice;
  // NOTE: the profile's, when the page has it, follows a timezone saved in the settings at once.
  const timezone = me?.user.timezone ?? notice.timezone;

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
            { date: formatDate(deletion.dueAt, i18n.language, timezone) },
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
