import {
  AppWindow,
  type LucideIcon,
  Share,
  Smartphone,
  SquarePlus,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { Modal, type ModalController } from "@/client/components/Modal";
import type { InstallMethod } from "@/client/lib/pwa";

export type ManualInstallMethod = Exclude<InstallMethod, "prompt">;

interface Step {
  icon: LucideIcon;
  text: string;
}

// NOTE: The browsers that install with no API to call. All the app can do there is say where the
// browser's own command is. Wording follows the labels each OS shows (iOS 26: "Add to Home
// Screen" with an "Open as Web App" switch; macOS Sonoma+: File > Add to Dock).
export function InstallAppModal({
  modal,
}: {
  modal: ModalController<ManualInstallMethod>;
}) {
  const { t } = useTranslation();
  const method = modal.payload ?? "ios";

  const steps: Step[] =
    method === "ios"
      ? [
          {
            icon: Share,
            text: t(
              "pwa.install.ios.share",
              "Open the browser's Share menu (in Safari it may be under the ⋯ button).",
            ),
          },
          {
            icon: SquarePlus,
            text: t(
              "pwa.install.ios.add",
              "Tap Add to Home Screen, keeping Open as Web App on if it shows up.",
            ),
          },
          {
            icon: Smartphone,
            text: t(
              "pwa.install.ios.open",
              "Open the app from the new icon on your Home Screen.",
            ),
          },
        ]
      : [
          {
            icon: SquarePlus,
            text: t(
              "pwa.install.safariMac.add",
              "In the menu bar, choose File, then Add to Dock.",
            ),
          },
          {
            icon: AppWindow,
            text: t(
              "pwa.install.safariMac.open",
              "Open the app from the Dock, in its own window.",
            ),
          },
        ];

  return (
    <Modal
      modal={modal}
      size="sm"
      title={t("pwa.install.title", "Install the app")}
      description={t(
        "pwa.install.description",
        "This browser installs apps from its own menu, in a few steps.",
      )}
      footer={
        <div className="flex justify-end">
          <Button size="sm" onClick={modal.close}>
            {t("pwa.install.done", "Got it")}
          </Button>
        </div>
      }
    >
      <ol className="flex flex-col gap-3">
        {steps.map(({ icon: Icon, text }) => (
          <li
            key={text}
            className="flex items-start gap-3 text-sm text-text-primary"
          >
            <Icon
              className="mt-0.5 h-4 w-4 shrink-0 text-text-secondary"
              aria-hidden="true"
            />
            <span>{text}</span>
          </li>
        ))}
      </ol>
      {method === "ios" && (
        <p className="mt-4 text-xs text-text-muted">
          {t(
            "pwa.install.ios.loginNote",
            "The installed app keeps its own sign-in, separate from the browser, so you may need to sign in again there.",
          )}
        </p>
      )}
    </Modal>
  );
}
