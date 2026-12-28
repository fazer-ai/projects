import { Building2, Search, ShieldBan, ShieldCheck } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { EmptyState } from "@/client/components/EmptyState";
import { FormField } from "@/client/components/FormField";
import {
  Modal,
  type ModalController,
  useModalController,
} from "@/client/components/Modal";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { Skeleton } from "@/client/components/Skeleton";
import { Textarea } from "@/client/components/Textarea";
import { TimeCell } from "@/client/components/TimeCell";
import { useToast } from "@/client/components/Toast";
import { useMemberOrganizations } from "@/client/contexts/AuthContext";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/utils";
import { ORGANIZATIONS_PAGE_SIZE } from "@/shared/page-limits";
import {
  ORGANIZATION_SEARCH_MAX_LENGTH,
  SUSPENSION_REASON_MAX_LENGTH,
} from "@/shared/text-limits";

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). The instance operator's list of
// organizations on the Admin page, with its search, the Suspend action (an internal reason is
// required) and Reactivate. Every edition carries it.

type OrganizationsResponse = Awaited<
  ReturnType<typeof api.api.admin.organizations.get>
>["data"];
type AdminOrganization = Extract<
  NonNullable<OrganizationsResponse>,
  { organizations: unknown }
>["organizations"][number];

const SEARCH_DEBOUNCE_MS = 300;
const ROW_SKELETON_KEYS = ["org-row-0", "org-row-1", "org-row-2"];

export function AdminOrganizations() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [search, setSearch] = useState("");
  // NOTE: the search the list was asked with: typing changes `search` at once and `query` after the
  // debounce, so each keystroke does not start the list over.
  const [query, setQuery] = useState("");
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suspendModal = useModalController<AdminOrganization>();
  // NOTE: Codex r25 on #895. A suspension the list shows of an organization the operator is in, and
  // the device does not know of yet (another operator suspended it), tells the device as the Suspend
  // action does: the switcher marks it and its offline copy goes.
  const memberOrganizations = useMemberOrganizations();
  const unmarkedRef = useRef(new Set<string>());
  unmarkedRef.current = new Set(
    memberOrganizations.filter((o) => !o.suspended).map((o) => o.id),
  );
  const confirmReactivate = useModalController<ConfirmPayload>();

  // NOTE: fazer-ai/projects#957 (docs/pagination.md). A table paged by number, a new search starting
  // from the first page.
  const sectionRef = useRef<HTMLDivElement>(null);
  const list = usePagedList<AdminOrganization>(
    async ({ page, pageSize }, signal) => {
      const { data, error } = await api.api.admin.organizations.get({
        query: { page, pageSize, search: query || undefined },
        fetch: { signal },
      });
      if (error || !data || !("organizations" in data))
        throw new PageLoadError(error?.status ?? null);
      return {
        items: data.organizations,
        total: data.total,
        page: data.page,
        totalPages: data.totalPages,
      };
    },
    [query],
    { pageSize: ORGANIZATIONS_PAGE_SIZE, fitTo: sectionRef },
  );
  const organizations = list.items;
  // NOTE: only rows the list accepted tell the device: an answer to a search the operator already
  // left, or from before a reactivation, never marks an organization (Codex r1 on #971). Each page is
  // its own answer, so a row the list shows is one it just read.
  // NOTE: a membership told and not yet seen marked is not told again (the check it started is still
  // pending), and one seen marked drops out: if a failed session read puts its cached copy back
  // unmarked, the next answer that shows the suspension tells the device again (Codex r25 on #971).
  const toldRef = useRef(new Set<string>());
  for (const id of toldRef.current)
    if (!unmarkedRef.current.has(id)) toldRef.current.delete(id);
  useEffect(() => {
    for (const row of organizations) {
      if (!row.suspension || !unmarkedRef.current.has(row.id)) continue;
      if (toldRef.current.has(row.id)) continue;
      toldRef.current.add(row.id);
      window.dispatchEvent(
        new CustomEvent("organization:suspended", {
          detail: { organizationId: row.id },
        }),
      );
    }
  }, [organizations]);

  const cancelPendingSearch = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
  }, []);
  useEffect(() => cancelPendingSearch, [cancelPendingSearch]);

  const reloadCurrent = () => list.reload();

  const requestReactivate = (organization: AdminOrganization) => {
    confirmReactivate.open({
      title: t("admin.organizations.reactivateTitle", "Reactivate {{name}}?", {
        name: organization.name,
      }),
      message: t(
        "admin.organizations.reactivateMessage",
        "Members, agents and integrations immediately regain the access they had before suspension.",
      ),
      confirmLabel: t("admin.organizations.reactivate", "Reactivate"),
      onConfirm: async () => {
        // NOTE: a request that rejects (the connection dropped while reading the answer) is a failure
        // too, with an unknown outcome: the toast says so and the list is read again, so the row shows
        // what the server holds before a retry (Codex r1 on #895).
        let error: { value?: unknown } | null = null;
        let failed = false;
        try {
          ({ error } = await api.api.admin
            .organizations({ id: organization.id })
            .suspension.delete());
          failed = error !== null;
        } catch {
          failed = true;
        }
        if (failed) {
          void reloadCurrent();
          showToast(
            apiErrorMessage(
              t,
              error,
              t(
                "admin.organizations.reactivateFailed",
                "Could not reactivate the organization",
              ),
            ),
            "error",
          );
          throw new Error("reactivate failed");
        }
        showToast(
          t("admin.organizations.reactivated", "{{name}} reactivated", {
            name: organization.name,
          }),
          "success",
        );
        void reloadCurrent();
      },
    });
  };

  const statusOf = (organization: AdminOrganization) =>
    organization.suspension ? (
      // NOTE: the full width, so a long word in the reason breaks at the row's edge and does not widen it.
      <div className="flex w-full flex-col gap-1">
        <Badge variant="warning" className="self-start">
          {t("organizations.suspended.badge", "Suspended")}
        </Badge>
        <span className="text-xs break-all text-text-secondary">
          {organization.suspension.by
            ? t("admin.organizations.suspendedBy", "By {{who}}", {
                who:
                  organization.suspension.by.name ??
                  organization.suspension.by.email ??
                  "",
              })
            : null}{" "}
          <TimeCell value={organization.suspension.at} />
        </span>
        {organization.suspension.reason && (
          <span className="text-xs break-words text-text-muted">
            {organization.suspension.reason}
          </span>
        )}
      </div>
    ) : (
      <Badge variant="success">
        {t("admin.organizations.active", "Active")}
      </Badge>
    );
  const actionOf = (organization: AdminOrganization) =>
    organization.suspension ? (
      <Button
        variant="secondary"
        size="sm"
        onClick={() => requestReactivate(organization)}
      >
        <ShieldCheck aria-hidden="true" />
        {t("admin.organizations.reactivate", "Reactivate")}
      </Button>
    ) : organization.id === "1" ? null : (
      <Button
        variant="danger"
        size="sm"
        onClick={() => suspendModal.open(organization)}
      >
        <ShieldBan aria-hidden="true" />
        {t("admin.organizations.suspend", "Suspend")}
      </Button>
    );

  return (
    <Card ref={sectionRef} className="@container/organizations">
      <h2 className="font-semibold text-text-primary">
        {t("admin.organizations.title", "Organizations")}
      </h2>
      <p className="mt-1 mb-4 text-sm text-text-muted">
        {t(
          "admin.organizations.hint",
          "Suspending an organization blocks all access to it until it is reactivated.",
        )}
      </p>
      {/* NOTE: the bar beside the search when the card is 64rem wide, its count right after the search,
          and on a line of its own below it under that, by the card's width only, so "Next" never moves
          (docs/pagination.md). */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative basis-full @5xl:w-[22rem] @5xl:flex-none @5xl:basis-auto">
          <Search
            className="absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-text-muted"
            aria-hidden="true"
          />
          <input
            type="text"
            value={search}
            // NOTE: the server's limit on `search` (Codex r11 on #895).
            maxLength={ORGANIZATION_SEARCH_MAX_LENGTH}
            onChange={(event) => {
              const value = event.target.value;
              setSearch(value);
              cancelPendingSearch();
              debounceRef.current = setTimeout(
                () => setQuery(value.trim()),
                SEARCH_DEBOUNCE_MS,
              );
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              cancelPendingSearch();
              if (search.trim() === query) list.reload();
              else setQuery(search.trim());
            }}
            placeholder={t(
              "admin.organizations.search",
              "Search organizations by name or address...",
            )}
            aria-label={t(
              "admin.organizations.search",
              "Search organizations by name or address...",
            )}
            className="h-8 w-full rounded-md border border-border-hover bg-bg-tertiary pr-3 pl-8 text-sm text-text-primary placeholder-text-placeholder transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none"
          />
        </div>
        <PagedListBar
          list={list}
          label={t("admin.organizations.pages", "Pages of organizations")}
          noun={(count) =>
            t("admin.organizations.noun", "organizations", { count })
          }
          className="basis-full @5xl:min-w-0 @5xl:flex-1 @5xl:basis-0"
        />
      </div>
      <PagedListBoundary
        list={list}
        errorLabel={t(
          "admin.organizations.loadError",
          "Could not load the organizations.",
        )}
        skeleton={
          <div className="space-y-3 py-2">
            {ROW_SKELETON_KEYS.map((key) => (
              <Skeleton key={key} className="h-11 w-full" />
            ))}
          </div>
        }
        empty={
          <EmptyState
            icon={Building2}
            title={t(
              "admin.organizations.empty",
              "No organization matches this search.",
            )}
          />
        }
      >
        {/* NOTE: fazer-ai/projects#1301, as in Users. The table needs 160 spacing steps (640 px compact, 768 px
            comfortable): below 48rem of the card's own width, never the window's, the organizations are
            a list, so nothing scrolls sideways and the action stays in view. The one this width hides
            measures 0 and is left out of the page's fit. */}
        <ul className="flex flex-col @min-[48rem]/organizations:hidden">
          {organizations.map((organization) => (
            <li
              key={organization.id}
              data-page-row
              className="flex items-start justify-between gap-3 border-t border-border/50 py-3 text-sm first:border-t-0 first:pt-0"
            >
              <div className="flex min-w-0 flex-col items-start gap-2">
                <div className="wrap-anywhere">
                  <span className="block text-text-primary">
                    {organization.name}
                  </span>
                  <span className="block text-xs text-text-muted">
                    /{organization.slug}
                  </span>
                </div>
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
                  <span>
                    {t("admin.organizations.members", "Members")}{" "}
                    {organization.members}
                  </span>
                  <span className="flex min-w-0 gap-1">
                    {t("admin.createdAt", "Created")}
                    <TimeCell value={organization.createdAt} />
                  </span>
                </div>
                {statusOf(organization)}
              </div>
              {actionOf(organization)}
            </li>
          ))}
          <PageFillerRows
            as="li"
            className="flex-col items-start justify-center gap-2 border-t"
            fields={
              <>
                <FillerDash />
                <FillerDash />
              </>
            }
          />
        </ul>
        <div className="relative hidden overflow-x-auto @min-[48rem]/organizations:block">
          {/* NOTE: fixed columns, so a page of other names never moves them. */}
          <table className="w-full min-w-160 table-fixed text-sm">
            <colgroup>
              <col className="w-[30%]" />
              <col className="w-[12%]" />
              <col className="w-[16%]" />
              <col className="w-[24%]" />
              <col className="w-[18%]" />
            </colgroup>
            <thead>
              <tr className="border-b border-border text-left">
                <th className="px-2 py-3 font-medium text-text-secondary">
                  {t("admin.organizations.name", "Organization")}
                </th>
                <th className="px-2 py-3 font-medium text-text-secondary">
                  {t("admin.organizations.members", "Members")}
                </th>
                <th className="px-2 py-3 font-medium text-text-secondary">
                  {t("admin.createdAt", "Created")}
                </th>
                <th className="px-2 py-3 font-medium text-text-secondary">
                  {t("admin.organizations.status", "Status")}
                </th>
                <th className="px-2 py-3 font-medium text-text-secondary">
                  {t("admin.actions", "Actions")}
                </th>
              </tr>
            </thead>
            <tbody>
              {organizations.map((organization) => (
                <tr
                  key={organization.id}
                  data-page-row
                  className="border-b border-border/50 align-top hover:bg-bg-tertiary/50"
                >
                  <td className="px-2 py-3 break-words">
                    <span className="block text-text-primary">
                      {organization.name}
                    </span>
                    <span className="block text-xs text-text-muted">
                      /{organization.slug}
                    </span>
                  </td>
                  <td className="px-2 py-3 text-text-secondary">
                    {organization.members}
                  </td>
                  <td className="px-2 py-3 text-text-secondary">
                    <TimeCell value={organization.createdAt} />
                  </td>
                  <td className="px-2 py-3">{statusOf(organization)}</td>
                  <td className="px-2 py-3">{actionOf(organization)}</td>
                </tr>
              ))}
              <PageFillerRows as="tr" columns={5} />
            </tbody>
          </table>
        </div>
      </PagedListBoundary>
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <SuspendOrganizationModal
        modal={suspendModal}
        onSuspended={() => void reloadCurrent()}
        // NOTE: Codex r20 and r31 on #895. A failed answer whose suspension did commit shows in the list
        // read again, which tells the device itself, with that read's sending time.
        onFailed={() => void reloadCurrent()}
      />
      <ConfirmDialog modal={confirmReactivate} />
    </Card>
  );
}

function SuspendOrganizationModal({
  modal,
  onSuspended,
  onFailed,
}: {
  modal: ModalController<AdminOrganization>;
  onSuspended: () => void;
  // NOTE: a failed answer may still have suspended it (a lost response, `already_suspended`): the list
  // is read again behind the dialog, so the row shows what the server has (Codex r6 on #895).
  onFailed: (organizationId: string) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const formId = useId();
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const organization = modal.payload;

  // NOTE: reset during the render that opens the modal, so the previous reason never shows again.
  const [wasOpen, setWasOpen] = useState(modal.isOpen);
  if (modal.isOpen !== wasOpen) {
    setWasOpen(modal.isOpen);
    if (modal.isOpen) {
      setReason("");
      setSubmitting(false);
      setFormError(null);
    }
  }

  const blank = reason.trim() === "";

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!organization || blank || submitting) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const { error } = await api.api.admin
        .organizations({ id: organization.id })
        .suspension.post({ reason: reason.trim() });
      if (error) {
        setFormError(
          apiErrorMessage(
            t,
            error,
            t(
              "admin.organizations.suspendFailed",
              "Could not suspend the organization",
            ),
          ),
        );
        setSubmitting(false);
        onFailed(organization.id);
        return;
      }
      showToast(
        t("admin.organizations.suspended", "{{name}} suspended", {
          name: organization.name,
        }),
        "success",
      );
      // NOTE: still busy through the exit animation (docs/modals.md), reset on the next open, so a
      // second click while it closes sends no second suspension (Codex r1 on #895).
      modal.close();
      // NOTE: Codex r12 on #895. The operator's own device learns it too, the way a refusal naming the
      // organization tells it: the switcher marks it and its offline copy goes, the page's kept.
      window.dispatchEvent(
        new CustomEvent("organization:suspended", {
          detail: { organizationId: organization.id },
        }),
      );
      onSuspended();
    } catch {
      setFormError(
        t(
          "admin.organizations.suspendFailed",
          "Could not suspend the organization",
        ),
      );
      setSubmitting(false);
      onFailed(organization.id);
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("admin.organizations.suspendTitle", "Suspend {{name}}?", {
        name: organization?.name ?? "",
      })}
      description={t(
        "admin.organizations.suspendDescription",
        "Members, agents and integrations lose access until you reactivate the organization. Everything on the server is kept, but changes members made offline and have not synced yet may be discarded.",
      )}
      size="sm"
      closeDisabled={submitting}
      // NOTE: Codex r20 on #895. Still dirty while the request is in flight, so Back cannot leave with
      // the reason typed; the close after a success is programmatic and passes the guard.
      unsavedChanges={!blank}
      footer={({ requestClose }) => (
        <div className="flex items-center justify-end gap-2">
          {formError && (
            <p role="alert" className="mr-auto text-sm text-error">
              {formError}
            </p>
          )}
          <Button variant="ghost" onClick={requestClose} disabled={submitting}>
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="danger"
            loading={submitting}
            disabled={blank || submitting}
          >
            {t("admin.organizations.suspend", "Suspend")}
          </Button>
        </div>
      )}
    >
      <form id={formId} onSubmit={handleSubmit} noValidate>
        <FormField
          label={t("admin.organizations.reason", "Internal reason")}
          helperText={t(
            "admin.organizations.reasonHelp",
            "The reason is recorded with your name and the time. The organization never sees it.",
          )}
          required
        >
          <Textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={SUSPENSION_REASON_MAX_LENGTH}
            rows={3}
            disabled={submitting}
          />
        </FormField>
      </form>
    </Modal>
  );
}
