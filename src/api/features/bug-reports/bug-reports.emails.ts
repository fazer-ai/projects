import { translate } from "@/api/lib/i18n";
import { bugReportLabel } from "@/api/lib/mail/labels";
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
  // NOTE: #1103, null for a report an admin marked resolved by hand, which names no version.
  version: string | null;
  description: string;
  // NOTE: the reply an admin wrote when marking it fixed for the next version (#524), if any.
  note?: string | null;
  reportsUrl: string;
}): RenderedEmail {
  const excerpt = excerptOf(params.description);
  const values = { appName: config.appName, version: params.version ?? "" };
  const versioned = params.version !== null;
  return renderEmail({
    label: bugReportLabel(),
    subject: versioned
      ? translate(
          "email.bugReportResolved.subject",
          "Fixed in version {{version}}: the problem you reported",
          values,
        )
      : translate(
          "email.bugReportResolved.subjectPlain",
          "Resolved: the problem you reported",
          values,
        ),
    preheader: versioned
      ? translate(
          "email.bugReportResolved.preheader",
          "The problem you reported in {{appName}} was fixed in version {{version}}.",
          values,
        )
      : translate(
          "email.bugReportResolved.preheaderPlain",
          "The problem you reported in {{appName}} was resolved.",
          values,
        ),
    blocks: [
      {
        type: "heading",
        text: versioned
          ? translate(
              "email.bugReportResolved.heading",
              "Fixed in version {{version}}",
              values,
            )
          : translate("email.bugReportResolved.headingPlain", "Resolved"),
      },
      {
        type: "paragraph",
        text: versioned
          ? translate(
              "email.bugReportResolved.body",
              "The problem you reported in {{appName}} was fixed in version {{version}}. Thank you for letting us know.",
              values,
            )
          : translate(
              "email.bugReportResolved.bodyPlain",
              "The problem you reported in {{appName}} was resolved. Thank you for letting us know.",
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

// NOTE: #1103, an admin closed the report as not a bug. The admin's message goes in full when there
// is one (it is written to this person and also shows in the conversation); the internal note never.
export function bugReportNotABugEmail(params: {
  description: string;
  message: string | null;
  reportsUrl: string;
}): RenderedEmail {
  const values = { appName: config.appName };
  return renderEmail({
    label: bugReportLabel(),
    subject: translate(
      "email.bugReportNotABug.subject",
      "About the problem you reported in {{appName}}",
      values,
    ),
    preheader: translate(
      "email.bugReportNotABug.preheader",
      "The team looked at your report and closed it as not a bug.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.bugReportNotABug.heading",
          "Your report was closed as not a bug",
        ),
      },
      ...(params.message
        ? [
            {
              type: "paragraph" as const,
              text: translate(
                "email.bugReportResolved.noteLead",
                "The team wrote:",
              ),
            },
            { type: "note" as const, text: params.message },
          ]
        : []),
      {
        type: "paragraph",
        text: translate("email.bugReportResolved.reportLead", "Your report:"),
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

// NOTE: #1103, an admin marked the report a duplicate of another one. The other report belongs to
// someone else, so the email names only its number; the reporter follows it from their own report.
export function bugReportDuplicateEmail(params: {
  id: string;
  originalId: string;
  description: string;
  reportsUrl: string;
}): RenderedEmail {
  const values = {
    appName: config.appName,
    id: params.id,
    original: params.originalId,
  };
  return renderEmail({
    label: bugReportLabel(),
    subject: translate(
      "email.bugReportDuplicate.subject",
      "The problem you reported in {{appName}} was already reported",
      values,
    ),
    preheader: translate(
      "email.bugReportDuplicate.preheader",
      "Your report #{{id}} follows report #{{original}}.",
      values,
    ),
    blocks: [
      {
        type: "heading",
        text: translate(
          "email.bugReportDuplicate.heading",
          "Already reported as #{{original}}",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate(
          "email.bugReportDuplicate.body",
          "The team already knows this problem from report #{{original}}. Your report follows it, and you get an email when it is fixed.",
          values,
        ),
      },
      {
        type: "paragraph",
        text: translate("email.bugReportResolved.reportLead", "Your report:"),
      },
      { type: "note", text: excerptOf(params.description) },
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
    label: bugReportLabel(),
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
    label: bugReportLabel(),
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
    label: bugReportLabel(),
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
