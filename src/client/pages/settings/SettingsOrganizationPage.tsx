import { type FormEvent, useCallback, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Avatar,
  Badge,
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  FormField,
  Input,
  Select,
  Skeleton,
  useModalController,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { type OrganizationRole, useAuth } from "@/client/contexts/AuthContext";
import { useOrganizationDeletion } from "@/client/contexts/OrganizationDeletionContext";
import { api } from "@/client/lib/api";
import { clearOrganizationOfflineData } from "@/client/lib/offlineCache";
import { appHref, appUrl } from "@/client/lib/pageOrganization";
import { apiErrorMessage } from "@/client/lib/utils";
import {
  normalizeOrganizationSlug,
  organizationSlugProblem,
} from "@/shared/organization-slugs";
import { organizationSlugBase } from "@/shared/organizations";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@/shared/text-limits";
import { OrganizationAgentInstructionsSection } from "./OrganizationAgentInstructionsSection";
import { OrganizationDeletionSection } from "./OrganizationDeletionSection";
import { OrganizationInvitesSection } from "./OrganizationInvitesSection";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#649 (docs/organizations.md, sections 8.2, 8.4 and 10). The organization the
// page is in: its name and address, changed by an owner or admin, and its members, whose roles an
// owner or admin changes and whom they remove. Anyone may leave. Every refusal is the server's; the
// page only hides what the person's role cannot do.

type OrganizationAnswer = Awaited<
  ReturnType<typeof api.api.v1.organization.get>
>["data"];
type Organization = Extract<NonNullable<OrganizationAnswer>, { slug: string }>;
type MembersAnswer = Awaited<
  ReturnType<typeof api.api.v1.organization.members.get>
>["data"];
type Member = Extract<
  NonNullable<MembersAnswer>,
  { data: unknown }
>["data"][number];

// t('organizations.roles.owner', 'Owner')
// t('organizations.roles.admin', 'Admin')
// t('organizations.roles.member', 'Member')
const ROLE_KEYS: Record<OrganizationRole, string> = {
  owner: "organizations.roles.owner",
  admin: "organizations.roles.admin",
  member: "organizations.roles.member",
};

const SKELETON_KEYS = ["org-field-0", "org-field-1", "org-member-0"];

const MEMBERS_ID = "organization-members";

export function SettingsOrganizationPage() {
  const { t } = useTranslation();
  const { user, refresh } = useAuth();
  const { showToast } = useToast();
  const { setCanManage: setCanManageDeletion } = useOrganizationDeletion();
  const confirm = useModalController<ConfirmPayload>();
  const [organization, setOrganization] = useState<Organization | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [rulesDirty, setRulesDirty] = useState(false);
  // NOTE: fazer-ai/projects#1485. A save of the address was refused for the unsaved instructions. The
  // notice goes when they are saved or discarded, or when this form changes.
  const [waitsForRules, setWaitsForRules] = useState(false);
  const onRulesDirty = useCallback((dirty: boolean) => {
    setRulesDirty(dirty);
    if (!dirty) setWaitsForRules(false);
  }, []);
  const [slugServerError, setSlugServerError] = useState<string | null>(null);
  // NOTE: fazer-ai/projects#851. The address follows the name as it is typed until the person writes
  // it by hand in this edit; discarding or saving hands it back to the name.
  const [slugByHand, setSlugByHand] = useState(false);
  const [busyMember, setBusyMember] = useState<string | null>(null);
  // NOTE: what the invites section does after a send or a revoke.
  const invitesProps: { onChange?: () => void } = {
    // NOTE: the Cloud reads the plan's seats again, since an open invite holds a seat (#695).
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [org, list] = await Promise.all([
        api.api.v1.organization.get(),
        api.api.v1.organization.members.get(),
      ]);
      if (
        !org.data ||
        !("slug" in org.data) ||
        !list.data ||
        !("data" in list.data)
      ) {
        setLoadError({
          status: org.error?.status ?? list.error?.status ?? null,
        });
        return;
      }
      setLoadError(null);
      setOrganization(org.data);
      setName(org.data.name);
      setSlug(org.data.slug);
      setMembers(list.data.data);
    } catch {
      setLoadError({ status: null });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const role = (organization?.role ?? null) as OrganizationRole | null;
  const canManage = role === "owner" || role === "admin";
  const normalizedSlug = normalizeOrganizationSlug(slug);
  const nameChanged = !!organization && name.trim() !== organization.name;
  const slugChanged = !!organization && normalizedSlug !== organization.slug;
  const isDirty = canManage && (nameChanged || slugChanged);
  const slugProblem = slugChanged
    ? organizationSlugProblem(normalizedSlug)
    : null;
  const slugError =
    slugProblem === "reserved"
      ? t("organizations.slugReserved", "This address is reserved by the app.")
      : slugProblem === "format"
        ? t(
            "organizations.slugFormat",
            "2 to 32 characters, only lowercase letters, numbers and hyphens. No hyphen at the start, at the end or next to another.",
          )
        : slugServerError;
  const nameError =
    nameChanged && name.trim() === ""
      ? t("organizations.nameRequired", "The organization needs a name.")
      : null;

  useUnsavedChanges(isDirty);

  const notice = waitsForRules
    ? t(
        "organizations.rulesUnsaved",
        "Save or discard the instructions for agents before changing the address.",
      )
    : formError;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!isDirty || slugProblem || nameError || saving || !organization) return;
    // NOTE: a new address reloads the page, which would drop the instructions being written below
    // (fazer-ai/projects#1345).
    if (slugChanged && rulesDirty) {
      setFormError(null);
      setWaitsForRules(true);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const { data, error } = await api.api.v1.organization.patch({
        ...(nameChanged ? { name: name.trim() } : {}),
        ...(slugChanged ? { slug: normalizedSlug } : {}),
      });
      if (!data || !("slug" in data)) {
        if (error?.status === 422 && slugChanged)
          setSlugServerError(
            apiErrorMessage(
              t,
              error,
              t("organizations.slugTaken", "This address is already in use."),
            ),
          );
        else
          setFormError(
            apiErrorMessage(
              t,
              error,
              t("organizations.saveFailed", "Could not save the organization."),
            ),
          );
        return;
      }
      if (data.slug !== organization.slug) {
        // NOTE: the page lives under the slug, so a new one is a new address: the old one names
        // nothing from now on (fazer-ai/projects#872). The saved values
        // become the form's baseline first, synchronously, so the guard stands down and the browser
        // does not ask whether to leave a form that is already saved (Codex r3 on #771).
        flushSync(() => {
          setOrganization(data);
          setName(data.name);
          setSlug(data.slug);
        });
        window.location.assign(appHref("/settings/organization", data.slug));
        return;
      }
      setOrganization(data);
      setName(data.name);
      setSlugByHand(false);
      showToast(t("organizations.saved", "Organization saved"), "success");
      void refresh();
    } catch {
      setFormError(
        t("organizations.saveFailed", "Could not save the organization."),
      );
    } finally {
      setSaving(false);
    }
  };

  const changeRole = async (member: Member, next: OrganizationRole) => {
    setBusyMember(member.id);
    try {
      const { data, error } = await api.api.v1.organization
        .members({ userId: member.id })
        .patch({ role: next });
      if (!data || !("role" in data)) {
        showToast(
          apiErrorMessage(
            t,
            error,
            t("organizations.roleFailed", "Could not change the role."),
          ),
          "error",
        );
        return;
      }
      setMembers((current) =>
        current
          ? current.map((item) => (item.id === member.id ? data : item))
          : current,
      );
      // NOTE: a change of one's own role moves only the role the page acts with; the name and the
      // address being typed stay as they are (Codex r6 on #771).
      if (member.id === user?.id) {
        setOrganization((current) =>
          current ? { ...current, role: data.role } : current,
        );
        setCanManageDeletion(data.role === "owner");
        void refresh();
      }
    } catch {
      showToast(
        t("organizations.roleFailed", "Could not change the role."),
        "error",
      );
    } finally {
      setBusyMember(null);
    }
  };

  const remove = (member: Member) => {
    const self = member.id === user?.id;
    confirm.open({
      title: self
        ? t("organizations.leaveTitle", "Leave {{name}}?", {
            name: organization?.name ?? "",
          })
        : t("organizations.removeTitle", "Remove {{name}}?", {
            name: member.name || `@${member.handle}`,
          }),
      message: self
        ? t(
            "organizations.leaveMessage",
            "You will no longer see anything in this organization. Your agents' keys here are revoked, your review requests end and your subscriptions and reminders here are deleted. Your tasks, comments and assignments stay.",
          )
        : t(
            "organizations.removeMessage",
            "They will no longer see anything in this organization. Their agents' keys here are revoked, their review requests end and their subscriptions and reminders here are deleted. Their tasks, comments and assignments stay.",
          ),
      confirmLabel: self
        ? t("organizations.leave", "Leave")
        : t("organizations.remove", "Remove"),
      danger: true,
      onConfirm: async () => {
        const { error } = await api.api.v1.organization
          .members({ userId: member.id })
          .delete();
        if (error) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t("organizations.removeFailed", "Could not remove the member."),
            ),
            "error",
          );
          throw new Error("remove failed");
        }
        if (self) {
          // NOTE: this tab may have no socket to hear the removal, so it drops the organization's
          // offline copy itself before it leaves (Codex r7 on #771).
          await clearOrganizationOfflineData();
          window.location.assign(appHref("/", null));
          return;
        }
        setMembers((current) =>
          current ? current.filter((item) => item.id !== member.id) : current,
        );
        showToast(t("organizations.removed", "Member removed"), "success");
      },
    });
  };

  return (
    <DataBoundary
      loading={loading}
      error={loadError !== null}
      errorStatus={loadError?.status}
      errorLabel={t(
        "organizations.loadError",
        "Could not load the organization.",
      )}
      onRetry={load}
      skeleton={
        <div className="flex flex-col gap-5">
          {SKELETON_KEYS.map((key) => (
            <div key={key} className="flex flex-col gap-2">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-8 w-full" />
            </div>
          ))}
        </div>
      }
    >
      {organization && members && (
        <>
          <form onSubmit={handleSubmit} noValidate>
            <SettingsSection
              title={t("settings.organization", "Organization")}
              description={t(
                "organizations.subtitle",
                "The name everyone in it sees and the address its pages live under.",
              )}
              footer={
                canManage ? (
                  <>
                    {notice && (
                      <p role="alert" className="mr-auto text-sm text-error">
                        {notice}
                      </p>
                    )}
                    <Button
                      variant="ghost"
                      disabled={!isDirty || saving}
                      onClick={() => {
                        setName(organization.name);
                        setSlug(organization.slug);
                        setSlugByHand(false);
                        setSlugServerError(null);
                        setFormError(null);
                        setWaitsForRules(false);
                      }}
                    >
                      {t("profile.discard", "Discard changes")}
                    </Button>
                    <Button
                      type="submit"
                      loading={saving}
                      disabled={
                        !isDirty || slugProblem !== null || nameError !== null
                      }
                    >
                      {t("common.save", "Save")}
                    </Button>
                  </>
                ) : undefined
              }
            >
              <div className="px-4 py-3.5">
                <FormField label={t("common.name", "Name")} error={nameError}>
                  <Input
                    value={name}
                    onChange={(e) => {
                      const next = e.target.value;
                      setName(next);
                      setFormError(null);
                      setWaitsForRules(false);
                      if (!slugByHand) {
                        // NOTE: the saved name is the saved address, and no name keeps it too.
                        const trimmed = next.trim();
                        setSlug(
                          trimmed === "" || trimmed === organization.name
                            ? organization.slug
                            : organizationSlugBase(trimmed),
                        );
                        setSlugServerError(null);
                      }
                    }}
                    maxLength={ORGANIZATION_NAME_MAX_LENGTH}
                    disabled={saving || !canManage}
                  />
                </FormField>
              </div>
              <div className="px-4 py-3.5">
                <FormField
                  label={t("organizations.slug", "Address")}
                  error={slugError}
                  helperText={t(
                    "organizations.slugHelp",
                    "Pages of this organization open at {{url}}",
                    {
                      url: appUrl("/", normalizedSlug || organization.slug),
                    },
                  )}
                  required
                >
                  <Input
                    value={slug}
                    onChange={(e) => {
                      setSlug(e.target.value);
                      setSlugByHand(true);
                      setSlugServerError(null);
                      setFormError(null);
                      setWaitsForRules(false);
                    }}
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={saving || !canManage}
                  />
                </FormField>
                {/* NOTE: fazer-ai/projects#851, the Slack model: the address left behind is free at
                    once, so the person is told before saving. */}
                {slugChanged && !slugProblem && (
                  <p role="note" className="mt-2 text-sm text-text-secondary">
                    {t(
                      "organizations.slugReleaseWarning",
                      "As soon as you save, links and bookmarks with the old address will stop opening this organization. Any other organization can use the old address right away.",
                    )}
                  </p>
                )}
              </div>
            </SettingsSection>
          </form>

          <OrganizationAgentInstructionsSection
            canManage={canManage}
            onDirtyChange={onRulesDirty}
          />

          {/* NOTE: an anchor for the plan section's "See members" (#695). */}
          <div id={MEMBERS_ID} className="scroll-mt-4">
            <SettingsSection
              title={t("organizations.members", "Members")}
              description={
                canManage
                  ? t(
                      "organizations.membersManage",
                      "Owners and admins change roles and remove members. Only an owner makes or unmakes another owner.",
                    )
                  : t(
                      "organizations.membersRead",
                      "Everyone in this organization. Owners and admins manage the list.",
                    )
              }
            >
              {members.map((member) => {
                const self = member.id === user?.id;
                const memberRole = member.role as OrganizationRole;
                const canChangeThis =
                  canManage && (role === "owner" || memberRole !== "owner");
                const canRemoveThis = self || canChangeThis;
                const label = member.name || `@${member.handle}`;
                return (
                  <SettingsRow
                    key={member.id}
                    label={
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Avatar
                          name={member.name}
                          email={member.email ?? member.handle}
                          avatarUrl={member.avatarUrl}
                          size="sm"
                        />
                        <span className="min-w-0">
                          <span className="block truncate">
                            {label}
                            {self && (
                              <span className="text-text-muted">
                                {" "}
                                {t("organizations.you", "(you)")}
                              </span>
                            )}
                          </span>
                          <span className="block truncate text-xs font-normal text-text-muted">
                            {member.email
                              ? `@${member.handle} · ${member.email}`
                              : `@${member.handle}`}
                            {member.deactivated &&
                              ` · ${t("organizations.deactivated", "deactivated")}`}
                          </span>
                        </span>
                      </span>
                    }
                  >
                    <div className="flex items-center gap-2">
                      {canChangeThis ? (
                        <Select
                          aria-label={t(
                            "organizations.roleOf",
                            "Role of {{name}}",
                            { name: label },
                          )}
                          value={memberRole}
                          disabled={busyMember === member.id}
                          onChange={(e) =>
                            void changeRole(
                              member,
                              e.target.value as OrganizationRole,
                            )
                          }
                        >
                          {(role === "owner"
                            ? (["owner", "admin", "member"] as const)
                            : (["admin", "member"] as const)
                          ).map((value) => (
                            <option key={value} value={value}>
                              {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ROLE_KEYS */}
                              {t(ROLE_KEYS[value])}
                            </option>
                          ))}
                        </Select>
                      ) : (
                        <Badge
                          variant={
                            memberRole === "member" ? "secondary" : "primary"
                          }
                        >
                          {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ROLE_KEYS */}
                          {t(ROLE_KEYS[memberRole])}
                        </Badge>
                      )}
                      {canRemoveThis && (
                        <Button
                          variant="ghost"
                          disabled={busyMember === member.id}
                          onClick={() => remove(member)}
                        >
                          {self
                            ? t("organizations.leave", "Leave")
                            : t("organizations.remove", "Remove")}
                        </Button>
                      )}
                    </div>
                  </SettingsRow>
                );
              })}
            </SettingsSection>
          </div>
          {/* NOTE: fazer-ai/projects#650. The invites are an owner's or admin's to manage. */}
          {canManage && (
            <OrganizationInvitesSection confirm={confirm} {...invitesProps} />
          )}
          {/* NOTE: fazer-ai/projects#885. Only an owner schedules or cancels, and the section itself
              knows who is one: a member promoted while the page is open sees it with no reload. */}
          <OrganizationDeletionSection
            slug={organization.slug}
            confirm={confirm}
            isOwner={role === "owner"}
          />
          <ConfirmDialog modal={confirm} />
        </>
      )}
    </DataBoundary>
  );
}
