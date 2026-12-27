import { Copy, MailPlus } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { useModalController } from "@/client/components";
import {
  Badge,
  Button,
  type ConfirmPayload,
  FormField,
  Input,
  Select,
  Skeleton,
  useToast,
} from "@/client/components";
import { useCopyText } from "@/client/components/CopyFallback";
import { EmptyState } from "@/client/components/EmptyState";
import { api } from "@/client/lib/api";
import { apiErrorMessage, formatDate } from "@/client/lib/utils";
import { INVITE_TTL_DAYS } from "@/shared/invites";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). Settings → Organization's invites,
// for an owner or admin: invite an address with a role, see the open invites, send one again and
// revoke it. With no mail on the instance (or a message the provider refused) the link is shown once,
// here, for the admin to pass on; the list never shows it again.

type InvitesAnswer = Awaited<
  ReturnType<typeof api.api.v1.organization.invites.get>
>["data"];
type Invite = Extract<
  NonNullable<InvitesAnswer>,
  { data: unknown }
>["data"][number];
type InviteRole = "admin" | "member";

// t('organizations.roles.admin', 'Admin')
// t('organizations.roles.member', 'Member')
const ROLE_KEYS: Record<InviteRole, string> = {
  admin: "organizations.roles.admin",
  member: "organizations.roles.member",
};

const SKELETON_KEYS = ["invite-0", "invite-1"];

type Shown = { email: string; link: string; delivery: "failed" | "disabled" };

// NOTE: `onChange` runs after an invite is sent (or sent again) and after one is revoked: each moves the
// seats the organization's invites hold, which the Cloud's plan section shows (fazer-ai/projects#695).
export function OrganizationInvitesSection({
  confirm,
  onChange,
}: {
  confirm: ReturnType<typeof useModalController<ConfirmPayload>>;
  onChange?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const copyText = useCopyText();
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<InviteRole>("member");
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyInvite, setBusyInvite] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);

  const load = useCallback(async () => {
    try {
      const { data } = await api.api.v1.organization.invites.get();
      if (!data || !("data" in data)) {
        setLoadFailed(true);
        return;
      }
      setLoadFailed(false);
      setInvites(data.data);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // NOTE: one request for a new invite and for sending one again: the server finds the open invite
  // of the address and gives it a new link and seven more days.
  const send = async (target: string, targetRole: InviteRole) => {
    const { data, error } = await api.api.v1.organization.invites.post({
      email: target,
      role: targetRole,
    });
    if (!data || !("invite" in data)) return { error };
    setInvites((current) => [
      data.invite,
      ...(current ?? []).filter((item) => item.id !== data.invite.id),
    ]);
    onChange?.();
    if (data.delivery === "sent") {
      setShown(null);
      showToast(
        t("invites.sent", "Invite sent to {{email}}", {
          email: data.invite.email,
        }),
        "success",
      );
    } else if (data.link) {
      setShown({
        email: data.invite.email,
        link: data.link,
        delivery: data.delivery,
      });
    }
    return { error: null };
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const target = email.trim();
    if (!target || sending) return;
    setSending(true);
    setFormError(null);
    try {
      const { error } = await send(target, role);
      if (error) {
        setFormError(
          apiErrorMessage(
            t,
            error,
            t("invites.sendFailed", "Could not send the invite."),
          ),
        );
        return;
      }
      setEmail("");
    } catch {
      setFormError(t("invites.sendFailed", "Could not send the invite."));
    } finally {
      setSending(false);
    }
  };

  const resend = async (invite: Invite) => {
    setBusyInvite(invite.id);
    try {
      const { error } = await send(invite.email, invite.role);
      if (error)
        showToast(
          apiErrorMessage(
            t,
            error,
            t("invites.sendFailed", "Could not send the invite."),
          ),
          "error",
        );
    } catch {
      showToast(t("invites.sendFailed", "Could not send the invite."), "error");
    } finally {
      setBusyInvite(null);
    }
  };

  const revoke = (invite: Invite) => {
    confirm.open({
      title: t("invites.revokeTitle", "Revoke the invite to {{email}}?", {
        email: invite.email,
      }),
      message: t(
        "invites.revokeMessage",
        "The link stops working. You can invite the address again later.",
      ),
      confirmLabel: t("invites.revoke", "Revoke"),
      danger: true,
      onConfirm: async () => {
        // NOTE: a request that never got an answer (offline, a dropped connection) is said too, not
        // only a refusal: the dialog swallows the throw and stays open for a retry (Codex r7 on #798).
        const { error } = await api.api.v1.organization
          .invites({ id: invite.id })
          .delete()
          .catch((transport: unknown) => {
            showToast(
              t("invites.revokeFailed", "Could not revoke the invite."),
              "error",
            );
            throw transport;
          });
        if (error && error.status !== 404) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t("invites.revokeFailed", "Could not revoke the invite."),
            ),
            "error",
          );
          throw new Error("revoke failed");
        }
        setInvites((current) =>
          current ? current.filter((item) => item.id !== invite.id) : current,
        );
        onChange?.();
        if (shown?.email === invite.email) setShown(null);
        showToast(t("invites.revoked", "Invite revoked"), "success");
      },
    });
  };

  const copy = async (link: string) => {
    const copied = await copyText(
      link,
      t("invites.linkCopyFailed", "Could not copy the link"),
    );
    if (copied) showToast(t("invites.linkCopied", "Link copied"), "success");
  };

  return (
    <SettingsSection
      title={t("invites.title", "Invites")}
      description={t(
        "invites.description",
        "Invite someone by e-mail. The link is valid for {{days}} days and once, by that address, which signs in or creates an account to accept.",
        { days: INVITE_TTL_DAYS },
      )}
    >
      <form
        onSubmit={handleSubmit}
        noValidate
        className="flex flex-col gap-3 px-4 py-3.5 @lg:flex-row @lg:items-end"
      >
        <div className="min-w-0 flex-1">
          <FormField label={t("auth.email", "Email")} error={formError}>
            <Input
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setFormError(null);
              }}
              maxLength={EMAIL_MAX_LENGTH}
              autoCapitalize="none"
              spellCheck={false}
              disabled={sending}
            />
          </FormField>
        </div>
        <div className="@lg:w-40">
          <FormField label={t("invites.role", "Role")}>
            <Select
              value={role}
              onChange={(e) => setRole(e.target.value as InviteRole)}
              disabled={sending}
            >
              {(["member", "admin"] as const).map((value) => (
                <option key={value} value={value}>
                  {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ROLE_KEYS */}
                  {t(ROLE_KEYS[value])}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
        <Button type="submit" loading={sending} disabled={!email.trim()}>
          {t("invites.send", "Send invite")}
        </Button>
      </form>

      {shown && (
        <div className="flex flex-col gap-2 px-4 py-3.5" role="status">
          <p className="text-sm text-text-primary">
            {shown.delivery === "disabled"
              ? t(
                  "invites.noMail",
                  "This instance sends no e-mail, so the invite to {{email}} went nowhere. Copy the link and send it to the person yourself: it is shown only now.",
                  { email: shown.email },
                )
              : t(
                  "invites.mailFailed",
                  "The e-mail to {{email}} could not be sent. Copy the link and send it to the person yourself, or send the invite again later: the link is shown only now.",
                  { email: shown.email },
                )}
          </p>
          <div className="flex items-center gap-2">
            <Input
              readOnly
              value={shown.link}
              aria-label={t("invites.link", "Invite link")}
              onFocus={(e) => e.target.select()}
            />
            <Button variant="secondary" onClick={() => void copy(shown.link)}>
              <Copy className="size-4" aria-hidden="true" />
              {t("invites.copy", "Copy")}
            </Button>
          </div>
        </div>
      )}

      {invites === null && !loadFailed ? (
        <div role="status" className="flex flex-col gap-2 px-4 py-3.5">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          {SKELETON_KEYS.map((key) => (
            <Skeleton key={key} className="h-6 w-full" />
          ))}
        </div>
      ) : loadFailed ? (
        <div className="flex items-center gap-3 px-4 py-3.5">
          <p className="text-sm text-text-secondary">
            {t("invites.loadError", "Could not load the invites.")}
          </p>
          <Button variant="ghost" onClick={() => void load()}>
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : invites && invites.length === 0 ? (
        <EmptyState
          compact
          icon={MailPlus}
          title={t("invites.empty", "No open invites")}
        />
      ) : (
        invites?.map((invite) => (
          <SettingsRow
            key={invite.id}
            label={
              <span className="min-w-0">
                <span className="block truncate">{invite.email}</span>
                <span className="block truncate text-xs font-normal text-text-muted">
                  {invite.expired
                    ? t("invites.expired", "Expired on {{date}}", {
                        date: formatDate(invite.expiresAt, i18n.language),
                      })
                    : t("invites.expires", "Valid until {{date}}", {
                        date: formatDate(invite.expiresAt, i18n.language),
                      })}
                  {` · ${t("invites.by", "by {{name}}", {
                    name:
                      invite.invitedBy.name || `@${invite.invitedBy.handle}`,
                  })}`}
                </span>
              </span>
            }
          >
            <div className="flex items-center gap-2">
              <Badge
                variant={invite.role === "admin" ? "primary" : "secondary"}
              >
                {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ROLE_KEYS */}
                {t(ROLE_KEYS[invite.role])}
              </Badge>
              <Button
                variant="ghost"
                disabled={busyInvite === invite.id}
                loading={busyInvite === invite.id}
                onClick={() => void resend(invite)}
              >
                {t("invites.resend", "Send again")}
              </Button>
              <Button
                variant="ghost"
                disabled={busyInvite === invite.id}
                onClick={() => revoke(invite)}
              >
                {t("invites.revoke", "Revoke")}
              </Button>
            </div>
          </SettingsRow>
        ))
      )}
    </SettingsSection>
  );
}
