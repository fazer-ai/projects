import { translate } from "@/api/lib/i18n";
import { organizationLabel } from "@/api/lib/mail/labels";
import { type RenderedEmail, renderEmail } from "@/api/lib/mail/layout";
import config from "@/config";

// NOTE: fazer-ai/projects#885 (docs/deletion.md). The three messages the owners of an organization get
// about its scheduled deletion: when it is scheduled, when it is cancelled, and a week before it runs.
// Literal keys only, so `bun i18n:extract` finds every one of them. The date comes formatted by the
// caller, in the language the message is written in.

type OrganizationDeletionValues = {
  organizationName: string;
  dueDate: string;
};

// NOTE: fazer-ai/projects#1597. The two sent while the deletion can still be cancelled.
type OpenDeletionValues = OrganizationDeletionValues & {
  cancelUrl: string;
  exportUrl: string;
};

function valuesOf(params: OrganizationDeletionValues) {
  return {
    appName: config.appName,
    organization: params.organizationName,
    date: params.dueDate,
  };
}

export function organizationDeletionScheduledEmail(
  params: OpenDeletionValues & { requestedBy: string },
): RenderedEmail {
  const values = { ...valuesOf(params), requestedBy: params.requestedBy };
  return renderEmail({
    label: organizationLabel(),
    subject: translate(
      "email.organizationDeletionScheduled.subject",
      "{{organization}} will be deleted on {{date}}",
      values,
    ),
    preheader: translate(
      "email.organizationDeletionScheduled.preheader",
      "Any owner can cancel until {{date}}.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.organizationDeletionScheduled.heading",
          "Deletion of {{organization}} scheduled",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.organizationDeletionScheduled.body",
          "{{requestedBy}} asked to delete the organization {{organization}} on {{appName}}. On {{date}} its projects, tasks, comments and files will be deleted for good, and nobody will be able to bring them back.",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.organizationDeletionScheduled.cancel",
          "Until then the organization keeps working as usual, and any owner can cancel the deletion in the organization's settings.",
          values,
        ),
      },
      {
        type: "button",
        label: translate(
          "email.organizationDeletionScheduled.action",
          "Cancel the deletion",
        ),
        url: params.cancelUrl,
      },
      {
        type: "link",
        text: translate(
          "email.organizationDeletionScheduled.export",
          "To keep a copy, you can export the organization before {{date}}:",
          values,
        ),
        label: translate(
          "email.organizationDeletionScheduled.exportAction",
          "Export and import",
        ),
        url: params.exportUrl,
      },
    ],
    footer: translate(
      "email.organizationDeletionScheduled.footer",
      "You received this email because you are an owner of {{organization}}.",
      values,
    ),
  });
}

export function organizationDeletionCanceledEmail(
  params: OrganizationDeletionValues & { url: string; canceledBy: string },
): RenderedEmail {
  const values = { ...valuesOf(params), canceledBy: params.canceledBy };
  return renderEmail({
    label: organizationLabel(),
    subject: translate(
      "email.organizationDeletionCanceled.subject",
      "The deletion of {{organization}} was cancelled",
      values,
    ),
    preheader: translate(
      "email.organizationDeletionCanceled.preheader",
      "Nothing will be deleted.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.organizationDeletionCanceled.heading",
          "Deletion of {{organization}} cancelled",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.organizationDeletionCanceled.body",
          "{{canceledBy}} cancelled the deletion of the organization {{organization}} that was scheduled for {{date}}. Nothing will be deleted, and the organization stays as it is.",
          values,
        ),
      },
      {
        type: "button",
        label: translate(
          "email.organizationDeletionCanceled.action",
          "Open the organization",
        ),
        url: params.url,
      },
    ],
    footer: translate(
      "email.organizationDeletionCanceled.footer",
      "You received this email because you are an owner of {{organization}}.",
      values,
    ),
  });
}

export function organizationDeletionWarningEmail(
  params: OpenDeletionValues,
): RenderedEmail {
  // NOTE: the subject names the due date, not a count of days: a queue that resumes late still
  // tells the truth.
  const values = valuesOf(params);
  return renderEmail({
    label: organizationLabel(),
    subject: translate(
      "email.organizationDeletionWarning.subject",
      "{{organization}} will be deleted on {{date}}",
      values,
    ),
    preheader: translate(
      "email.organizationDeletionWarning.preheader",
      "On {{date}}. Any owner can still cancel.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.organizationDeletionWarning.heading",
          "{{organization}} will be deleted on {{date}}",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.organizationDeletionWarning.body",
          "The deletion of the organization {{organization}} on {{appName}} is scheduled for {{date}}. From then on its projects, tasks, comments and files are gone for good.",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.organizationDeletionWarning.cancel",
          "To keep the organization, any owner can cancel the deletion in its settings until then.",
          values,
        ),
      },
      {
        type: "button",
        label: translate(
          "email.organizationDeletionWarning.action",
          "Cancel the deletion",
        ),
        url: params.cancelUrl,
      },
      {
        type: "link",
        text: translate(
          "email.organizationDeletionWarning.export",
          "To keep a copy, you can export the organization before {{date}}:",
          values,
        ),
        label: translate(
          "email.organizationDeletionWarning.exportAction",
          "Export and import",
        ),
        url: params.exportUrl,
      },
    ],
    footer: translate(
      "email.organizationDeletionWarning.footer",
      "You received this email because you are an owner of {{organization}}.",
      values,
    ),
  });
}

// NOTE: fazer-ai/projects#942. The person's own messages about the deletion of their account: when it
// is scheduled and when it is cancelled (the reminder a week before is fazer-ai/projects#943).
type AccountDeletionValues = { dueDate: string; url: string };

// NOTE: Codex r4 on #946. The scheduled message names the organizations that go with the account (all
// of them, also those a key that scheduled it may not name): the person may not have seen the screen's
// confirmation.
type AccountDeletionScheduledValues = AccountDeletionValues & {
  goesWith: string[];
};

export function accountDeletionScheduledEmail(
  params: AccountDeletionScheduledValues,
): RenderedEmail {
  const values = { appName: config.appName, date: params.dueDate };
  return renderEmail({
    subject: translate(
      "email.accountDeletionScheduled.subject",
      "Your account will be deleted on {{date}}",
      values,
    ),
    preheader: translate(
      "email.accountDeletionScheduled.preheader",
      "You can cancel until {{date}}.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.accountDeletionScheduled.heading",
          "Deletion of your account scheduled",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.accountDeletionScheduled.body",
          "You asked to delete your account on {{appName}}. On {{date}} your name, e-mail, sign-in methods, photo and preferences will be erased for good. What you wrote in organizations other people use stays there, signed as a deleted account.",
          values,
        ),
      },
      ...(params.goesWith.length > 0
        ? [
            {
              type: "paragraph" as const,
              text: translate(
                "email.accountDeletionScheduled.goesWith",
                "These organizations, where you are the only person, are deleted on the same date with everything in them: {{organizations}}.",
                { ...values, organizations: params.goesWith.join(", ") },
              ),
            },
          ]
        : []),
      {
        type: "paragraph",
        text: translate(
          "email.accountDeletionScheduled.cancel",
          "Until then your account works as usual. Signing in does not cancel the deletion: to keep your account, cancel it in your profile settings.",
          values,
        ),
      },
      {
        type: "button",
        label: translate(
          "email.accountDeletionScheduled.action",
          "Open profile settings",
        ),
        url: params.url,
      },
    ],
    footer: translate(
      "email.accountDeletionScheduled.footer",
      "You received this e-mail because the deletion of your account on {{appName}} was scheduled.",
      values,
    ),
  });
}

export function accountDeletionCanceledEmail(
  params: AccountDeletionValues,
): RenderedEmail {
  const values = { appName: config.appName, date: params.dueDate };
  return renderEmail({
    subject: translate(
      "email.accountDeletionCanceled.subject",
      "The deletion of your account was cancelled",
      values,
    ),
    preheader: translate(
      "email.accountDeletionCanceled.preheader",
      "Your account stays as it is.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.accountDeletionCanceled.heading",
          "Deletion of your account cancelled",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.accountDeletionCanceled.body",
          "The deletion of your account on {{appName}}, which was scheduled for {{date}}, was cancelled. Your account stays as it is.",
          values,
        ),
      },
      {
        type: "button",
        label: translate(
          "email.accountDeletionCanceled.action",
          "Open profile settings",
        ),
        url: params.url,
      },
    ],
    footer: translate(
      "email.accountDeletionCanceled.footer",
      "You received this e-mail because the deletion of your account on {{appName}} was cancelled.",
      values,
    ),
  });
}

// NOTE: fazer-ai/projects#943. A week before the due date, to the person. The subject names the date,
// not a count of days, so a queue that resumes late still tells the truth.
export function accountDeletionWarningEmail(
  params: AccountDeletionScheduledValues,
): RenderedEmail {
  const values = { appName: config.appName, date: params.dueDate };
  return renderEmail({
    subject: translate(
      "email.accountDeletionWarning.subject",
      "Your account will be deleted on {{date}}",
      values,
    ),
    preheader: translate(
      "email.accountDeletionWarning.preheader",
      "You can still cancel until {{date}}.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.accountDeletionWarning.heading",
          "Your account will be deleted on {{date}}",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.accountDeletionWarning.body",
          "On {{date}} your name, e-mail, sign-in methods, photo and preferences on {{appName}} will be erased for good. What you wrote in organizations other people use stays there, signed as a deleted account.",
          values,
        ),
      },
      ...(params.goesWith.length > 0
        ? [
            {
              type: "paragraph" as const,
              text: translate(
                "email.accountDeletionWarning.goesWith",
                "These organizations, where you are the only person, are deleted on the same date with everything in them: {{organizations}}.",
                { ...values, organizations: params.goesWith.join(", ") },
              ),
            },
          ]
        : []),
      {
        type: "paragraph",
        text: translate(
          "email.accountDeletionWarning.cancel",
          "To keep your account, cancel the deletion in your profile settings before then.",
          values,
        ),
      },
      {
        type: "button",
        label: translate(
          "email.accountDeletionWarning.action",
          "Open profile settings",
        ),
        url: params.url,
      },
    ],
    footer: translate(
      "email.accountDeletionWarning.footer",
      "You received this e-mail because the deletion of your account on {{appName}} is scheduled.",
      values,
    ),
  });
}
