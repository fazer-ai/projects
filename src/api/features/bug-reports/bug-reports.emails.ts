import { translate } from "@/api/lib/i18n";
import { type RenderedEmail, renderEmail } from "@/api/lib/mail/layout";
import config from "@/config";

const EXCERPT_MAX = 300;

// NOTE: the closed loop of #506: sent to the reporter when an admin moves a report to resolved.
// Literal keys only, so `bun i18n:extract` finds them; the copy lives in src/api/locales/*.json.
// The excerpt is the reporter's own text, quoted back so they know which report this is.
function excerptOf(text: string): string {
  return text.length > EXCERPT_MAX
    ? `${text.slice(0, EXCERPT_MAX).trimEnd()}…`
    : text;
}

export function bugReportResolvedEmail(params: {
  version: string;
  description: string;
  // NOTE: the reply an admin wrote when marking it fixed for the next version (#524), if any.
  note?: string | null;
  reportsUrl: string;
}): RenderedEmail {
  const excerpt = excerptOf(params.description);
  const values = { appName: config.appName, version: params.version };
  return renderEmail({
    subject: translate(
      "email.bugReportResolved.subject",
      "Fixed in version {{version}}: the problem you reported",
      values,
    ),
    preheader: translate(
      "email.bugReportResolved.preheader",
      "The problem you reported in {{appName}} was fixed in version {{version}}.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.bugReportResolved.heading",
          "Fixed in version {{version}}",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.bugReportResolved.body",
          "The problem you reported in {{appName}} was fixed in version {{version}}. Thank you for letting us know.",
          values,
        ),
      },
      ...(params.note
        ? [
            {
              type: "paragraph" as const,
              text: translate(
                "email.bugReportResolved.noteLead",
                "The team wrote:",
              ),
            },
            { type: "note" as const, text: params.note },
            {
              type: "paragraph" as const,
              text: translate(
                "email.bugReportResolved.reportLead",
                "Your report:",
              ),
            },
          ]
        : []),
      { type: "note", text: excerpt },
      {
        type: "button",
        label: translate("email.bugReportResolved.cta", "See your reports"),
        url: params.reportsUrl,
      },
    ],
    footer: translate(
      "email.bugReportResolved.footer",
      "You received this email because you reported a problem in {{appName}}.",
      values,
    ),
  });
}

// NOTE: an admin answered a report (#524). The reply goes in full, since it is written to this person;
// the excerpt of their own report says which one it is, and the button opens it in Settings → Reports,
// where they can answer back.
// NOTE: images of a reply are never attached nor linked straight to their bytes (#524): they may show
// anything that was on the screen, and the email leaves the instance. The email says there are some,
// and the button opens the report, behind the reporter's own sign-in.
export function bugReportReplyEmail(params: {
  id: string;
  body: string;
  images: number;
  description: string;
  reportsUrl: string;
}): RenderedEmail {
  const values = { appName: config.appName, id: params.id };
  return renderEmail({
    subject: translate(
      "email.bugReportReply.subject",
      "Reply to the problem you reported in {{appName}}",
      values,
    ),
    preheader: translate(
      "email.bugReportReply.preheader",
      "The team of {{appName}} answered your report #{{id}}.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.bugReportReply.heading",
          "New reply to your report",
        ),
      },
      ...(params.body ? [{ type: "note" as const, text: params.body }] : []),
      ...(params.images > 0
        ? [
            {
              type: "paragraph" as const,
              text: translate(
                "email.bugReportReply.images",
                "The reply came with images. Open the report to see them.",
              ),
            },
          ]
        : []),
      {
        type: "paragraph",
        text: translate("email.bugReportReply.reportLead", "Your report:"),
      },
      { type: "note", text: excerptOf(params.description) },
      {
        type: "button",
        label: translate("email.bugReportReply.cta", "See and answer"),
        url: params.reportsUrl,
      },
    ],
    footer: translate(
      "email.bugReportResolved.footer",
      "You received this email because you reported a problem in {{appName}}.",
      values,
    ),
  });
}

// NOTE: sent to the addresses of an email destination (#508) when a report is stored. It names the
// reporter and quotes the description: it goes to the operators the admin listed, inside the
// instance's own team, and the images and context stay behind the inbox link.
export function bugReportNewEmail(params: {
  id: string;
  description: string;
  reporter: string;
  url: string;
}): RenderedEmail {
  const excerpt = excerptOf(params.description);
  const values = {
    appName: config.appName,
    id: params.id,
    reporter: params.reporter,
  };
  return renderEmail({
    subject: translate(
      "email.bugReportNew.subject",
      "New problem report #{{id}} in {{appName}}",
      values,
    ),
    preheader: translate(
      "email.bugReportNew.preheader",
      "{{reporter}} reported a problem.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate("email.bugReportNew.heading", "Report #{{id}}", values),
      },
      {
        type: "paragraph",
        text: translate(
          "email.bugReportNew.body",
          "{{reporter}} reported a problem in {{appName}}:",
          values,
        ),
      },
      { type: "note", text: excerpt },
      {
        type: "button",
        label: translate("email.bugReportNew.cta", "Open in the Admin"),
        url: params.url,
      },
    ],
    footer: translate(
      "email.bugReportNew.footer",
      "You received this email because this address is a destination of the problem reports of {{appName}}.",
      values,
    ),
  });
}

export function bugReportDestinationTestEmail(params: {
  name: string;
}): RenderedEmail {
  const values = { appName: config.appName, name: params.name };
  return renderEmail({
    subject: translate(
      "email.bugReportDestinationTest.subject",
      "Test of the destination {{name}} in {{appName}}",
      values,
    ),
    preheader: translate(
      "email.bugReportDestinationTest.preheader",
      "Problem reports of {{appName}} will reach this address.",
      values,
    ),
    blocks: [
      {
        type: "paragraph",
        text: translate(
          "email.bugReportDestinationTest.body",
          "This is a test. New problem reports of {{appName}} will be sent to this address through the destination {{name}}.",
          values,
        ),
      },
    ],
  });
}
