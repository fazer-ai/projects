import { translate } from "@/api/lib/i18n";

// NOTE: the label above the title of the messages that are neither a code, a security alert nor about the account.
export const taskLabel = () => translate("email.label.task", "Task");
export const projectLabel = () => translate("email.label.project", "Project");
export const organizationLabel = () =>
  translate("email.label.organization", "Organization");
export const inviteLabel = () => translate("email.label.invite", "Invitation");
export const exportLabel = () => translate("email.label.export", "Export");
export const bugReportLabel = () =>
  translate("email.label.bugReport", "Problem report");
