import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  Bug,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Info,
  Languages,
  LogOut,
  Monitor,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import { type ReactNode, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { Avatar } from "@/client/components/Avatar";
import {
  InstallAppModal,
  type ManualInstallMethod,
} from "@/client/components/InstallAppModal";
import { useModalController } from "@/client/components/Modal";
import { useConfirmLeave } from "@/client/components/NavGuard";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { UpdateDot } from "@/client/components/UpdateDot";
import { useAuth } from "@/client/contexts/AuthContext";
import { useOptionalBugReport } from "@/client/contexts/BugReportContext";
import { useTheme } from "@/client/contexts/ThemeContext";
import { useMediaQuery } from "@/client/hooks/useMediaQuery";
import { usePwa } from "@/client/hooks/usePwa";
import { LANGUAGES } from "@/client/lib/languages";
import {
  refreshMyBugReportUpdates,
  useMyBugReportUpdates,
} from "@/client/lib/myBugReportUpdates";
import { promptInstall } from "@/client/lib/pwa";
import { cn } from "@/client/lib/utils";

// t('theme.auto', 'Auto')
// t('theme.light', 'Light')
// t('theme.dark', 'Dark')
const AUTO_THEME = {
  value: "auto" as const,
  icon: Monitor,
  labelKey: "theme.auto",
};
const THEME_OPTIONS = [
  AUTO_THEME,
  { value: "light" as const, icon: Sun, labelKey: "theme.light" },
  { value: "dark" as const, icon: Moon, labelKey: "theme.dark" },
];

const menuItemCls =
  "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text-secondary outline-none transition-colors data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary";

const menuContentCls =
  "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 z-(--z-dropdown) overflow-hidden rounded-lg border border-border-hover bg-bg-secondary p-1 shadow-lg data-[state=closed]:animate-out data-[state=open]:animate-in";

const separatorCls = "-mx-1 my-1 h-px bg-border";

// NOTE: the phone submenu overlaps the menu: `w-44` wide, its right edge 3 steps inside the
// trigger's, and 7 steps below the trigger's top so the row that opened it stays visible. In steps
// of `--spacing` and read from the CSS when it opens, so they follow the density and the browser's
// font size like the `w-44` they offset (at comfortable density and a 20px font, `w-44` is 264px,
// not 176; Codex r1 on #201). `avoidCollisions` is off because Radix flips a submenu to the other
// side but never shifts it sideways, which is how it left the screen.
const OVERLAP_SUBMENU_STEPS = { width: 44, inset: 3, drop: 7 };

function spacingPx(): number {
  const root = getComputedStyle(document.documentElement);
  const rem = Number.parseFloat(root.fontSize) || 16;
  return (Number.parseFloat(root.getPropertyValue("--spacing")) || 0.25) * rem;
}

function OverlappingSubContent({ children }: { children: ReactNode }) {
  const step = spacingPx();
  const { width, inset, drop } = OVERLAP_SUBMENU_STEPS;
  return (
    <DropdownMenuPrimitive.SubContent
      sideOffset={-(width + inset) * step}
      alignOffset={drop * step}
      avoidCollisions={false}
      // NOTE: Radix still takes this submenu for one opening to the right, so a pointer leaving the
      // Language row down and to the left, into it, reads as leaving for the parent menu, which
      // takes the focus on its own container and would close it (Codex r1 on #201). That one focus
      // is ignored; focus on any item of the parent (the theme row, Settings) still closes it, and
      // the row's own pointer handling, which cancels a pending hover open, is left alone (r2, r3).
      onFocusOutside={(event) => {
        if ((event.target as Element | null)?.getAttribute("role") === "menu") {
          event.preventDefault();
        }
      }}
      className={cn(menuContentCls, "w-44 shadow-xl")}
    >
      {children}
    </DropdownMenuPrimitive.SubContent>
  );
}

export function UserMenu() {
  const portalContainer = usePortalContainer();
  const { t, i18n } = useTranslation();
  const { user, logout, bugReportsEnabled } = useAuth();
  const { theme, setTheme } = useTheme();
  const navigate = useNavigate();
  // NOTE: both leave the page, so a page form's unsaved edits are asked about first (#29).
  const confirmLeave = useConfirmLeave();
  const triggerLabelId = useId();
  const themeLabelId = useId();
  const { installMethod } = usePwa();
  const installModal = useModalController<ManualInstallMethod>();
  // NOTE: fazer-ai/projects#654. "Report a problem" and the dot that says one of the person's
  // reports has an update they have not seen.
  const bugReport = useOptionalBugReport();
  const updateLabelId = useId();
  const reportUpdates = useMyBugReportUpdates(bugReportsEnabled && !!user);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openingReport = useRef(false);

  const handleInstall = () => {
    if (installMethod === "prompt") {
      void promptInstall().catch((error: unknown) => {
        console.warn("Install prompt failed", error);
      });
    } else if (installMethod) {
      installModal.open(installMethod);
    }
  };

  const handleLogout = async () => {
    try {
      // NOTE: always navigate to /login; local session is cleared regardless of server response
      await logout();
    } catch (error) {
      console.warn("Logout request failed; signing out locally", error);
    } finally {
      navigate("/login");
    }
  };

  const email = user?.email ?? "";
  const displayName = user?.name?.trim() || email;
  const currentTheme =
    THEME_OPTIONS.find((option) => option.value === theme) ?? AUTO_THEME;
  const currentLanguage = LANGUAGES.find((l) => l.code === i18n.language);
  // NOTE: the width where the trigger shows its label (sm): below it the submenu has no room.
  const wideEnoughForSubmenu = useMediaQuery("(min-width: 640px)");
  const languageItems = (
    <DropdownMenuPrimitive.RadioGroup
      value={i18n.language}
      onValueChange={(value) => i18n.changeLanguage(value)}
    >
      {LANGUAGES.map((lang) => (
        <DropdownMenuPrimitive.RadioItem
          key={lang.code}
          value={lang.code}
          className={menuItemCls}
        >
          <span className="text-base" aria-hidden="true">
            {lang.flag}
          </span>
          <span className="flex-1">{lang.name}</span>
          <DropdownMenuPrimitive.ItemIndicator>
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
          </DropdownMenuPrimitive.ItemIndicator>
        </DropdownMenuPrimitive.RadioItem>
      ))}
    </DropdownMenuPrimitive.RadioGroup>
  );

  return (
    <>
      <DropdownMenuPrimitive.Root
        // NOTE: opening the menu reads the dot again, so it is current where the person looks for it.
        onOpenChange={(open) => {
          if (open && bugReportsEnabled && user) {
            void refreshMyBugReportUpdates();
          }
        }}
      >
        <DropdownMenuPrimitive.Trigger asChild>
          <button
            ref={triggerRef}
            type="button"
            // NOTE: fallback to `nav.userMenu` when email is missing (auth
            // bootstrap or partial-user states) so the trigger always has an
            // accessible name. When present, `aria-labelledby` wins over
            // `aria-label` and exposes the visible name (or email) instead.
            aria-label={t("nav.userMenu", "User menu")}
            aria-labelledby={email ? triggerLabelId : undefined}
            aria-describedby={reportUpdates ? updateLabelId : undefined}
            className="group inline-flex items-center gap-2 rounded-md py-1 pr-1.5 pl-1 text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary"
          >
            {email && (
              <span className="relative shrink-0">
                <Avatar
                  name={user?.name}
                  email={email}
                  avatarUrl={user?.avatarUrl}
                  size="sm"
                />
                {reportUpdates && (
                  <UpdateDot
                    label={false}
                    className="absolute -top-0.5 -right-0.5 ring-2 ring-bg-secondary"
                  />
                )}
              </span>
            )}
            {reportUpdates && (
              <span id={updateLabelId} className="sr-only">
                {t("bugReports.updateDot", "Update in your reports")}
              </span>
            )}
            {email && (
              <span
                id={triggerLabelId}
                className="hidden max-w-40 truncate font-medium @3xl/header:inline"
              >
                {displayName}
              </span>
            )}
            {/* NOTE: fazer-ai/projects#972, Codex r8 on #983. Under 24rem of header the chevron's
                room goes to the trail beside the search icon; the avatar alone still opens the
                menu. */}
            <ChevronDown
              aria-hidden="true"
              className="hidden h-3.5 w-3.5 text-text-muted transition-transform group-data-[state=open]:rotate-180 @sm/header:block"
            />
          </button>
        </DropdownMenuPrimitive.Trigger>

        <DropdownMenuPrimitive.Portal container={portalContainer}>
          <DropdownMenuPrimitive.Content
            align="end"
            sideOffset={6}
            className={cn(menuContentCls, "w-64")}
            // NOTE: after "Report a problem" the focus belongs to the report panel; the menu would
            // otherwise hand it back to its trigger once its exit animation ends.
            onCloseAutoFocus={(event) => {
              if (openingReport.current) {
                openingReport.current = false;
                event.preventDefault();
                bugReport?.descriptionRef.current?.focus();
              }
            }}
          >
            {email && (
              <>
                {/* NOTE: who is signed in, so an avatar-only trigger (mobile)
                  still has the name and email one tap away. Not an item: it
                  is skipped by arrow-key navigation. */}
                <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-2">
                  <Avatar
                    name={user?.name}
                    email={email}
                    avatarUrl={user?.avatarUrl}
                    size="md"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-text-primary">
                      {displayName}
                    </p>
                    {user?.name?.trim() && (
                      <p className="truncate text-xs text-text-muted">
                        {email}
                      </p>
                    )}
                  </div>
                  {user?.role === "ADMIN" && (
                    <span className="rounded-sm bg-accent-soft px-1.5 py-0.5 text-xs leading-none font-medium text-accent">
                      {t("settings.roleAdmin", "Admin")}
                    </span>
                  )}
                </div>
                <DropdownMenuPrimitive.Separator className={separatorCls} />
              </>
            )}

            {/* NOTE: the three theme options sit in one row. Each is a radio item
              with its own accessible name, and the row's label spells out the
              current choice, so the icons never carry meaning alone. */}
            <div className="flex items-center justify-between gap-2 py-0.5 pr-0.5 pl-2">
              <span id={themeLabelId} className="text-sm text-text-secondary">
                {t("theme.label", "Theme")}
                <span className="text-text-muted">
                  {" · "}
                  {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above THEME_OPTIONS */}
                  {t(currentTheme.labelKey)}
                </span>
              </span>
              <DropdownMenuPrimitive.RadioGroup
                value={theme}
                onValueChange={(value) => setTheme(value as typeof theme)}
                aria-labelledby={themeLabelId}
                className="flex gap-0.5 rounded-md border border-border bg-bg-tertiary p-0.5"
              >
                {THEME_OPTIONS.map(({ value, icon: Icon, labelKey }) => (
                  <DropdownMenuPrimitive.RadioItem
                    key={value}
                    value={value}
                    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above THEME_OPTIONS
                    aria-label={t(labelKey)}
                    className="grid h-6 w-7 place-items-center rounded-sm text-text-muted transition-colors outline-none data-[highlighted]:bg-bg-hover data-[highlighted]:text-text-primary data-[state=checked]:bg-bg-hover data-[state=checked]:text-text-primary"
                  >
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  </DropdownMenuPrimitive.RadioItem>
                ))}
              </DropdownMenuPrimitive.RadioGroup>
            </div>

            {/* NOTE: on a phone the menu (w-64) and a submenu beside it do not fit the viewport, and
              Radix flips the submenu to the other side without shifting it back on screen. Below
              sm it opens on top of the menu instead, just under its trigger, at a fixed width
              (fazer-ai/projects#200, from fazer-ai/bunfire@8ff27da). */}
            <DropdownMenuPrimitive.Sub>
              <DropdownMenuPrimitive.SubTrigger className={menuItemCls}>
                <Languages className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="flex-1">
                  {t("language.label", "Language")}
                </span>
                <span className="text-xs text-text-muted">
                  {currentLanguage?.name}
                </span>
                <ChevronRight
                  className="h-3.5 w-3.5 shrink-0 text-text-muted"
                  aria-hidden="true"
                />
              </DropdownMenuPrimitive.SubTrigger>
              <DropdownMenuPrimitive.Portal container={portalContainer}>
                {wideEnoughForSubmenu ? (
                  <DropdownMenuPrimitive.SubContent
                    sideOffset={6}
                    alignOffset={-5}
                    className={cn(menuContentCls, "min-w-44")}
                  >
                    {languageItems}
                  </DropdownMenuPrimitive.SubContent>
                ) : (
                  <OverlappingSubContent>{languageItems}</OverlappingSubContent>
                )}
              </DropdownMenuPrimitive.Portal>
            </DropdownMenuPrimitive.Sub>

            {/* NOTE: only where installing is something the user can actually do from here:
              Chromium's dialog, or the steps for a browser that has no API (docs/pwa.md). */}
            {installMethod && (
              <DropdownMenuPrimitive.Item
                onSelect={handleInstall}
                className={menuItemCls}
              >
                <Download className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{t("pwa.installApp", "Install app")}</span>
              </DropdownMenuPrimitive.Item>
            )}

            <DropdownMenuPrimitive.Item
              onSelect={() => confirmLeave(() => navigate("/settings"))}
              className={menuItemCls}
            >
              <Settings className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("nav.settings", "Settings")}</span>
            </DropdownMenuPrimitive.Item>

            {/* NOTE: fazer-ai/projects#654, BUG_REPORTS_ENABLED (docs/bug-reports.md). Opens the
                floating report panel, not a page, so the person stays on the screen they report. */}
            {bugReport?.enabled && (
              <DropdownMenuPrimitive.Item
                onSelect={() => {
                  openingReport.current = true;
                  bugReport.openReport(triggerRef.current);
                }}
                className={menuItemCls}
              >
                <Bug className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="flex-1">
                  {t("bugReports.menuItem", "Report a problem")}
                </span>
                {reportUpdates && <UpdateDot />}
              </DropdownMenuPrimitive.Item>
            )}

            {/* NOTE: the About tab carries the template's credit and the licence notices
                (AboutCreditSection). */}
            <DropdownMenuPrimitive.Item
              onSelect={() => confirmLeave(() => navigate("/settings/about"))}
              className={menuItemCls}
            >
              <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("nav.about", "About")}</span>
            </DropdownMenuPrimitive.Item>

            <DropdownMenuPrimitive.Separator className={separatorCls} />

            <DropdownMenuPrimitive.Item
              onSelect={() => confirmLeave(() => handleLogout())}
              className={menuItemCls}
            >
              <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{t("auth.logout", "Logout")}</span>
            </DropdownMenuPrimitive.Item>
          </DropdownMenuPrimitive.Content>
        </DropdownMenuPrimitive.Portal>
      </DropdownMenuPrimitive.Root>
      <InstallAppModal modal={installModal} />
    </>
  );
}
