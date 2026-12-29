import {
  Building2,
  Loader2,
  LogOut,
  Mail,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useLocation } from "react-router";
import {
  AccountDeletionBanner,
  announceAccountDeletionChanged,
  useAccountDeletionNotice,
} from "@/client/components/AccountDeletionBanner";
import { Badge } from "@/client/components/Badge";
import { BrandLockup } from "@/client/components/BrandLockup";
import { Button } from "@/client/components/Button";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { CreateOrganizationModal } from "@/client/components/CreateOrganizationModal";
import { useModalController } from "@/client/components/Modal";
import { useConfirmLeave } from "@/client/components/NavGuard";
import { ScheduleAccountDeletionModal } from "@/client/components/ScheduleAccountDeletionModal";
import { useToast } from "@/client/components/Toast";
import {
  type MemberOrganization,
  useAuth,
} from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { rememberLastOrganization } from "@/client/lib/offlineCache";
import {
  appHref,
  DEFAULT_ORGANIZATION_ID,
  pageOrganizationSlug,
} from "@/client/lib/pageOrganization";
import { apiErrorMessage } from "@/client/lib/utils";
import { organizationSlugOfPath } from "@/shared/organization-slugs";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 10). A page under `/<slug>/`: the slug
// names an organization the person is in, or the page says it found none (an old slug included,
// fazer-ai/projects#872); a spelling other than the organization's own moves the address to it; and
// the organization is remembered as the one
// they were in last, which is where an address with no slug lands next.
export function OrganizationGate({ children }: { children: ReactNode }) {
  const {
    user,
    organization,
    organizations,
    organizationNotFound,
    organizationSuspended,
  } = useAuth();
  const slug = pageOrganizationSlug();
  const remembered = useRef<string | null>(null);
  const moving =
    !!user &&
    !organizationNotFound &&
    !!organization &&
    !!slug &&
    organization.slug !== slug;

  useEffect(() => {
    if (!moving || !organization) return;
    const { pathname, search, hash } = window.location;
    const rest = pathname.slice(`/${slug}`.length);
    window.location.replace(
      appHref(`${rest}${search}${hash}`, organization.slug),
    );
  }, [moving, organization, slug]);

  useEffect(() => {
    // NOTE: fazer-ai/projects#887. A suspended organization is not remembered as the last one, so an
    // address with no slug lands in one the person can use.
    if (
      !user ||
      organizationNotFound ||
      organizationSuspended ||
      !organization ||
      moving
    )
      return;
    // NOTE: on every sign-in, not once per page: signing out drops what this device remembers.
    rememberLastOrganization(user.id, organization.id);
    // NOTE: per person and organization: another account signed in on this page without a reload
    // remembers its own (Codex r14 on #771).
    const key = `${user.id}:${organization.id}`;
    if (remembered.current === key) return;
    remembered.current = key;
    void api.api.v1.me["last-organization"]
      .put({ slug: organization.slug })
      .catch(() => undefined);
  }, [user, organization, organizationNotFound, organizationSuspended, moving]);

  // NOTE: fazer-ai/projects#887. A live answer that lifts the page's suspension (the notice's check, or
  // any reread) loads the page again: its offline copy was dropped and its socket stopped when the
  // suspension landed, so the workspace starts over rather than mount on what is left (Codex r7 on
  // #895).
  const wasSuspended = useRef(false);
  useEffect(() => {
    if (user && organizationSuspended) wasSuspended.current = true;
    else if (user && wasSuspended.current) {
      wasSuspended.current = false;
      window.location.reload();
    }
  }, [user, organizationSuspended]);

  // NOTE: Codex r21 on #895. Between the lifting and the reload the workspace stays unmounted, so no
  // one-time effect of it (the naming offer) runs on a mount the reload throws away.
  if (user && wasSuspended.current && !organizationSuspended)
    return <Redirecting />;
  if (user && organizationNotFound)
    return <OrganizationNotFound organizations={organizations} />;
  if (moving) return <Redirecting />;
  if (user && organizationSuspended)
    return (
      <OrganizationSuspended
        organizations={organizations}
        current={organization?.id ?? null}
      />
    );
  return <>{children}</>;
}

function Redirecting() {
  const { t } = useTranslation();
  return (
    <main
      className="flex min-h-dvh items-center justify-center bg-bg-primary"
      role="status"
    >
      <Loader2
        className="h-6 w-6 animate-spin text-text-secondary"
        aria-hidden="true"
      />
      <span className="sr-only">{t("common.loading", "Loading...")}</span>
    </main>
  );
}

// NOTE: the person can still leave the account from a page with no organization to open: the menu
// lives inside an organization's pages, and /login sends a signed-in person back here (Codex r3 on
// #771).
export function SignOut() {
  const { t } = useTranslation();
  const { logout } = useAuth();
  // NOTE: fazer-ai/projects#777. The Admin with no organization has page forms (a scheduled deletion's
  // reason), so an unsaved draft is asked about first, as the user menu's Logout does.
  const confirmLeave = useConfirmLeave();
  return (
    <button
      type="button"
      onClick={() =>
        confirmLeave(() =>
          logout()
            .catch(() => undefined)
            .finally(() => window.location.assign(appHref("/login", null))),
        )
      }
      className="inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm text-text-secondary hover:bg-bg-hover hover:text-text-primary"
    >
      <LogOut className="h-4 w-4" aria-hidden="true" />
      {t("auth.logout", "Logout")}
    </button>
  );
}

// NOTE: fazer-ai/projects#651. With `ORGANIZATIONS_MODE=multi` a person with no organization to open
// (they left their last one, or were removed) creates one from here: "New organization" otherwise
// lives in the switcher, inside an organization's pages (Codex r3 on #797).
export function CreateOrganizationAction() {
  const { t } = useTranslation();
  const { organizationCreation = false } = useAuth();
  const create = useModalController<void>();
  return (
    <>
      {organizationCreation && (
        <Button type="button" onClick={() => create.open()}>
          <Plus aria-hidden="true" />
          {t("organizations.new", "New organization")}
        </Button>
      )}
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <CreateOrganizationModal modal={create} />
    </>
  );
}

// NOTE: fazer-ai/projects#777. The instance operator with no organization left still administers the
// instance, at `/admin` with no slug (`OperatorAdmin`): the menu's Admin item lives inside an
// organization's pages. A full navigation, since the page may be under the slug of one they left.
function AdminLink() {
  const { t } = useTranslation();
  const { user, organizations } = useAuth();
  if (user?.role !== "ADMIN" || organizations.length > 0) return null;
  return (
    <a
      href={appHref("/admin", null)}
      className="inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm text-text-secondary hover:bg-bg-hover hover:text-text-primary"
    >
      <ShieldCheck className="h-4 w-4" aria-hidden="true" />
      {t("admin.title", "Admin Panel")}
    </a>
  );
}

// NOTE: fazer-ai/projects#942. A person who lost every membership during the 30 days of their account
// deletion, opens a bookmark of an organization they are no longer in, or whose organization was
// suspended, still sees the date and cancels it on the screens drawn outside the app's shell.
function AccountDeletionNotice() {
  return (
    <div className="w-full max-w-xl text-left overflow-hidden rounded-lg empty:hidden">
      <AccountDeletionBanner />
    </div>
  );
}

// NOTE: fazer-ai/projects#1627. The profile, where an account's deletion is scheduled, lives inside an
// organization's pages. Gone while one is scheduled: the notice above has the date and the cancel.
function DeleteAccountAction() {
  const { t } = useTranslation();
  const notice = useAccountDeletionNotice();
  const modal = useModalController();
  return (
    <>
      {notice && !notice.deletion && (
        <button
          type="button"
          onClick={() => modal.open()}
          className="inline-flex items-center gap-2 rounded-md px-3 py-2 text-sm text-text-secondary hover:bg-bg-hover hover:text-text-primary"
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
          {t("account.deletion.action", "Delete my account")}
        </button>
      )}
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <ScheduleAccountDeletionModal
        modal={modal}
        handle={notice?.handle ?? ""}
        goesWith={[]}
        noOrganization
        onDone={async () => announceAccountDeletionChanged()}
      />
    </>
  );
}

function OrganizationNotFound({
  organizations,
}: {
  organizations: MemberOrganization[];
}) {
  const { t } = useTranslation();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg-primary p-6 text-center">
      <AccountDeletionNotice />
      <BrandLockup size="lg" />
      <div className="flex max-w-sm flex-col items-center gap-2" role="alert">
        <Building2 className="h-6 w-6 text-text-secondary" aria-hidden="true" />
        <h1 className="font-medium text-text-primary">
          {t("organizations.notFound.title", "Organization not found")}
        </h1>
        <p className="text-sm text-text-secondary">
          {t(
            "organizations.notFound.description",
            "This address belongs to no organization you are a member of.",
          )}
        </p>
      </div>
      {organizations.length > 0 && (
        <nav
          aria-label={t("organizations.yours", "Your organizations")}
          className="flex w-full max-w-sm flex-col gap-1"
        >
          {organizations.map((item) => (
            <a
              key={item.id}
              href={appHref("/", item.slug)}
              className="rounded-md border border-border px-3 py-2 text-left text-sm text-text-primary hover:bg-bg-hover"
            >
              {item.name}
            </a>
          ))}
        </nav>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <CreateOrganizationAction />
        <AdminLink />
        <SignOut />
      </div>
      {organizations.length === 0 && <DeleteAccountAction />}
    </main>
  );
}

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). The instance operator suspended the
// organization the page names: its members see only that it is suspended and how to reach support,
// never the reason, and can go on to their other organizations from here.
function OrganizationSuspended({
  organizations,
  current,
}: {
  organizations: MemberOrganization[];
  current: string | null;
}) {
  const { t } = useTranslation();
  const { supportEmail, user, recheck } = useAuth();
  const { showToast } = useToast();
  const confirmReactivate = useModalController<ConfirmPayload>();
  const others = organizations.filter((item) => item.id !== current);
  const here = organizations.find((item) => item.id === current);
  const [checking, setChecking] = useState(false);
  // NOTE: fazer-ai/projects#887. The workspace and its socket are not mounted behind this notice, so
  // nothing else learns of a reactivation made from another session: the session is read again (the
  // auth context's `recheck`, which also brings the membership list, the other organizations' offline
  // copies and a sign-out up to date) when the page comes back to the foreground and on "Check again".
  // A live answer that lifts the suspension loads the page again (`OrganizationGate`). Only a live
  // answer says it is still suspended: offline or failed, the notice says it could not check (Codex r6
  // and r7 on #895).
  const checkAgain = useCallback(
    async (asked: boolean) => {
      if (asked) setChecking(true);
      const outcome = await recheck();
      if (!asked) return;
      setChecking(false);
      // NOTE: `active` reloads the page (`OrganizationGate`), so it says nothing here.
      if (outcome === "active") return;
      if (outcome === "suspended") {
        showToast(
          t(
            "organizations.suspended.stillSuspended",
            "The organization is still suspended.",
          ),
          "info",
        );
        return;
      }
      showToast(
        t("organizations.suspended.checkFailed", "Could not check right now."),
        "warning",
        {
          description: t(
            "organizations.suspended.checkFailedHint",
            "Try again when you are online.",
          ),
        },
      );
    },
    [recheck, showToast, t],
  );
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void checkAgain(false);
    };
    // NOTE: and on focus, since moving between two visible windows fires no `visibilitychange`
    // (Codex r11 on #895).
    const onFocus = () => void checkAgain(false);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkAgain]);
  // NOTE: fazer-ai/projects#887. The instance operator may be a member of no other organization (in
  // `multi`, not even of organization 1), and the Admin page is behind this notice: the way back is
  // here, the same request as the Admin page's Reactivate (Codex r1 on #895). The page loads again
  // once it succeeds.
  const requestReactivate = () => {
    if (!here) return;
    confirmReactivate.open({
      title: t("admin.organizations.reactivateTitle", "Reactivate {{name}}?", {
        name: here.name,
      }),
      message: t(
        "admin.organizations.reactivateMessage",
        "Members, agents and integrations immediately regain the access they had before suspension.",
      ),
      confirmLabel: t("admin.organizations.reactivate", "Reactivate"),
      onConfirm: async () => {
        let error: { value?: unknown } | null = null;
        let failed = false;
        try {
          ({ error } = await api.api.admin
            .organizations({ id: here.id })
            .suspension.delete());
          failed = error !== null;
        } catch {
          failed = true;
        }
        if (failed) {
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
          // NOTE: Codex r23 on #895. The DELETE may have committed (a lost answer), or someone else
          // reactivated it meanwhile (`not_suspended`): the session is read again, and a live answer
          // saying it is active reopens the workspace (the gate reloads).
          void recheck();
          throw new Error("reactivate failed");
        }
        window.location.reload();
      },
    });
  };
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg-primary p-6 text-center">
      {/* NOTE: Codex r3 on #946. The notice is the session's, outside the organization: a person whose
        only organization was suspended after they asked still sees the date and cancels it. */}
      <AccountDeletionNotice />
      <BrandLockup size="lg" />
      <div className="flex max-w-sm flex-col items-center gap-2" role="alert">
        <ShieldAlert
          className="h-6 w-6 text-text-secondary"
          aria-hidden="true"
        />
        <h1 className="font-medium text-text-primary">
          {t("organizations.suspended.title", "Organization suspended")}
        </h1>
        <p className="text-sm text-text-secondary">
          {supportEmail
            ? t(
                "organizations.suspended.description",
                "This organization is suspended. Contact support for help.",
              )
            : t(
                "organizations.suspended.descriptionNoContact",
                "This organization is suspended. Contact your instance administrator for help.",
              )}
        </p>
        {supportEmail && (
          <a
            href={`mailto:${supportEmail}`}
            className="inline-flex items-center gap-2 text-sm text-accent hover:underline"
          >
            <Mail className="h-4 w-4" aria-hidden="true" />
            {supportEmail}
          </a>
        )}
      </div>
      {others.length > 0 && (
        <nav
          aria-label={t("organizations.yours", "Your organizations")}
          className="flex w-full max-w-sm flex-col gap-1"
        >
          <span className="text-left text-xs text-text-muted">
            {t("organizations.suspended.others", "Your other organizations")}
          </span>
          {others.map((item) => (
            <a
              key={item.id}
              href={appHref("/", item.slug)}
              className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-left text-sm text-text-primary hover:bg-bg-hover"
            >
              <span className="min-w-0 flex-1 truncate">{item.name}</span>
              {item.suspended && (
                <Badge variant="warning">
                  {t("organizations.suspended.badge", "Suspended")}
                </Badge>
              )}
            </a>
          ))}
        </nav>
      )}
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          variant="secondary"
          loading={checking}
          disabled={checking}
          onClick={() => void checkAgain(true)}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          {t("organizations.suspended.checkAgain", "Check again")}
        </Button>
        {user?.role === "ADMIN" && here && (
          <Button variant="secondary" onClick={requestReactivate}>
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            {t("admin.organizations.reactivate", "Reactivate")}
          </Button>
        )}
        <SignOut />
      </div>
      <ConfirmDialog modal={confirmReactivate} />
    </main>
  );
}

// NOTE: the organization an address with no slug opens in: a task or a project by its number from
// before the slugs is organization 1's, since only organization 1 existed, and nobody else's (the same
// number names another task in any other organization), so a person outside organization 1 gets
// none; anything else opens in the organization the person was in last, then organization 1, then
// the first of theirs.
export function organizationForLegacyPath(
  pathname: string,
  organizations: readonly MemberOrganization[],
  lastOrganizationId: string | null,
): MemberOrganization | null {
  const byId = (id: string | null) =>
    id ? organizations.find((item) => item.id === id) : undefined;
  // NOTE: read as the router reads it, decoded and in any case (`/T/12`, `/%74/12`), so no spelling
  // of an old task's address opens another organization's task of the same number (Codex r3 on #771).
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // NOTE: an undecodable address is matched as it is.
  }
  if (/^\/(t|p)\/\d+(\/|$)/i.test(path))
    return byId(DEFAULT_ORGANIZATION_ID) ?? null;
  // NOTE: fazer-ai/projects#887. Any other address lands in an active organization when the person has
  // one: the last one remembered may have been suspended since (Codex r1 on #895). With only suspended
  // ones, the same order, and the notice there.
  const active = (organization: MemberOrganization | undefined) =>
    organization && !organization.suspended ? organization : undefined;
  return (
    active(byId(lastOrganizationId)) ??
    active(byId(DEFAULT_ORGANIZATION_ID)) ??
    organizations.find((organization) => !organization.suspended) ??
    byId(lastOrganizationId) ??
    byId(DEFAULT_ORGANIZATION_ID) ??
    organizations[0] ??
    null
  );
}

// NOTE: an address of the app with no slug (a bookmark, a link or a tab from before the slugs, the
// bare origin): a full navigation into the organization it opens in, path and query kept. Signed out,
// the sign-in, which comes back here.
export function LegacyRedirect() {
  const { user, organizations, lastOrganizationId, organizationsLoad } =
    useAuth();
  const location = useLocation();
  // NOTE: an address that already names an organization, reached by a navigation inside a page with
  // no slug (the login page following `?redirect=/acme/t/12`): the router mounted without that
  // basename, so the page loads it as it is, rather than prefix a second slug (Codex r2 on #771).
  const qualified = organizationSlugOfPath(location.pathname) !== null;
  // NOTE: only a list the server gave for this session picks where to go, never one still loading
  // after a sign-in or left empty by a failed read (Codex r9 on #771).
  const target =
    user && !qualified && organizationsLoad === "loaded"
      ? organizationForLegacyPath(
          location.pathname,
          organizations,
          lastOrganizationId,
        )
      : null;

  useEffect(() => {
    if (qualified) {
      window.location.replace(
        appHref(`${location.pathname}${location.search}${location.hash}`, null),
      );
      return;
    }
    if (!target) return;
    const path = location.pathname === "/" ? "/" : location.pathname;
    window.location.replace(
      appHref(`${path}${location.search}${location.hash}`, target.slug),
    );
  }, [qualified, target, location.pathname, location.search, location.hash]);

  if (qualified) return <Redirecting />;
  if (!user) {
    // NOTE: the login page reads where to go back to from `?redirect=`, as ProtectedRoute sends it
    // (Codex r1 on #771).
    const back = location.pathname + location.search + location.hash;
    return (
      <Navigate
        to={
          back === "/"
            ? "/login"
            : `/login?redirect=${encodeURIComponent(back)}`
        }
        replace
      />
    );
  }
  if (organizationsLoad === "loading") return <Redirecting />;
  if (organizationsLoad === "failed") return <OrganizationsUnavailable />;
  if (!target && organizations.length > 0)
    return <OrganizationNotFound organizations={organizations} />;
  if (!target) return <NoOrganization />;
  return <Redirecting />;
}

// NOTE: the read of the person's organizations failed (a blip right after signing in): no claim
// about them, a retry, and the way out.
function OrganizationsUnavailable() {
  const { t } = useTranslation();
  const { loadSignInMethods } = useAuth();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg-primary p-6 text-center">
      <BrandLockup size="lg" />
      <div className="flex max-w-sm flex-col items-center gap-2" role="alert">
        <Building2 className="h-6 w-6 text-text-secondary" aria-hidden="true" />
        <h1 className="font-medium text-text-primary">
          {t("organizations.listFailed", "Could not load your organizations")}
        </h1>
        <p className="text-sm text-text-secondary">
          {t(
            "common.networkError",
            "Could not reach the server. Check your connection and try again.",
          )}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button type="button" onClick={() => void loadSignInMethods()}>
          <RefreshCw aria-hidden="true" />
          {t("common.retry", "Retry")}
        </Button>
        <SignOut />
      </div>
    </main>
  );
}

function NoOrganization() {
  const { t } = useTranslation();
  const { organizationCreation = false } = useAuth();
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg-primary p-6 text-center">
      <AccountDeletionNotice />
      <BrandLockup size="lg" />
      <div className="flex max-w-sm flex-col items-center gap-2" role="alert">
        <Building2 className="h-6 w-6 text-text-secondary" aria-hidden="true" />
        <h1 className="font-medium text-text-primary">
          {t("organizations.none.title", "No organization")}
        </h1>
        <p className="text-sm text-text-secondary">
          {organizationCreation
            ? t(
                "organizations.none.descriptionCreate",
                "Your account is not a member of any organization. Create one, or ask an owner of one to invite you.",
              )
            : t(
                "organizations.none.description",
                "Your account is not a member of any organization. Ask an owner of one to invite you.",
              )}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <CreateOrganizationAction />
        <AdminLink />
        <SignOut />
      </div>
      <DeleteAccountAction />
    </main>
  );
}
