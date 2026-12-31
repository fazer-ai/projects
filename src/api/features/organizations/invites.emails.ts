import { translate } from "@/api/lib/i18n";
import { inviteLabel } from "@/api/lib/mail/labels";
import { type RenderedEmail, renderEmail } from "@/api/lib/mail/layout";
import config from "@/config";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). The `organization_invite` message:
// the organization's name, who invited and a button to the invite's page. Literal keys only, so
// `bun i18n:extract` finds every one of them.
export function organizationInviteEmail(params: {
  email: string;
  organizationName: string;
  invitedBy: string;
  url: string;
  days: number;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    email: params.email,
    organization: params.organizationName,
    invitedBy: params.invitedBy,
    days: params.days,
  };
  return renderEmail({
    label: inviteLabel(),
    subject: translate(
      "email.organizationInvite.subject",
      "{{invitedBy}} invited you to {{organization}} on {{appName}}",
      values,
    ),
    preheader: translate(
      "email.organizationInvite.preheader",
      "Accept the invite to join {{organization}}. It expires in {{days}} days.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.organizationInvite.heading",
          "Join {{organization}}",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.organizationInvite.body",
          "{{invitedBy}} invited {{email}} to the organization {{organization}} on {{appName}}. Sign in or create your account with this address to accept.",
          values,
        ),
      },
      {
        type: "button",
        label: translate("email.organizationInvite.action", "Accept invite"),
        url: params.url,
      },
      {
        type: "note",
        text: translate(
          "email.organizationInvite.expiry",
          "The invite expires in {{days}} days and can only be used once, by {{email}}.",
          values,
        ),
      },
      {
        type: "note",
        text: translate(
          "email.organizationInvite.ignore",
          "If you weren't expecting this invite, ignore this email.",
        ),
      },
    ],
    footer: translate(
      "email.organizationInvite.footer",
      "You received this email because someone in {{organization}} invited this address.",
      values,
    ),
  });
}
