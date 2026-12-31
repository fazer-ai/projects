import { expect, test } from "bun:test";
import {
  passwordChangedEmail,
  passwordResetCodeEmail,
  signInCodeEmail,
  signupAccountExistsEmail,
  signupCodeEmail,
} from "@/api/features/auth/auth.emails";
import { bugReportDestinationTestEmail } from "@/api/features/bug-reports/bug-reports.emails";
import { organizationDeletionCanceledEmail } from "@/api/features/deletion/deletion.emails";
import { notificationEmail } from "@/api/features/notifications/email/notification-email.text";
import { organizationInviteEmail } from "@/api/features/organizations/invites.emails";
import { exportReadyEmail } from "@/api/features/portability/exports.emails";
import { requestContext } from "@/api/lib/i18n";

// NOTE: what the reader sees before the title: an alert must not read as a code to get in, nor as a notice.
test("each message says its kind, in the reader's language and colour", () => {
  const email = "ana@example.com";
  const url = "https://projects.example/login";
  const code = { email, code: "482913", minutes: 15, origin: null };
  const notification = (
    isTask: boolean,
    kind: "comment" | "storage_threshold",
  ) =>
    notificationEmail({
      entries: [
        {
          kind,
          payload: { task: { title: "Plano" }, project: { title: "Site" } },
          actor: null,
        },
      ],
      organization: "Acme",
      isTask,
      url,
      settingsUrl: url,
    });
  const messages = () => [
    passwordResetCodeEmail(code),
    signupCodeEmail(code),
    signInCodeEmail(code),
    passwordChangedEmail({ email, resetUrl: url, origin: null }),
    signupAccountExistsEmail({
      email,
      loginUrl: url,
      resetUrl: url,
      origin: null,
    }),
    notification(true, "comment"),
    notification(false, "comment"),
    notification(false, "storage_threshold"),
    organizationInviteEmail({
      email,
      organizationName: "Acme",
      invitedBy: "Ana",
      url,
      days: 7,
    }),
    organizationDeletionCanceledEmail({
      organizationName: "Acme",
      dueDate: "1/1",
      canceledBy: "Ana",
      url,
    }),
    exportReadyEmail({
      organizationName: "Acme",
      scope: "personal",
      size: 10,
      url,
      days: 7,
    }),
    bugReportDestinationTestEmail({ name: "Time" }),
  ];
  const labels = (locale: "en" | "pt-BR") =>
    requestContext.run({ locale }, () =>
      messages().map(({ text }) => text.split("\n")[0]),
    );
  expect(labels("en")).toEqual([
    "Security alert",
    "Access code",
    "Access code",
    "Security alert",
    "Account",
    "Task",
    "Project",
    "Organization",
    "Invitation",
    "Organization",
    "Export",
    "Problem report",
  ]);
  expect(labels("pt-BR")).toEqual([
    "Alerta de segurança",
    "Código de acesso",
    "Código de acesso",
    "Alerta de segurança",
    "Conta",
    "Tarefa",
    "Projeto",
    "Organização",
    "Convite",
    "Organização",
    "Exportação",
    "Relato de problema",
  ]);
  const [reset, signup] = messages();
  expect(reset?.html).toContain("#d4561c");
  expect(signup?.html).toContain("#0f8a7e");
});
