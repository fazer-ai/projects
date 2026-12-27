import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useCopyText } from "@/client/components/CopyFallback";
import { useToast } from "@/client/components/Toast";
import { absoluteUrl } from "@/client/lib/deepLink";

// NOTE: fazer-ai/projects#463. Copies an address of the app, absolute, and says so: a
// comment's "Copy link" (#391), the task panel's and a task row's. An installed app (PWA) shows no
// address bar, so this is the only way to hand someone a link there.
// NOTE: a control that stays on screen passes `confirmsItself` and says it copied on itself (#535);
// the toast is for a menu item, which closes on select. A failure shows the address to copy by hand
// (`useCopyText`). Resolves to whether the copy landed.
export function useCopyLink({
  confirmsItself = false,
}: {
  confirmsItself?: boolean;
} = {}): (path: string) => Promise<boolean> {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const copyText = useCopyText();
  return useCallback(
    async (path: string) => {
      const copied = await copyText(
        absoluteUrl(path),
        t("task.comments.linkCopyFailed", "Could not copy the link"),
      );
      if (copied && !confirmsItself)
        showToast(t("task.comments.linkCopied", "Link copied"), "success");
      return copied;
    },
    [t, showToast, copyText, confirmsItself],
  );
}
