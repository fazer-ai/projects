import { Mail, MailOpen } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "react-router";
import { Avatar, Button, DataBoundary, Skeleton } from "@/client/components";
import { BrandLockup } from "@/client/components/BrandLockup";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { signupOptions } from "@/client/lib/inviteSignup";
import { appHref } from "@/client/lib/pageOrganization";
import { withRedirect } from "@/client/lib/safeRedirect";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";
import { invitePath, maskEmail } from "@/shared/invites";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). The page an invite's link opens,
// at the root of the app: it names an invite, not an organization. Whoever holds the link sees the
// organization, who invited and the role; someone signed out is sent to sign in or create their
// account and comes back here; the person signed in accepts, and lands in the organization. Whether
// the account is the invite's is the server's to say.

type Preview = Extract<
  NonNullable<
    Awaited<ReturnType<ReturnType<typeof api.api.auth.invites>["get"]>>["data"]
  >,
  { state: string }
>;

type Closed = "expired" | "revoked" | "accepted";

// t('invites.page.closed.expired', 'This invite has expired. Ask whoever invited you to send it again.')
// t('invites.page.closed.revoked', 'This invite was revoked.')
// t('invites.page.closed.accepted', 'This invite was already used.')
const CLOSED_KEYS: Record<Closed, string> = {
  expired: "invites.page.closed.expired",
  revoked: "invites.page.closed.revoked",
  accepted: "invites.page.closed.accepted",
};

// t('organizations.roles.admin', 'Admin')
// t('organizations.roles.member', 'Member')
const ROLE_KEYS: Record<"admin" | "member", string> = {
  admin: "organizations.roles.admin",
  member: "organizations.roles.member",
};

function closedOf(code: unknown): Closed | null {
  if (code === "invite_expired") return "expired";
  if (code === "invite_revoked") return "revoked";
  if (code === "invite_accepted") return "accepted";
  return null;
}

// biome-ignore lint/plugin/require-page-container: like the sign-in screen, it renders its own centered layout outside <Layout>, since the person arrives from an e-mail, often before having an account
export function InvitePage() {
  const { t, i18n } = useTranslation();
  const { token = "" } = useParams();
  const navigate = useNavigate();
  const auth = useAuth();
  const { user, loading: authLoading, logout } = auth;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const [accepting, setAccepting] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [otherEmail, setOtherEmail] = useState<string | null>(null);
  const [closed, setClosed] = useState<Closed | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await api.api.auth.invites({ token }).get();
      if (!data || !("state" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setPreview(data);
      setClosed(data.state === "open" ? null : (data.state as Closed));
    } catch {
      setLoadError({ status: null });
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const here = invitePath(token);
  const signup = signupOptions(auth, here);
  // NOTE: the address the invite is for, masked, when the account signed in is not it: what the
  // server said on an acceptance (403), or already on arrival when the two masks differ, which only
  // two different addresses produce. Equal masks prove nothing, so that account is offered the
  // acceptance and the server decides.
  const invitedEmail =
    otherEmail ??
    (user?.email &&
    preview &&
    maskEmail(user.email.toLowerCase()) !== preview.email
      ? preview.email
      : null);

  // NOTE: the invite is the address's, so the way forward is that account: out of this one and to the
  // sign-in, which comes back here. The sign-in gets no address: the page knows it masked only, and
  // the full one would be handed to whoever holds the link (docs/organizations.md, section 8.3).
  const signInAsInvited = async () => {
    setLeaving(true);
    await logout();
    setOtherEmail(null);
    setLeaving(false);
    navigate(withRedirect("/login", here));
  };

  const accept = async () => {
    if (accepting || leaving) return;
    setAccepting(true);
    setAcceptError(null);
    try {
      const { data, error } = await api.api.auth
        .invites({ token })
        .accept.post();
      if (data && "organization" in data) {
        setLeaving(true);
        // NOTE: a full navigation into the organization, whose pages live under its slug.
        window.location.assign(appHref("/", data.organization.slug));
        return;
      }
      const value = (error?.value ?? null) as {
        code?: string;
        email?: string;
      } | null;
      if (error?.status === 403 && value?.code === "invite_other_email") {
        setOtherEmail(value.email ?? "");
        return;
      }
      const gone = closedOf(value?.code);
      if (error?.status === 410 && gone) {
        setClosed(gone);
        return;
      }
      setAcceptError(
        apiErrorMessage(
          t,
          error,
          t("invites.page.acceptFailed", "Could not accept the invite."),
        ),
      );
    } catch {
      setAcceptError(
        t("invites.page.acceptFailed", "Could not accept the invite."),
      );
    } finally {
      setAccepting(false);
    }
  };

  const busy = accepting || leaving;

  return (
    <div className="flex h-dvh flex-col items-center overflow-y-auto bg-bg-primary p-4">
      <div className="my-auto w-full max-w-md">
        <div className="mb-8 text-center">
          <BrandLockup size="lg" className="justify-center" />
        </div>
        <div className="rounded-2xl border border-border bg-bg-secondary p-6">
          <DataBoundary
            loading={authLoading || (loading && !preview)}
            error={loadError !== null}
            errorStatus={loadError?.status ?? null}
            errorLabel={
              loadError?.status === 404
                ? t(
                    "invites.page.notFound",
                    "This invite does not exist, or it was sent again with a new link. Use the latest e-mail you received.",
                  )
                : t("invites.page.loadError", "Could not load the invite.")
            }
            onRetry={loadError?.status === 404 ? undefined : () => void load()}
            skeleton={
              <div className="flex flex-col gap-3">
                <Skeleton className="h-6 w-3/4" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-10 w-full" />
              </div>
            }
          >
            {preview && (
              <div className="flex flex-col gap-5">
                <div className="flex flex-col gap-2">
                  <MailOpen
                    className="size-6 text-text-secondary"
                    aria-hidden="true"
                  />
                  <h1 className="text-xl font-semibold text-text-primary">
                    {t("invites.page.title", "Join {{organization}}", {
                      organization: preview.organization.name,
                    })}
                  </h1>
                  <p className="text-sm text-text-secondary">
                    {t(
                      "invites.page.summary",
                      "{{invitedBy}} invited {{email}} to join as {{role}}.",
                      {
                        invitedBy:
                          preview.invitedBy.name ||
                          `@${preview.invitedBy.handle}`,
                        email: preview.email,
                        // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ROLE_KEYS
                        role: t(ROLE_KEYS[preview.role]),
                      },
                    )}
                  </p>
                </div>

                {closed ? (
                  <>
                    <p role="alert" className="text-sm text-text-primary">
                      {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above CLOSED_KEYS */}
                      {t(CLOSED_KEYS[closed])}
                    </p>
                    <Link
                      to={appHref("/", null)}
                      reloadDocument
                      className="text-sm font-medium text-accent hover:underline"
                    >
                      {t("invites.page.home", "Go to the app")}
                    </Link>
                  </>
                ) : invitedEmail !== null && user ? (
                  <>
                    <ul className="flex flex-col gap-2">
                      <li className="flex min-w-0 items-center gap-3 rounded-lg border border-border bg-bg-primary px-3 py-2">
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-bg-tertiary text-text-secondary">
                          <Mail className="size-4" aria-hidden="true" />
                        </span>
                        <span className="min-w-0 text-sm break-words text-text-primary">
                          {t("invites.page.inviteFor", "Invite for {{email}}", {
                            email: invitedEmail,
                          })}
                        </span>
                      </li>
                      <li className="flex min-w-0 items-center gap-3 rounded-lg border border-border bg-bg-primary px-3 py-2">
                        <Avatar
                          name={user.name}
                          email={user.email ?? ""}
                          avatarUrl={user.avatarUrl}
                          size="md"
                          className="shrink-0"
                        />
                        <span className="min-w-0 text-sm break-words text-text-primary">
                          {t(
                            "invites.page.currentAccount",
                            "You are signed in as {{email}}",
                            { email: user.email ?? "" },
                          )}
                        </span>
                      </li>
                    </ul>
                    <div className="flex flex-col gap-2">
                      <Button
                        onClick={() => void signInAsInvited()}
                        loading={leaving}
                        disabled={leaving}
                        className="w-full"
                      >
                        {t("invites.page.signInAs", "Sign in as {{email}}", {
                          email: invitedEmail,
                        })}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={leaving}
                        className="w-full"
                        onClick={() =>
                          window.location.assign(appHref("/", null))
                        }
                      >
                        {t(
                          "invites.page.backWithoutAccepting",
                          "Back to the app without accepting",
                        )}
                      </Button>
                    </div>
                    <p className="text-xs text-text-secondary">
                      {t(
                        "invites.page.stillValid",
                        "The invite stays valid until {{date}}.",
                        { date: formatDate(preview.expiresAt, i18n.language) },
                      )}
                    </p>
                  </>
                ) : user ? (
                  <>
                    <p className="text-sm text-text-secondary">
                      {t(
                        "invites.page.signedInAs",
                        "You are signed in as {{email}}.",
                        { email: user.email ?? "" },
                      )}
                    </p>
                    {acceptError && (
                      <p role="alert" className="text-sm text-error">
                        {acceptError}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        onClick={() => void accept()}
                        loading={busy}
                        disabled={busy}
                      >
                        {t("invites.page.accept", "Accept invite")}
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void logout()}
                      >
                        {t("invites.page.switchAccount", "Use another account")}
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-sm text-text-secondary">
                      {t(
                        "invites.page.signInFirst",
                        "Sign in, or create your account, with the address the invite is for. You come back here to accept it.",
                      )}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        onClick={() => navigate(withRedirect("/login", here))}
                      >
                        {t("auth.login", "Login")}
                      </Button>
                      {signup.available && (
                        <Button
                          variant="secondary"
                          onClick={() =>
                            navigate(withRedirect("/signup", here))
                          }
                        >
                          {t("auth.createAccount", "Create Account")}
                        </Button>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </DataBoundary>
        </div>
      </div>
    </div>
  );
}
