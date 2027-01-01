import {
  Search,
  Shield,
  ShieldOff,
  UserCheck,
  UserRoundSearch,
  Users,
  UserX,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  EmptyState,
  Popover,
  Skeleton,
  Tabs,
  TimeCell,
  Tooltip,
  useModalController,
  useToast,
} from "@/client/components";
import { Avatar } from "@/client/components/Avatar";
import {
  type LimitedPerson,
  UserOrganizationLimitModal,
} from "@/client/components/admin/UserOrganizationLimit";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { useAuth } from "@/client/contexts/AuthContext";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import {
  refreshAdminPendingUsers,
  useAdminPendingUsers,
} from "@/client/lib/adminPendingUsers";
import { api } from "@/client/lib/api";
import { cn } from "@/client/lib/utils";
import { ADMIN_USERS_PAGE_SIZE } from "@/shared/page-limits";

type UsersResponse = Awaited<
  ReturnType<typeof api.api.admin.users.get>
>["data"];
type StatsResponse = Awaited<
  ReturnType<typeof api.api.admin.stats.get>
>["data"];

type AdminUser = NonNullable<UsersResponse>["users"][number];
type AdminStats = NonNullable<StatsResponse>["stats"];

// t('admin.noUsers', 'No users found')
// t('admin.demoteTooltip', 'Demote to User')
// t('admin.promoteTooltip', 'Promote to Admin')
const SEARCH_DEBOUNCE_MS = 300;
// NOTE: Static keys so the skeleton placeholders don't key off the array index.
const STATS_SKELETON_KEYS = ["stat-card-0", "stat-card-1"];
const USER_SKELETON_KEYS = [
  "user-row-0",
  "user-row-1",
  "user-row-2",
  "user-row-3",
  "user-row-4",
  "user-row-5",
];

// NOTE: fazer-ai/projects#703. The Admin's users section: the counts and the people, with the role
// change. The other sections have their own routes under AdminLayout.
export function AdminUsersPage() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { user: currentUser } = useAuth();
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [search, setSearch] = useState("");
  // NOTE: the search the list was asked with, set after the debounce (or at once on Enter, Search and
  // Clear), so a keystroke does not start the list over.
  const [query, setQuery] = useState("");
  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). The tab of the accounts waiting
  // for verification, which the operator verifies or refuses here, lives in the URL (?status=pending),
  // so the Admin's count links straight to it.
  const [searchParams, setSearchParams] = useSearchParams();
  const pendingOnly = searchParams.get("status") === "pending";
  const selectStatus = (status: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (status === "pending") next.set("status", "pending");
      else next.delete("status");
      return next;
    });
  };
  const pendingCount = useAdminPendingUsers(true) ?? 0;
  const [statsLoading, setStatsLoading] = useState(true);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmRole = useModalController<ConfirmPayload>();
  const confirmPending = useModalController<ConfirmPayload>();
  // NOTE: fazer-ai/projects#859. Null with no plans: no limit, so no exception to offer.
  const organizationLimitModal = useModalController<LimitedPerson>();
  const organizationLimitDefault = stats?.organizationLimit ?? null;

  // NOTE: `quiet` keeps the cards on screen while they are read again (the window's focus).
  // NOTE: fazer-ai/projects#1685 and #1696. An answer lands unless a newer request's already did, so
  // the totals survive a newest read that fails.
  const statsRequest = useRef(0);
  const statsShown = useRef(0);
  const fetchStats = useCallback(async (quiet = false) => {
    statsRequest.current += 1;
    const request = statsRequest.current;
    if (!quiet) setStatsLoading(true);
    try {
      const { data } = await api.api.admin.stats.get();
      if (data?.stats && request > statsShown.current) {
        statsShown.current = request;
        setStats(data.stats);
        setStatsLoading(false);
      }
    } finally {
      if (request === statsRequest.current) setStatsLoading(false);
    }
  }, []);

  // NOTE: fazer-ai/projects#957 (docs/pagination.md). A table paged by number (`usePagedList`): only
  // the answer to the newest request lands, and a new search starts from the first page.
  const usersRef = useRef<HTMLDivElement>(null);
  const users = usePagedList<AdminUser>(
    async ({ page, pageSize }, signal) => {
      const { data, error } = await api.api.admin.users.get({
        query: {
          page,
          pageSize,
          search: query || undefined,
          ...(pendingOnly ? { pending: "true" as const } : {}),
        },
        fetch: { signal },
      });
      if (error || !data) throw new PageLoadError(error?.status ?? null);
      return {
        items: data.users,
        total: data.total,
        page: data.page,
        totalPages: data.totalPages,
      };
    },
    [query, pendingOnly],
    { pageSize: ADMIN_USERS_PAGE_SIZE, fitTo: usersRef },
  );

  // NOTE: fazer-ai/projects#1053. Someone signed up, or another administrator verified or refused an
  // account, while the window was away: the list on screen is read again when it regains focus, as the
  // count is (`useAdminPendingUsers`). Not by the count moving (Codex r1 on #1077): one approval and one
  // sign-up leave it equal with different rows. `reload` supersedes a read already on its way, which
  // started before the focus and may not see the change. The totals above it with it (Codex r3 on #1077).
  const reloadUsers = users.reload;
  useEffect(() => {
    const onFocus = () => {
      void reloadUsers();
      void fetchStats(true);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reloadUsers, fetchStats]);

  useEffect(() => {
    fetchStats();
  }, [fetchStats]);

  // NOTE: every path that issues a search has to cancel the pending debounce
  // first, or the timer fires afterwards and replaces what the user just asked
  // for: clear the box and the results for the abandoned query land in it a
  // moment later, with the input showing empty. Hence one helper instead of the
  // inline clearTimeout that was easy to forget at a fourth call site.
  const cancelPendingSearch = useCallback(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = null;
  }, []);

  useEffect(() => cancelPendingSearch, [cancelPendingSearch]);

  // NOTE: the same search asked again reads the list again; a new one starts it over.
  const runSearch = (value: string) => {
    const next = value.trim();
    if (next === query) users.reload();
    else setQuery(next);
  };

  const handleSearchChange = (value: string) => {
    setSearch(value);
    cancelPendingSearch();
    debounceRef.current = setTimeout(() => {
      setQuery(value.trim());
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleSearchSubmit = () => {
    cancelPendingSearch();
    runSearch(search);
  };

  const handleClearSearch = () => {
    setSearch("");
    cancelPendingSearch();
    runSearch("");
  };

  // NOTE: promoting/demoting is a privilege change, so it asks first. The dialog
  // awaits this and stays open (busy) until it settles.
  const requestToggleRole = (user: AdminUser) => {
    const promoting = user.role !== "ADMIN";
    confirmRole.open({
      title: promoting
        ? t("admin.promoteTitle", "Promote to admin?")
        : t("admin.demoteTitle", "Demote to user?"),
      message: promoting
        ? t("admin.promoteMessage", "{{email}} will get full admin access.", {
            email: user.email,
          })
        : t("admin.demoteMessage", "{{email}} will lose admin access.", {
            email: user.email,
          }),
      confirmLabel: promoting
        ? t("admin.promote", "Promote")
        : t("admin.demote", "Demote"),
      danger: !promoting,
      onConfirm: () => handleToggleRole(user),
    });
  };

  const handleToggleRole = async (user: AdminUser) => {
    const newRole = user.role === "ADMIN" ? "USER" : "ADMIN";
    const { data, error } = await api.api.admin
      .users({ id: user.id })
      .role.patch({
        role: newRole,
      });

    // NOTE: fazer-ai/projects#1032. A 409 is a refusal a retry cannot get past (the account's address
    // never confirmed, or the organization's last active owner): the server's reason is shown and the
    // dialog closes.
    if (error?.status === 409) {
      const reason =
        error.value && typeof error.value === "object" && "error" in error.value
          ? String(error.value.error)
          : t("admin.roleUpdateFailed", "Failed to update role");
      showToast(reason, "error");
      return;
    }
    if (error) {
      showToast(t("admin.roleUpdateFailed", "Failed to update role"), "error");
      // NOTE: throwing keeps the confirmation open so the user can retry without
      // finding the row again (see ConfirmDialog).
      throw new Error("role update failed");
    }

    if (data?.user) {
      users.setItems((prev) =>
        prev.map((u) =>
          u.id === user.id ? { ...u, role: data.user.role } : u,
        ),
      );
      // NOTE: a read of the list still out was sent before the change: a new one supersedes it, so
      // it never puts the old role back (Codex r17 on #971).
      void users.reload();
      showToast(
        t("admin.roleUpdated", "Role updated to {{role}}", {
          role: newRole,
        }),
        "success",
      );
      fetchStats();
    }
  };

  // NOTE: fazer-ai/projects#1032. Verifying creates the account (its agent and membership) and lets it sign
  // in; refusing deletes the row. Both ask first, and a 409 (verified meanwhile, or a plan with no seat
  // left) or a 404 (another administrator refused it meanwhile, fazer-ai/projects#1053) shows the
  // server's reason, closes the dialog and reads the list again.
  const settlePending = async (
    user: AdminUser,
    action: "verify" | "reject",
  ) => {
    const target = api.api.admin.users({ id: user.id });
    const { error } =
      action === "verify"
        ? await target.verify.post()
        : await target.pending.delete();
    const settled = error?.status === 409 || error?.status === 404;
    if (error && !settled) {
      showToast(
        t("admin.pendingFailed", "Could not update the account"),
        "error",
      );
      throw new Error("pending account update failed");
    }
    if (error) {
      const reason =
        error.value && typeof error.value === "object" && "error" in error.value
          ? String(error.value.error)
          : t("admin.pendingFailed", "Could not update the account");
      showToast(reason, "error");
    } else {
      showToast(
        action === "verify"
          ? t("admin.pendingVerified", "{{email}} can sign in now", {
              email: user.email,
            })
          : t("admin.pendingRejected", "{{email}} was refused", {
              email: user.email,
            }),
        "success",
      );
    }
    void users.reload();
    void refreshAdminPendingUsers();
    fetchStats();
  };

  const requestPending = (user: AdminUser, action: "verify" | "reject") => {
    confirmPending.open({
      title:
        action === "verify"
          ? t("admin.verifyTitle", "Mark as verified?")
          : t("admin.rejectTitle", "Refuse this account?"),
      message:
        action === "verify"
          ? t(
              "admin.verifyMessage",
              "{{email}} will be able to sign in with the password chosen at sign-up.",
              { email: user.email },
            )
          : t(
              "admin.rejectMessage",
              "The account of {{email}} will be deleted. The address may sign up again.",
              { email: user.email },
            ),
      confirmLabel:
        action === "verify"
          ? t("admin.verify", "Verify")
          : t("admin.reject", "Refuse"),
      danger: action === "reject",
      onConfirm: () => settlePending(user, action),
    });
  };

  // NOTE: fazer-ai/projects#1112. The pieces of a user's row, drawn by the table where the card is
  // wide enough for it and by the list under that.
  const emailOf = (user: AdminUser) => (
    <span className="flex min-w-0 items-center gap-2">
      <Avatar
        name={user.name}
        email={user.email ?? ""}
        avatarUrl={user.avatarUrl}
        size="sm"
      />
      {/* NOTE: an erased account keeps its row with no address
          (docs/deletion.md): a dash, not an empty button (Codex r18 on
          #986). */}
      {user.email ? (
        <Popover
          content={user.email}
          label={t("admin.fullEmail", "Full email")}
          openOnFocus
        >
          <button
            type="button"
            data-user-email
            className="min-w-0 truncate rounded-sm text-left focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
          >
            {user.email}
          </button>
        </Popover>
      ) : (
        <span className="text-text-muted">{"-"}</span>
      )}
    </span>
  );
  const nameOf = (user: AdminUser) => (
    <span className="flex flex-wrap items-center gap-2">
      {/* NOTE: the dash stands for a missing name only when nothing else is in
          the cell, never glued to a badge. */}
      {user.name ? (
        <span className="min-w-0 break-all">{user.name}</span>
      ) : (
        !user.deactivatedAt &&
        !user.pending && <span className="min-w-0 break-all">{"-"}</span>
      )}
      {user.deactivatedAt && (
        <Badge variant="warning">{t("admin.deactivated", "Deactivated")}</Badge>
      )}
      {user.pending && (
        <Badge variant="warning">
          {t("admin.pending", "Waiting for verification")}
        </Badge>
      )}
    </span>
  );
  // NOTE: fazer-ai/projects#859. The number in force, which the tooltip tells apart from an exception.
  const organizationLimitOf = (user: AdminUser, byDefault: number) => {
    const limit = user.organizationLimit ?? byDefault;
    const label =
      user.organizationLimit == null
        ? t(
            "admin.organizationLimit.byDefault",
            "Organization limit: {{limit}} (default)",
            { limit },
          )
        : t(
            "admin.organizationLimit.exception",
            "Organization limit: {{limit}}",
            { limit },
          );
    return (
      <Tooltip content={label}>
        <button
          type="button"
          onClick={() => organizationLimitModal.open(user)}
          aria-label={label}
          className="rounded border border-border bg-bg-tertiary px-2 py-1 text-xs font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          {t("admin.organizationLimit.short", "Limit: {{limit}}", { limit })}
        </button>
      </Tooltip>
    );
  };
  const actionsOf = (user: AdminUser) => {
    const disabled = user.id === currentUser?.id && user.role === "ADMIN";
    const isAdmin = user.role === "ADMIN";
    const tooltip = disabled
      ? t("admin.cannotDemoteSelf", "Cannot demote yourself")
      : isAdmin
        ? t("admin.demoteTooltip", "Demote to User")
        : t("admin.promoteTooltip", "Promote to Admin");
    return (
      <>
        {/* NOTE: <Tooltip>, never the HTML title attribute
                (unstyled, no touch/keyboard support, collides with
                this very primitive). See AGENTS.md → Code style. */}
        {/* NOTE: aria-disabled, not the `disabled` attribute. A
                disabled button leaves the tab order, and the tooltip
                trigger IS this button, so keyboard users could never
                reach the one thing that explains why the action is
                unavailable. aria-disabled announces the state, keeps
                it focusable, and the handler below is the real guard. */}
        {user.pending ? (
          <span className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => requestPending(user, "verify")}
              className="inline-flex items-center gap-1 rounded border border-border bg-bg-tertiary px-2 py-1 text-xs font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
            >
              <UserCheck className="h-3 w-3" aria-hidden="true" />
              {t("admin.verify", "Verify")}
            </button>
            <button
              type="button"
              onClick={() => requestPending(user, "reject")}
              className="inline-flex items-center gap-1 rounded border border-border bg-bg-tertiary px-2 py-1 text-xs font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-error"
            >
              <UserX className="h-3 w-3" aria-hidden="true" />
              {t("admin.reject", "Refuse")}
            </button>
          </span>
        ) : (
          <span className="flex items-center gap-1">
            <Tooltip content={tooltip}>
              <button
                type="button"
                onClick={() => {
                  if (disabled) return;
                  requestToggleRole(user);
                }}
                aria-disabled={disabled || undefined}
                className={cn(
                  "inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs font-medium whitespace-nowrap transition-colors",
                  {
                    "bg-bg-tertiary text-text-secondary hover:bg-bg-hover hover:text-text-primary":
                      !disabled,
                    "cursor-not-allowed bg-bg-tertiary text-text-muted opacity-50":
                      disabled,
                  },
                )}
                aria-label={tooltip}
              >
                {isAdmin ? (
                  <>
                    <ShieldOff className="h-3 w-3" aria-hidden="true" />
                    {t("admin.demote", "Demote")}
                  </>
                ) : (
                  <>
                    <Shield className="h-3 w-3" aria-hidden="true" />
                    {t("admin.promote", "Promote")}
                  </>
                )}
              </button>
            </Tooltip>
            {organizationLimitDefault !== null &&
              organizationLimitOf(user, organizationLimitDefault)}
          </span>
        )}
      </>
    );
  };

  return (
    <div className="flex flex-col gap-6">
      {statsLoading ? (
        <div
          className="grid grid-cols-1 gap-4 sm:grid-cols-2"
          role="status"
          aria-label={t("common.loading", "Loading...")}
        >
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          {STATS_SKELETON_KEYS.map((key) => (
            <Card key={key} className="flex items-center gap-4">
              <Skeleton className="h-12 w-12 rounded-lg" />
              <div className="space-y-2">
                <Skeleton className="h-7 w-12" />
                <Skeleton className="h-4 w-24" />
              </div>
            </Card>
          ))}
        </div>
      ) : stats ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Card className="flex items-center gap-4">
            <div className="rounded-lg bg-bg-tertiary p-3">
              <Users className="h-6 w-6 text-accent" aria-hidden="true" />
            </div>
            <div>
              <p className="text-2xl font-bold text-text-primary">
                {stats.totalUsers}
              </p>
              <p className="text-sm text-text-secondary">
                {t("admin.totalUsers", "Total Users")}
              </p>
            </div>
          </Card>
          <Card className="flex items-center gap-4">
            <div className="rounded-lg bg-bg-tertiary p-3">
              <Shield className="h-6 w-6 text-purple" aria-hidden="true" />
            </div>
            <div>
              <p className="text-2xl font-bold text-text-primary">
                {stats.adminCount}
              </p>
              <p className="text-sm text-text-secondary">
                {t("admin.admins", "Admins")}
              </p>
            </div>
          </Card>
        </div>
      ) : null}

      <Card ref={usersRef} className="@container/users">
        {/* NOTE: fazer-ai/projects#1032. The status tabs, with the search at their right when the card
          is 48rem wide and below them under that, by the card's width only. */}
        <div className="mb-4 flex flex-col gap-3 @3xl:flex-row @3xl:items-end">
          <Tabs
            aria-label={t("admin.usersStatus", "Accounts by status")}
            items={[
              {
                key: "all",
                label: t("admin.usersAll", "All"),
                icon: Users,
                badge: stats?.totalUsers,
                badgeTone: "muted",
              },
              {
                key: "pending",
                label: t("admin.pendingFilter", "Waiting for verification"),
                icon: UserRoundSearch,
                badge: pendingCount,
                badgeTone: "muted",
              },
            ]}
            value={pendingOnly ? "pending" : "all"}
            onChange={selectStatus}
            className="min-w-0 @3xl:flex-1"
          />
          <div className="flex items-center gap-3 @3xl:w-[24rem] @3xl:flex-none">
            <div className="relative flex-1">
              <Search
                className="absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-text-muted"
                aria-hidden="true"
              />
              <input
                type="text"
                value={search}
                onChange={(e) => handleSearchChange(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && handleSearchSubmit()}
                placeholder={t("admin.searchUsers", "Search users by email...")}
                aria-label={t("admin.searchUsers", "Search users by email...")}
                className="h-8 w-full rounded-md border border-border-hover bg-bg-tertiary pr-3 pl-8 text-sm text-text-primary placeholder-text-placeholder transition-colors focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none disabled:opacity-60"
              />
            </div>
            {/* NOTE: md, the field's own height (h-8), so the pair lines up. */}
            <Button onClick={handleSearchSubmit} disabled={users.loading}>
              {t("common.search", "Search")}
            </Button>
          </div>
        </div>
        <PagedListBar
          list={users}
          label={t("admin.usersPages", "Pages of users")}
          noun={(count) => t("admin.usersNoun", "users", { count })}
          className="mb-4"
        />

        <PagedListBoundary
          list={users}
          errorLabel={t("admin.usersLoadError", "Could not load users.")}
          skeleton={
            <div className="space-y-3 py-2">
              {USER_SKELETON_KEYS.map((key) => (
                <Skeleton key={key} className="h-11 w-full" />
              ))}
            </div>
          }
          empty={
            <EmptyState
              icon={UserX}
              title={
                pendingOnly && !search
                  ? t(
                      "admin.noPendingUsers",
                      "No account is waiting for verification.",
                    )
                  : t("admin.noUsers", "No users found")
              }
              description={
                search
                  ? t("admin.noUsersForSearch", "No user matches this search.")
                  : undefined
              }
              action={
                search ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleClearSearch}
                  >
                    {t("common.clearSearch", "Clear search")}
                  </Button>
                ) : undefined
              }
            />
          }
        >
          {/* NOTE: fazer-ai/projects#1112. The table needs 180 spacing steps (720 px compact, 864 px
              comfortable), and beside the Admin's column of sections a laptop leaves the card less
              than that: below 54rem of the card's own width, never the window's, the users are a
              list, so nothing scrolls sideways and the actions stay in view. Both mark their rows
              `data-page-row`: the one this width hides measures 0 and is left out of the fit. */}
          <ul className="flex flex-col @min-[54rem]/users:hidden">
            {users.items.map((user) => (
              <li
                key={user.id}
                data-page-row
                className="flex flex-col gap-2 border-t border-border/50 py-3 first:border-t-0 first:pt-0"
              >
                <div className="min-w-0 text-sm text-text-primary">
                  {emailOf(user)}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-text-secondary">
                  {nameOf(user)}
                  <Badge
                    variant={user.role === "ADMIN" ? "primary" : "secondary"}
                  >
                    {user.role}
                  </Badge>
                </div>
                {/* NOTE: the table's two dates, each with its column's name. */}
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
                  <span className="flex min-w-0 gap-1">
                    {t("admin.createdAt", "Created")}
                    <TimeCell value={user.createdAt} />
                  </span>
                  <span className="flex min-w-0 gap-1">
                    {t("admin.lastLogin", "Last Login")}
                    <TimeCell value={user.lastLoginAt} />
                  </span>
                </div>
                <div>{actionsOf(user)}</div>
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
          <div className="relative hidden overflow-x-auto @min-[54rem]/users:block">
            {/* NOTE: fixed columns, so a page of other addresses never moves them. */}
            <table className="w-full min-w-180 table-fixed text-sm">
              {/* NOTE: fazer-ai/projects#1053. The last column holds the two actions of a pending
                  account side by side, in both languages and both densities. */}
              <colgroup>
                <col className="w-[22%]" />
                <col className="w-[18%]" />
                <col className="w-[9%]" />
                <col className="w-[12%]" />
                <col className="w-[12%]" />
                <col className="w-[27%]" />
              </colgroup>
              <thead>
                <tr className="border-b border-border text-left">
                  <th className="px-2 py-3 font-medium text-text-secondary">
                    {t("admin.email", "Email")}
                  </th>
                  <th className="px-2 py-3 font-medium text-text-secondary">
                    {t("admin.name", "Name")}
                  </th>
                  <th className="px-2 py-3 font-medium text-text-secondary">
                    {t("admin.role", "Role")}
                  </th>
                  <th className="px-2 py-3 font-medium text-text-secondary">
                    {t("admin.createdAt", "Created")}
                  </th>
                  <th className="px-2 py-3 font-medium text-text-secondary">
                    {t("admin.lastLogin", "Last Login")}
                  </th>
                  <th className="px-2 py-3 font-medium text-text-secondary">
                    {t("admin.actions", "Actions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.items.map((user) => (
                  <tr
                    key={user.id}
                    data-page-row
                    className="border-b border-border/50 hover:bg-bg-tertiary/50"
                  >
                    <td className="px-2 py-3 text-text-primary">
                      {emailOf(user)}
                    </td>
                    <td className="px-2 py-3 text-text-secondary">
                      {nameOf(user)}
                    </td>
                    <td className="px-2 py-3">
                      <Badge
                        variant={
                          user.role === "ADMIN" ? "primary" : "secondary"
                        }
                      >
                        {user.role}
                      </Badge>
                    </td>
                    <td className="px-2 py-3 text-text-secondary">
                      <TimeCell value={user.createdAt} />
                    </td>
                    <td className="px-2 py-3 text-text-secondary">
                      <TimeCell value={user.lastLoginAt} />
                    </td>
                    <td className="px-2 py-3">{actionsOf(user)}</td>
                  </tr>
                ))}
                <PageFillerRows as="tr" columns={6} />
              </tbody>
            </table>
          </div>
        </PagedListBoundary>
      </Card>

      {/* NOTE: rendered unconditionally — see docs/modals.md (enforced by lint). */}
      <ConfirmDialog modal={confirmRole} />
      <ConfirmDialog modal={confirmPending} />
      <UserOrganizationLimitModal
        modal={organizationLimitModal}
        byDefault={organizationLimitDefault ?? 0}
        onSaved={(userId, organizationLimit) => {
          users.setItems((prev) =>
            prev.map((u) =>
              u.id === userId ? { ...u, organizationLimit } : u,
            ),
          );
          void users.reload();
        }}
      />
    </div>
  );
}
