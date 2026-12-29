import { Building2, Trash2, UserRound } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { announceAccountDeletionChanged } from "@/client/components/AccountDeletionBanner";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { EmptyState } from "@/client/components/EmptyState";
import { FormField } from "@/client/components/FormField";
import { Input } from "@/client/components/Input";
import {
  useModalController,
  useUnsavedChanges,
} from "@/client/components/Modal";
import { useLeaveRequests } from "@/client/components/NavGuard";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { Skeleton } from "@/client/components/Skeleton";
import { Tabs } from "@/client/components/Tabs";
import { Textarea } from "@/client/components/Textarea";
import { useToast } from "@/client/components/Toast";
import { useMe } from "@/client/contexts/MeContext";
import { announceOrganizationDeletionChanged } from "@/client/contexts/OrganizationDeletionContext";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import { api } from "@/client/lib/api";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";
import { DELETIONS_PAGE_SIZE } from "@/shared/page-limits";
import { DELETION_REASON_MAX_LENGTH } from "@/shared/text-limits";

type ListAnswer = Awaited<
  ReturnType<typeof api.api.admin.deletions.get>
>["data"];
type LookupAnswer = Awaited<
  ReturnType<ReturnType<typeof api.api.admin.deletions.organizations>["get"]>
>["data"];
type AccountLookupAnswer = Awaited<
  ReturnType<typeof api.api.admin.deletions.accounts.get>
>["data"];
type AccountTarget = Extract<NonNullable<AccountLookupAnswer>, { id: string }>;
type Subject = "organization" | "account";
type DeletionRow = Extract<
  NonNullable<ListAnswer>,
  { data: unknown }
>["data"][number];

const ROW_SKELETON_KEYS = ["deletion-0", "deletion-1"];

function personLabel(person: DeletionRow["requestedBy"]): string | null {
  if (!person) return null;
  return person.name ?? (person.handle ? `@${person.handle}` : `#${person.id}`);
}

function namesOf(organizations: { name: string }[]): string {
  return organizations.map((o) => o.name).join(", ");
}

// NOTE: fazer-ai/projects#885 (docs/deletion.md). The operator's view of the scheduled deletions: the
// open ones by due date and the ones settled in the last 90 days, who asked and through which way,
// scheduling one on an owner's behalf (a request received by e-mail, with the reason kept on the
// record) and cancelling an open one. fazer-ai/projects#944: the same for an account, a person's
// request received by e-mail, looked up by handle or e-mail address.
export function AdminDeletions() {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const { showToast } = useToast();
  const [subject, setSubject] = useState<Subject>("organization");
  const [slug, setSlug] = useState("");
  const [reason, setReason] = useState("");
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  // NOTE: fazer-ai/projects#703. The section is a route of its own, so going to Organizations to
  // check an address unmounts it; a target or a reason typed and not scheduled asks first.
  const hasDraft = slug.trim() !== "" || reason.trim() !== "";
  useUnsavedChanges(hasDraft);
  const confirm = useModalController<ConfirmPayload>();
  // NOTE: the cancel of a scheduled deletion has a dialog of its own: over no draft it holds no Back
  // while its request is out, which would drop the Forward entries (Codex r21 on #996), and over a
  // draft it does, or Back reaches the draft's Discard while the cancel runs (Codex r22).
  const cancelConfirm = useModalController<ConfirmPayload>();
  // NOTE: fazer-ai/projects#985. A leave asked for while the target is looked up (a section link, Back)
  // drops the confirmation the lookup would open: the guard's Keep editing or Discard is the question
  // on screen, and nothing is scheduled without a confirmation, so Keep editing asks again on submit.
  const leaveRequests = useLeaveRequests();

  // NOTE: fazer-ai/projects#957 (docs/pagination.md). One table paged by number, the open requests
  // first and the settled ones after, read again in place after every write. The tab picks the
  // subject, so each tab lists its own requests with its own total and pages (verifier s4 on #971).
  // NOTE: the list, not the form above it, is what fits the screen when scrolled to its top.
  const listRef = useRef<HTMLDivElement>(null);
  // NOTE: fazer-ai/projects#985. The card's bottom ends the page, its padding and border included; the
  // list's own top is still what moves when the form above it grows.
  const cardRef = useRef<HTMLDivElement>(null);
  const list = usePagedList<DeletionRow, boolean>(
    async ({ page, pageSize }, signal) => {
      const { data, error } = await api.api.admin.deletions.get({
        query: { page, pageSize, subject },
        fetch: { signal },
      });
      if (error || !data || !("data" in data))
        throw new PageLoadError(error?.status ?? null);
      return {
        items: data.data,
        total: data.total,
        page: data.page,
        totalPages: data.totalPages,
        meta: data.mailEnabled,
      };
    },
    [subject],
    { pageSize: DELETIONS_PAGE_SIZE, fitTo: listRef, fitBottom: cardRef },
  );
  const rows = list.items;
  // NOTE: Codex r2 on #965. Unknown until the list answers: nothing is confirmed before the page knows
  // whether anybody will be e-mailed.
  const mailEnabled = list.meta ?? null;
  const load = list.reload;

  const canSubmit =
    slug.trim() !== "" &&
    reason.trim() !== "" &&
    !saving &&
    mailEnabled !== null;

  const lostAnswer = () => {
    showToast(
      t("admin.deletions.lostAnswer", "No answer from the server."),
      "error",
      {
        description: t(
          "admin.deletions.lostAnswerHint",
          "The list was reloaded: check it before trying again.",
        ),
      },
    );
    void load();
  };

  // NOTE: the organization is looked up first and shown in the confirmation by name, address and
  // members; the request then names it by id with the address, so an address released and taken by
  // another organization while the dialog is open schedules nothing (the server answers 404).
  const schedule = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    if (subject === "account") {
      await scheduleAccount();
      return;
    }
    const leavesBefore = leaveRequests();
    setSaving(true);
    setFormError("");
    let target: Extract<NonNullable<LookupAnswer>, { id: string }>;
    try {
      const { data, error } = await api.api.admin.deletions
        .organizations({ slug: slug.trim() })
        .get();
      if (error || !data || !("id" in data)) {
        setFormError(
          error
            ? apiErrorMessage(
                t,
                error,
                t(
                  "admin.deletions.scheduleFailed",
                  "Could not schedule the deletion.",
                ),
              )
            : t(
                "admin.deletions.scheduleFailed",
                "Could not schedule the deletion.",
              ),
        );
        return;
      }
      if (!data.available) {
        setFormError(
          t(
            "admin.deletions.unavailable",
            "This organization cannot be deleted here.",
          ),
        );
        return;
      }
      target = data;
    } catch {
      setFormError(
        t("admin.deletions.scheduleFailed", "Could not schedule the deletion."),
      );
      return;
    } finally {
      setSaving(false);
    }
    if (leaveRequests() !== leavesBefore) return;
    confirm.open({
      title: t(
        "admin.deletions.scheduleTitleNamed",
        "Schedule the deletion of {{name}} (/{{slug}})?",
        { name: target.name, slug: target.slug },
      ),
      // NOTE: Codex r1 and r2 on #965. With no e-mail on this instance nobody is told, and the dialog
      // says that instead of the e-mail.
      message: mailEnabled
        ? t(
            "admin.deletions.scheduleMessageMembers",
            "{{name}} has {{count}} members. In 30 days every project, task, comment and file of the organization is deleted for good. Its owners get an e-mail now and can cancel until then. Everyone in it, the owners included, is asked, in the app and by e-mail, to export their own Pessoal.",
            { name: target.name, count: target.members },
          )
        : t(
            "admin.deletions.scheduleMessageMembersNoMail",
            "{{name}} has {{count}} members. In 30 days every project, task, comment and file of the organization is deleted for good. Its owners can cancel until then. This instance sends no e-mail, so tell them yourself. Everyone in it, the owners included, is asked in the app to export their own Pessoal.",
            { name: target.name, count: target.members },
          ),
      confirmLabel: t("admin.deletions.scheduleConfirm", "Schedule deletion"),
      danger: true,
      onConfirm: async () => {
        setSaving(true);
        setFormError("");
        try {
          const answer = await api.api.admin.deletions.organizations
            .post({
              slug: target.slug,
              orgId: target.id,
              reason: reason.trim(),
            })
            .catch(() => null);
          // NOTE: no answer or a server failure (Eden answers a dropped connection as an error, not a
          // throw): the change may have landed, so the dialog closes onto the reloaded list instead
          // of offering the same confirmation again.
          if (
            !answer ||
            (answer.error && (answer.error.status as number) >= 500)
          ) {
            lostAnswer();
            return;
          }
          const { error } = answer;
          if (error) {
            // NOTE: the dialog stays open on a failure (a rejected confirm), so a retry is one
            // click, not a new lookup.
            showToast(
              apiErrorMessage(
                t,
                error,
                t(
                  "admin.deletions.scheduleFailed",
                  "Could not schedule the deletion.",
                ),
              ),
              "error",
            );
            throw new Error("schedule failed");
          }
          setSlug("");
          setReason("");
          showToast(
            t("admin.deletions.scheduled", "Deletion scheduled"),
            "success",
          );
          // NOTE: the banner of this page reads the operator's own organization, which may be the one
          // just changed.
          announceOrganizationDeletionChanged();
          await load();
        } finally {
          setSaving(false);
        }
      },
    });
  };

  // NOTE: the account is looked up first and shown in the confirmation by name, handle and address,
  // with the organizations that go with it; the request then names it by id with the handle, so a
  // handle changed while the dialog is open schedules nothing (the server answers 404). What would
  // refuse it (an organization left with no owner, a deletion already open) is said before the dialog.
  const scheduleAccount = async () => {
    const leavesBefore = leaveRequests();
    setSaving(true);
    setFormError("");
    let target: AccountTarget;
    try {
      const { data, error } = await api.api.admin.deletions.accounts.get({
        query: { q: slug.trim() },
      });
      if (error || !data || !("id" in data)) {
        setFormError(
          error
            ? apiErrorMessage(
                t,
                error,
                t(
                  "admin.deletions.scheduleFailed",
                  "Could not schedule the deletion.",
                ),
              )
            : t(
                "admin.deletions.scheduleFailed",
                "Could not schedule the deletion.",
              ),
        );
        return;
      }
      if (data.deletion) {
        setFormError(
          t(
            "admin.deletions.accountAlreadyScheduled",
            "The deletion of this account is already scheduled, for {{date}}.",
            { date: formatDate(data.deletion.dueAt, i18n.language, timezone) },
          ),
        );
        return;
      }
      if (data.blockers.length > 0) {
        // NOTE: fazer-ai/projects#1610. Nobody in a suspended organization can become its owner, so
        // each kind is named with what the operator can do about it.
        const active = data.blockers.filter((o) => !o.suspended);
        const suspended = data.blockers.filter((o) => o.suspended);
        const { handle } = data;
        setFormError(
          [
            active.length > 0 &&
              t(
                "admin.deletions.accountBlocked",
                "@{{handle}} is the only owner of organizations that have other people in them: {{names}}. Someone else must be an owner of each, or its deletion scheduled, before the account's deletion.",
                { handle, names: namesOf(active) },
              ),
            suspended.length > 0 &&
              t(
                "admin.deletions.accountBlockedSuspended",
                "@{{handle}} is the only owner of suspended organizations: {{names}}. Reactivate each one, or schedule its deletion, before the account's deletion.",
                { handle, names: namesOf(suspended) },
              ),
          ]
            .filter(Boolean)
            .join(" "),
        );
        return;
      }
      target = data;
    } catch {
      setFormError(
        t("admin.deletions.scheduleFailed", "Could not schedule the deletion."),
      );
      return;
    } finally {
      setSaving(false);
    }
    const goesWith =
      target.goesWith.length > 0
        ? ` ${t(
            "admin.deletions.accountGoesWith",
            "These organizations, where the person is alone, are deleted with the account, with all their content: {{names}}.",
            { names: namesOf(target.goesWith) },
          )}`
        : "";
    if (leaveRequests() !== leavesBefore) return;
    confirm.open({
      title: t(
        "admin.deletions.scheduleAccountTitle",
        "Schedule the deletion of {{name}} (@{{handle}})?",
        { name: target.name ?? target.handle, handle: target.handle },
      ),
      message: `${
        mailEnabled
          ? t(
              "admin.deletions.scheduleAccountMessage",
              "The account of {{email}}. In 30 days the person's name, e-mail, ways of signing in, photo and preferences are deleted for good, and what they wrote in organizations with other people stays, signed as a deleted account. The person gets an e-mail now and can cancel until then.",
              { email: target.email ?? `@${target.handle}` },
            )
          : t(
              "admin.deletions.scheduleAccountMessageNoMail",
              "The account of {{email}}. In 30 days the person's name, e-mail, ways of signing in, photo and preferences are deleted for good, and what they wrote in organizations with other people stays, signed as a deleted account. The person can cancel until then. This instance sends no e-mail, so tell them yourself.",
              { email: target.email ?? `@${target.handle}` },
            )
      }${goesWith}`,
      confirmLabel: t("admin.deletions.scheduleConfirm", "Schedule deletion"),
      danger: true,
      onConfirm: async () => {
        setSaving(true);
        setFormError("");
        try {
          const answer = await api.api.admin.deletions.accounts
            .post({
              userId: target.id,
              handle: target.handle,
              reason: reason.trim(),
              goesWith: target.goesWith.map((o) => o.id),
            })
            .catch(() => null);
          if (
            !answer ||
            (answer.error && (answer.error.status as number) >= 500)
          ) {
            lostAnswer();
            return;
          }
          const { error } = answer;
          // NOTE: fazer-ai/projects#1603. This confirmation names the organizations it was opened with,
          // so it closes: the next one looks the account up again and names the current ones.
          if (
            (error?.value as { code?: string } | undefined)?.code ===
            "account_deletion_goes_with_changed"
          ) {
            setFormError(
              t(
                "admin.deletions.goesWithChanged",
                "The organizations deleted with this account changed, and nothing was scheduled. Schedule it again to see the current list.",
              ),
            );
            return;
          }
          if (error) {
            showToast(
              apiErrorMessage(
                t,
                error,
                t(
                  "admin.deletions.scheduleFailed",
                  "Could not schedule the deletion.",
                ),
              ),
              "error",
            );
            throw new Error("schedule failed");
          }
          setSlug("");
          setReason("");
          showToast(
            t("admin.deletions.scheduled", "Deletion scheduled"),
            "success",
          );
          // NOTE: Codex r1 on #965. The operator may be the person: the banner reads their own account.
          announceAccountDeletionChanged();
          await load();
        } finally {
          setSaving(false);
        }
      },
    });
  };

  const rowTitle = (row: DeletionRow) =>
    row.subject === "account"
      ? row.account?.handle
        ? (row.account.name ?? `@${row.account.handle}`)
        : t("admin.deletions.accountGone", "Deleted account #{{id}}", {
            id: row.account?.id ?? "-",
          })
      : (row.name ?? "-");

  const requestCancel = (row: DeletionRow) =>
    cancelConfirm.open({
      title: t(
        "admin.deletions.cancelTitle",
        "Cancel the deletion of {{name}}?",
        { name: rowTitle(row) },
      ),
      message:
        row.subject === "account"
          ? mailEnabled
            ? t(
                "admin.deletions.cancelAccountMessage",
                "The account stays as it is, and the person gets an e-mail saying the deletion was cancelled.",
              )
            : t(
                "admin.deletions.cancelAccountMessageNoMail",
                "The account stays as it is. This instance sends no e-mail, so tell the person the deletion was cancelled.",
              )
          : mailEnabled
            ? t(
                "admin.deletions.cancelMessage",
                "The organization stays as it is, and its owners get an e-mail saying the deletion was cancelled.",
              )
            : t(
                "admin.deletions.cancelMessageNoMail",
                "The organization stays as it is. This instance sends no e-mail, so tell its owners the deletion was cancelled.",
              ),
      confirmLabel: t("admin.deletions.cancelConfirm", "Cancel deletion"),
      cancelLabel: t("common.goBack", "Go back"),
      onConfirm: async () => {
        const answer = await api.api.admin
          .deletions({ id: row.id })
          .delete()
          .catch(() => null);
        if (
          !answer ||
          (answer.error && (answer.error.status as number) >= 500)
        ) {
          lostAnswer();
          return;
        }
        const { error } = answer;
        if (error?.status === 404 || error?.status === 409) {
          // NOTE: settled meanwhile (an owner cancelled it, or the purge started) or, on a 409, an
          // organization with no owner left (fazer-ai/projects#1633): nothing to retry, so the dialog
          // closes and the list shows what it is now.
          const gone = t(
            "admin.deletions.cancelGone",
            "This request can no longer be cancelled. The list was reloaded.",
          );
          showToast(
            error.status === 409 ? apiErrorMessage(t, error, gone) : gone,
            "error",
          );
          await load();
          return;
        }
        if (error) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t(
                "admin.deletions.cancelFailed",
                "Could not cancel the deletion.",
              ),
            ),
            "error",
          );
          throw new Error("cancel failed");
        }
        showToast(
          t("admin.deletions.canceled", "Deletion cancelled"),
          "success",
        );
        if (row.subject === "account") announceAccountDeletionChanged();
        else announceOrganizationDeletionChanged();
        await load();
      },
    });

  // t('admin.deletions.status.scheduled', 'Scheduled')
  // t('admin.deletions.status.canceled', 'Cancelled')
  // t('admin.deletions.status.executed', 'Deleted')
  // t('admin.deletions.status.deleting', 'Being deleted')
  // t('admin.deletions.via.web', '{{name}} (in the app)')
  // t('admin.deletions.via.api', '{{name}} (through the API)')
  // t('admin.deletions.via.mcp', '{{name}} (through MCP)')
  const statusLabel = (row: DeletionRow) =>
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments
    t(`admin.deletions.status.${row.status}`);

  return (
    <Card ref={cardRef}>
      <h2 className="font-semibold text-text-primary">
        {t("admin.deletions.title", "Scheduled deletions")}
      </h2>
      <p className="mt-1 mb-4 text-sm text-text-muted">
        {t(
          "admin.deletions.hint",
          "Organizations and accounts whose deletion was asked for, and the ones cancelled or deleted in the last 90 days. A request received by e-mail is scheduled here, on the behalf of the owner or of the person.",
        )}
      </p>
      <Tabs
        aria-label={t("admin.deletions.subject", "What to delete")}
        items={[
          {
            key: "organization",
            label: t("admin.deletions.subjectOrganization", "Organization"),
            icon: Building2,
          },
          {
            key: "account",
            label: t("admin.deletions.subjectAccount", "Account"),
            icon: UserRound,
          },
        ]}
        value={subject}
        onChange={(key) => {
          // NOTE: fazer-ai/projects#1630. The tabs answer a click on the open one too.
          if (saving || key === subject) return;
          setSubject(key as Subject);
          setSlug("");
          // NOTE: Codex r2 on #965. A reason is about one request: it never carries to the other tab.
          setReason("");
          setFormError("");
        }}
        className="mb-3"
      >
        <form
          onSubmit={(event) => void schedule(event)}
          className="mb-4 flex flex-col gap-3"
        >
          <FormField
            label={
              subject === "account"
                ? t("admin.deletions.accountQuery", "Username or e-mail")
                : t("admin.deletions.slug", "Organization's address")
            }
            required
          >
            <Input
              value={slug}
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
              onChange={(e) => {
                setSlug(e.target.value);
                setFormError("");
              }}
            />
          </FormField>
          <FormField
            label={t("admin.deletions.reason", "Reason")}
            helperText={
              subject === "account"
                ? t(
                    "admin.deletions.reasonHintAccount",
                    "How the request arrived, with no name or address, which the deletion erases: for example, request by e-mail on 20/11, ticket 4821.",
                  )
                : t(
                    "admin.deletions.reasonHint",
                    "Who asked and how, for example: request by e-mail from the owner on 20/11.",
                  )
            }
            error={formError || null}
            required
          >
            <Textarea
              value={reason}
              maxLength={DELETION_REASON_MAX_LENGTH}
              rows={2}
              disabled={saving}
              onChange={(e) => {
                setReason(e.target.value);
                setFormError("");
              }}
            />
          </FormField>
          <div className="flex justify-end">
            <Button
              type="submit"
              variant="danger"
              size="sm"
              loading={saving}
              disabled={!canSubmit}
            >
              {t("admin.deletions.schedule", "Schedule deletion")}
            </Button>
          </div>
        </form>
        {/* NOTE: the list follows the tab (verifier s4 on #971), so it sits in the tab's panel, which
            the selected tab names (Codex r7 on #971). */}
        <div ref={listRef}>
          {/* NOTE: the bar at the top of the list, always in this place (docs/pagination.md). */}
          <PagedListBar
            list={list}
            label={t("admin.deletions.pages", "Pages of deletions")}
            noun={(count) => t("admin.deletions.noun", "deletions", { count })}
            className="mb-2"
          />
          <PagedListBoundary
            list={list}
            skeleton={
              <div className="flex flex-col gap-2">
                {ROW_SKELETON_KEYS.map((key) => (
                  <Skeleton key={key} className="h-12 w-full" />
                ))}
              </div>
            }
            empty={
              <EmptyState
                icon={Trash2}
                title={t("admin.deletions.empty", "No deletion scheduled")}
              />
            }
          >
            <ul className="flex flex-col divide-y divide-border">
              {rows.map((row) => {
                const requester =
                  row.via === "operator"
                    ? t("admin.deletions.byOperator", "Support ({{name}})", {
                        name: personLabel(row.operator) ?? "-",
                      })
                    : // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments
                      t(`admin.deletions.via.${row.via}`, {
                        name: personLabel(row.requestedBy) ?? "-",
                      });
                return (
                  <li
                    key={row.id}
                    data-page-row
                    className="flex flex-wrap items-center gap-3 py-3"
                  >
                    <div
                      data-row-column
                      className="flex min-w-0 flex-1 basis-64 flex-col gap-1"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        {/* NOTE: a name with no space wraps inside its column instead of running
                            under Cancel (Codex r10 on #986). */}
                        <span
                          data-row-title
                          className="min-w-0 font-medium wrap-anywhere text-text-primary"
                        >
                          {rowTitle(row)}
                        </span>
                        {row.subject === "account"
                          ? row.account?.handle &&
                            row.account.name && (
                              <span className="text-sm text-text-muted">
                                {`@${row.account.handle}`}
                              </span>
                            )
                          : row.slug && (
                              <span className="text-sm text-text-muted">
                                /{row.slug}
                              </span>
                            )}
                        <Badge variant="secondary">
                          {row.subject === "account"
                            ? t("admin.deletions.subjectAccount", "Account")
                            : t(
                                "admin.deletions.subjectOrganization",
                                "Organization",
                              )}
                        </Badge>
                        <Badge
                          variant={
                            row.status === "scheduled"
                              ? "warning"
                              : row.status === "executed" ||
                                  row.status === "deleting"
                                ? "error"
                                : "secondary"
                          }
                        >
                          {statusLabel(row)}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-text-muted">
                        {row.requestedAs && (
                          <span className="min-w-0 wrap-anywhere">
                            {t(
                              "admin.deletions.requestedAs",
                              "When requested: {{name}} /{{slug}}",
                              {
                                name: row.requestedAs.name ?? "-",
                                slug: row.requestedAs.slug ?? "-",
                              },
                            )}
                          </span>
                        )}
                        {/* NOTE: a requester's name and a reason may be one word longer than the
                            column (a pasted ticket URL): each breaks inside it. */}
                        <span className="min-w-0 wrap-anywhere">
                          {t(
                            "admin.deletions.requested",
                            "Asked by {{name}} on {{date}}",
                            {
                              name: requester,
                              date: formatDate(
                                row.requestedAt,
                                i18n.language,
                                timezone,
                              ),
                            },
                          )}
                        </span>
                        {/* NOTE: and so may the name of who cancelled it (Codex r17 on #986). */}
                        <span className="min-w-0 wrap-anywhere">
                          {row.status === "executed"
                            ? // NOTE: fazer-ai/projects#944. A carried-out request keeps its due date beside when it ran,
                              // as the record of what was asked.
                              t(
                                "admin.deletions.executedOnDue",
                                "Due on {{due}}, deleted on {{date}}",
                                {
                                  due: formatDate(
                                    row.dueAt,
                                    i18n.language,
                                    timezone,
                                  ),
                                  date: formatDate(
                                    row.executedAt,
                                    i18n.language,
                                    timezone,
                                  ),
                                },
                              )
                            : row.status === "canceled"
                              ? t(
                                  "admin.deletions.canceledOnBy",
                                  "Cancelled on {{date}} by {{name}}",
                                  {
                                    date: formatDate(
                                      row.canceledAt,
                                      i18n.language,
                                      timezone,
                                    ),
                                    name:
                                      row.canceledVia === "operator"
                                        ? t(
                                            "admin.deletions.byOperator",
                                            "Support ({{name}})",
                                            {
                                              name:
                                                personLabel(row.canceledBy) ??
                                                "-",
                                            },
                                          )
                                        : (personLabel(row.canceledBy) ?? "-"),
                                  },
                                )
                              : t("admin.deletions.dueOn", "Due on {{date}}", {
                                  date: formatDate(
                                    row.dueAt,
                                    i18n.language,
                                    timezone,
                                  ),
                                })}
                        </span>
                        {row.objectsPending && (
                          <span className="text-warning">
                            {t(
                              "admin.deletions.objectsPending",
                              "Files still being deleted from storage",
                            )}
                          </span>
                        )}
                        {row.objectsBucketChanged && (
                          <span className="text-warning">
                            {t(
                              "admin.deletions.bucketChanged",
                              "Paused: the files are in {{stored}}, and storage now points at {{current}}. Point the ATTACHMENTS_S3_* settings back at the first one for the deletion to go on.",
                              row.objectsBucketChanged,
                            )}
                          </span>
                        )}
                        {row.reason && (
                          <span className="min-w-0 wrap-anywhere">
                            {row.reason}
                          </span>
                        )}
                      </div>
                    </div>
                    {row.status === "scheduled" && (
                      <Button
                        variant="secondary"
                        size="sm"
                        // NOTE: Codex r3 on #965. Not while a lookup is pending: its answer opens the shared
                        // dialog, and would swap a cancel the operator opened for a schedule of someone else.
                        disabled={saving}
                        onClick={() => requestCancel(row)}
                      >
                        {t("admin.deletions.cancel", "Cancel")}
                      </Button>
                    )}
                  </li>
                );
              })}
              {/* NOTE: a dash where a row shows its name, its state and its action. */}
              <PageFillerRows
                as="li"
                className="gap-3"
                fields={
                  <>
                    <span className="flex flex-1 gap-2">
                      <FillerDash />
                      <FillerDash />
                    </span>
                    <FillerDash className="pr-2" />
                  </>
                }
              />
            </ul>
          </PagedListBoundary>
        </div>
      </Tabs>
      <ConfirmDialog modal={confirm} holdsBackWhileBusy />
      <ConfirmDialog modal={cancelConfirm} holdsBackWhileBusy={hasDraft} />
    </Card>
  );
}
