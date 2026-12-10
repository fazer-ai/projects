import { Settings } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { PanelLink } from "@/client/components/notifications/PanelLink";
import { Tooltip } from "@/client/components/Tooltip";

export const NOTIFICATION_SETTINGS_PATH = "/settings/notifications";

// NOTE: fazer-ai/projects#1130. The gear that leads from the notifications (the Inbox's header and
// the bell's panel) to what a person receives. A link, so a click and Enter both navigate and Back
// returns to where the person was; through PanelLink, so from the task panel a draft is asked about
// first, and in the bell's panel it closes the panel and does nothing while the panel is out of
// sight (its tooltip too). The span takes the tooltip's trigger, as in Sidebar.tsx, since PanelLink
// passes no ref.
export function NotificationSettingsLink({
  live = true,
  onNavigate,
}: {
  live?: boolean;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const label = t("inbox.settings", "Notification settings");
  const anchor = useRef<HTMLSpanElement>(null);
  // NOTE: the holdout verifier on #1131. A Tab right after the bell opens reaches the gear while the
  // panel is still out of sight, and the disabled tooltip drops the focus's request to open. Once the
  // panel shows, a gear that still holds the focus asks again, through the same focus event Radix
  // opens on, so the tooltip shows as it would for a Tab made a moment later. Only the keyboard can
  // focus the gear while the panel is hidden, since a pointer cannot reach it.
  useEffect(() => {
    if (!live) return;
    const link = anchor.current?.querySelector("a");
    if (!link || link !== document.activeElement) return;
    link.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  }, [live]);
  return (
    <Tooltip content={label} disabled={!live}>
      <span ref={anchor} className="inline-flex">
        <PanelLink
          to={NOTIFICATION_SETTINGS_PATH}
          live={live}
          onNavigate={onNavigate}
          label={label}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-text-secondary hover:text-text-primary"
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
        </PanelLink>
      </span>
    </Tooltip>
  );
}
