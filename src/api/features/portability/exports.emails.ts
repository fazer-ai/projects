import { requestLocale, translate } from "@/api/lib/i18n";
import { exportLabel } from "@/api/lib/mail/labels";
import { type RenderedEmail, renderEmail } from "@/api/lib/mail/layout";
import config from "@/config";
import { formatBytes } from "@/shared/bytes";

// NOTE: fazer-ai/projects#677 (docs/portability.md 3.4). The `export_ready` message: the organization,
// the size and a button to the app's export page, never to the file. A presigned link in a mailbox is
// the whole organization for whoever reads or forwards the message; the page asks for the session and
// its Download checks the caller again. Literal keys only, so `bun i18n:extract` finds every one.
export function exportReadyEmail(params: {
  organizationName: string;
  scope: "organization" | "personal";
  size: number;
  url: string;
  days: number;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    organization: params.organizationName,
    size: formatBytes(params.size, requestLocale()),
    days: params.days,
  };
  const personal = params.scope === "personal";
  return renderEmail({
    label: exportLabel(),
    subject: personal
      ? translate(
          "email.exportReady.subjectPersonal",
          "You can now download your Pessoal from {{organization}}",
          values,
        )
      : translate(
          "email.exportReady.subject",
          "You can now download the {{organization}} export",
          values,
        ),
    preheader: translate(
      "email.exportReady.preheader",
      "You have {{days}} days to get the zip from the app.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: personal
          ? translate(
              "email.exportReady.headingPersonal",
              "Pessoal export ready",
              values,
            )
          : translate(
              "email.exportReady.heading",
              "{{organization}} export is ready",
              values,
            ),
      },
      {
        type: "paragraph",
        text: personal
          ? translate(
              "email.exportReady.bodyPersonal",
              "The zip file for your Pessoal in {{organization}} is {{size}}. Go to the export page in {{appName}} to download it.",
              values,
            )
          : translate(
              "email.exportReady.body",
              "Your organization export is a {{size}} zip file. Go to the export page in {{appName}} to download it.",
              values,
            ),
      },
      {
        type: "button",
        label: translate("email.exportReady.action", "View in app"),
        url: params.url,
      },
      {
        type: "note",
        text: translate(
          "email.exportReady.expiry",
          "You have {{days}} days from when the zip is ready to download it before you need to request another export.",
          values,
        ),
      },
    ],
    footer: translate(
      "email.exportReady.footer",
      "We sent this email to let you know the export you requested is ready.",
      values,
    ),
  });
}

// NOTE: fazer-ai/projects#979 (docs/portability.md 3.7). An owner or admin asks each person to export
// their own Pessoal, which the organization's zip never holds, or the organization's deletion was
// scheduled (`deletionDate`). The button opens the export page with "Meu Pessoal" chosen.
export function personalExportRequestEmail(params: {
  organizationName: string;
  requestedBy: string | null;
  deletionDate: string | null;
  url: string;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    organization: params.organizationName,
    requestedBy: params.requestedBy ?? "",
    date: params.deletionDate ?? "",
  };
  const deletion = params.deletionDate !== null;
  return renderEmail({
    label: exportLabel(),
    subject: deletion
      ? translate(
          "email.personalExportRequest.subjectDeletion",
          "Export your Pessoal before {{organization}} is deleted on {{date}}",
          values,
        )
      : translate(
          "email.personalExportRequest.subject",
          "Request to export your Pessoal from {{organization}}",
          values,
        ),
    preheader: translate(
      "email.personalExportRequest.preheader",
      "Only you can export your Pessoal.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.personalExportRequest.heading",
          "Export your Pessoal",
          values,
        ),
      },
      {
        type: "paragraph",
        text: deletion
          ? translate(
              "email.personalExportRequest.bodyDeletion",
              "The deletion of {{organization}} is scheduled for {{date}}. Your Pessoal will be deleted along with the organization on that date. Only you can export your Pessoal, so request the export and download the zip before then.",
              values,
            )
          : params.requestedBy
            ? translate(
                "email.personalExportRequest.body",
                "{{requestedBy}} asked you to export your Pessoal from {{organization}}. The organization export leaves out your Pessoal, which only you can export. Open the export page with “My Pessoal” already selected and click “Request export.”",
                values,
              )
            : translate(
                "email.personalExportRequest.bodyAnonymous",
                "You’ve been asked to export your Pessoal from {{organization}}. The organization export leaves out your Pessoal, which only you can export. Open the export page with “My Pessoal” already selected and click “Request export.”",
                values,
              ),
      },
      {
        type: "button",
        label: translate(
          "email.personalExportRequest.action",
          "Open export page",
        ),
        url: params.url,
      },
    ],
    footer: translate(
      "email.personalExportRequest.footer",
      "You received this email because you’re a member of {{organization}} on {{appName}}.",
      values,
    ),
  });
}
