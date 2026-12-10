import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components/Toast";
import { useAttachmentLimits } from "@/client/contexts/AttachmentLimitsContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import {
  attachmentMarkdown,
  formatBytes,
  uploadAttachment,
} from "@/client/lib/attachments";
import { errorMessage } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#210. What a task's description and comments do with a pasted or dropped
// file: it becomes an attachment of the task, referenced in the markdown by the app's URL (an image
// embedded, any other file a link, `attachmentMarkdown`). Undefined while
// attachments are off (or not known yet), so the editor leaves the paste to the browser.
export function usePastedFiles(
  taskId: string,
): ((files: File[]) => Promise<string[]>) | undefined {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { invalidateAttachments } = useTasksLive();
  const { limits, shared } = useAttachmentLimits();
  // NOTE: a failed read of the limits is retried on the next live refresh (an event, focus) instead
  // of leaving pastes to the browser for the life of the panel (Codex r6 on #234), a change to this
  // task's attachments included, which rereads only what is scoped to them (Codex r2 on #293).
  useTasksLive(
    !shared && limits.data === undefined ? limits.reload : undefined,
    {
      attachmentsOf: taskId,
    },
  );
  const settings = limits.data;
  if (!settings?.configured) return undefined;
  return async (files) => {
    const snippets: string[] = [];
    for (const file of files) {
      if (file.size > settings.maxBytes) {
        showToast(
          t(
            "task.attachments.overLimitNamed",
            "{{name}} is over the {{limit}} limit",
            {
              name: file.name,
              limit: formatBytes(settings.maxBytes, i18n.language),
            },
          ),
          "error",
        );
        continue;
      }
      try {
        snippets.push(attachmentMarkdown(await uploadAttachment(taskId, file)));
      } catch (err) {
        showToast(
          errorMessage(
            t,
            err,
            t("task.attachments.failed", "Could not upload this file"),
          ),
          "error",
        );
      }
    }
    if (snippets.length > 0) invalidateAttachments(taskId);
    return snippets;
  };
}
