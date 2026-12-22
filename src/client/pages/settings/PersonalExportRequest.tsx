import { Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  type ConfirmPayload,
  Skeleton,
  type useModalController,
  useToast,
} from "@/client/components";
import { EmptyState } from "@/client/components/EmptyState";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { idempotencyHeaders, newKey } from "@/client/lib/tasks";
import { apiErrorMessage, cn, formatDateTime } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#979 (docs/portability.md 3.7). Under the organization's choice of the export,
// for an owner or admin: the button that asks every active person, themselves included, to export their own Pessoal,
// when the last request went out and how many of the people asked finished one since. A count only,
// never who did or did not. A second request waits 24 hours, and the button says until when.

type StateAnswer = Awaited<
  ReturnType<(typeof api.api.v1.exports)["personal-requests"]["get"]>
>["data"];
export type PersonalRequestState = Extract<
  NonNullable<StateAnswer>,
  { canRequest: boolean }
>;

export function PersonalExportRequest({
  confirm,
  refreshKey,
}: {
  confirm: ReturnType<typeof useModalController<ConfirmPayload>>;
  // NOTE: changes whenever the export list is read again, so the count follows a finished export.
  refreshKey: unknown;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { refresh } = useAuth();
  const [state, setState] = useState<PersonalRequestState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // NOTE: the role was lost (a 403): nothing to show, not a read still loading.
  const [refused, setRefused] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // NOTE: Only the newest read may land, and a send's answer counts as one: a read started before it
  // would otherwise put back the state from before the request and turn the button on again.
  const latest = useRef(0);
  // NOTE: the page's confirmation is shared, so a lost role closes it only while it holds this block's
  // send (Codex r22 on #982): its count and its button would otherwise outlive the block.
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;
  const sendPayload = useRef<ConfirmPayload | null>(null);
  // NOTE: the block leaving (the role read again as a member, the choice moved to Meu Pessoal) takes its
  // send confirmation with it, whatever told the page (Codex r23 on #982).
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      // NOTE: no read lands once the block is gone, the one in flight nor one a pending send starts
      // after: its 403 would read the last render's dialog and close a confirmation opened since
      // (Codex r24 and r25 on #982).
      mounted.current = false;
      latest.current++;
      const dialog = confirmRef.current;
      if (dialog.isOpen && dialog.payload === sendPayload.current)
        dialog.close();
    };
  }, []);

  // NOTE: Codex r21 and r26 on #982. A 403 from the status read or from the send is the role lost while
  // the page was open (an admin demoted), not a failure to retry: the counts and this block's
  // confirmation go, and the role is read again so the block leaves, with no second request needed.
  const lostRole = useCallback(async () => {
    latest.current++;
    setState(null);
    setLoadFailed(false);
    setRefused(true);
    const dialog = confirmRef.current;
    if (dialog.isOpen && dialog.payload === sendPayload.current) dialog.close();
    await refresh();
  }, [refresh]);

  const load = useCallback(async () => {
    if (!mounted.current) return;
    const request = ++latest.current;
    try {
      const { data, error } =
        await api.api.v1.exports["personal-requests"].get();
      if (request !== latest.current || !mounted.current) return;
      if (data && "canRequest" in data) {
        setState(data);
        setLoadFailed(false);
      } else if (error?.status === 403) await lostRole();
      else setLoadFailed(true);
    } catch {
      if (request === latest.current) setLoadFailed(true);
    }
  }, [lostRole]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `refreshKey` is the signal to read again
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  // NOTE: a read that failed says so, with a retry, instead of hiding the block or offering a send on a
  // count that may be stale.
  const failure = loadFailed && (
    <div role="alert" className="flex flex-wrap items-center gap-3">
      <p className="text-sm text-text-secondary">
        {t(
          "exports.membersRequest.loadError",
          "The request status could not be loaded.",
        )}
      </p>
      <Button
        variant="ghost"
        loading={retrying}
        disabled={retrying}
        onClick={() => {
          setRetrying(true);
          void load().finally(() => setRetrying(false));
        }}
      >
        {t("common.retry", "Retry")}
      </Button>
    </div>
  );
  if (!state) {
    if (failure)
      return (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          {failure}
        </div>
      );
    if (refused) return null;
    // NOTE: the first read still on its way holds the block's room, so the controls below it do not
    // move when it lands (Codex r31 on #982).
    return (
      <div
        role="status"
        className="flex flex-col gap-2 border-t border-border pt-3"
        data-testid="members-request-loading"
      >
        <span className="sr-only">{t("common.loading", "Loading...")}</span>
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-64" />
        <Skeleton className="h-8 w-56" />
      </div>
    );
  }
  const last = state.last;

  const send = () => {
    // NOTE: one key per confirmation, kept across a retry of it.
    const key = newKey();
    const payload: ConfirmPayload = {
      title: t("exports.membersRequest.confirmTitle", "Send the request?"),
      message: t(
        "exports.membersRequest.confirmMessage",
        "The request will be sent to {{count}} people. You can send another request in 24 hours.",
        { count: state.recipients },
      ),
      confirmLabel: t("exports.membersRequest.confirm", "Send request"),
      onConfirm: async () => {
        const { data, error } = await api.api.v1.exports[
          "personal-requests"
        ].post(undefined, idempotencyHeaders(key));
        if (!data || error || !("canRequest" in data)) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t("exports.membersRequest.failed", "Could not send the request."),
            ),
            "error",
          );
          if (error?.status === 403) {
            if (mounted.current) await lostRole();
          } else await load();
          throw new Error("request failed");
        }
        latest.current++;
        setState(data);
        setLoadFailed(false);
        showToast(
          t("exports.membersRequest.sent", "The request was sent."),
          "success",
        );
      },
    };
    sendPayload.current = payload;
    confirm.open(payload);
  };

  // NOTE: fazer-ai/projects#1343. With no request yet the button is the empty state's action; after one
  // it goes under what the last request says.
  const request = (
    <div
      className={cn("flex flex-wrap items-center gap-3", {
        "justify-center": !last,
      })}
    >
      <Button
        variant="secondary"
        onClick={send}
        disabled={!state.canRequest || loadFailed}
        // NOTE: the label is wider than the card on a narrow phone, which would cut it.
        className="h-auto! min-h-8 max-w-full py-1 whitespace-normal!"
      >
        <Send aria-hidden="true" />
        {t(
          "exports.membersRequest.button",
          "Ask members to export their Pessoal",
        )}
      </Button>
      {state.nextRequestAt && (
        <span className="text-sm text-text-muted">
          {t(
            "exports.membersRequest.nextAt",
            "You can send another request starting {{date}}.",
            { date: formatDateTime(state.nextRequestAt, i18n.language) },
          )}
        </span>
      )}
      {/* NOTE: no wait and still no request: nobody but the viewer to ask (the count includes them,
            team-lead's criterion on #982). */}
      {!state.nextRequestAt && !state.canRequest && (
        <span className="text-sm text-text-muted">
          {t(
            "exports.membersRequest.nobody",
            "There’s no one else in the organization to receive the request.",
          )}
        </span>
      )}
    </div>
  );

  return (
    <div
      className="flex flex-col gap-2 border-t border-border pt-3"
      data-testid="members-request"
    >
      <span className="text-sm font-medium text-text-primary">
        {t("exports.membersRequest.title", "Each member’s Pessoal")}
      </span>
      {last ? (
        <div className="flex flex-col gap-0.5 text-sm text-text-secondary">
          <span>
            {last.reason === "deletion"
              ? t(
                  "exports.membersRequest.lastDeletion",
                  "The request was sent on {{date}}, when the organization’s deletion was scheduled.",
                  { date: formatDateTime(last.createdAt, i18n.language) },
                )
              : last.requestedBy
                ? t(
                    "exports.membersRequest.lastBy",
                    "{{name}} sent the last request on {{date}}.",
                    {
                      date: formatDateTime(last.createdAt, i18n.language),
                      name:
                        last.requestedBy.name ?? `@${last.requestedBy.handle}`,
                    },
                  )
                : t(
                    "exports.membersRequest.last",
                    "The last request was sent on {{date}}.",
                    { date: formatDateTime(last.createdAt, i18n.language) },
                  )}
          </span>
          <span data-testid="members-request-count">
            {t(
              "exports.membersRequest.count",
              "{{exported}} of {{asked}} have already exported",
              { exported: last.exported, asked: last.asked },
            )}
          </span>
        </div>
      ) : (
        <EmptyState
          compact
          icon={Send}
          title={t("exports.membersRequest.noneTitle", "No request sent yet")}
          description={t(
            "exports.membersRequest.noneDescription",
            "When you send one, each recipient gets an in-app notification and an email asking them to export their own Pessoal.",
          )}
          action={request}
        />
      )}
      {failure}
      {last && request}
    </div>
  );
}
