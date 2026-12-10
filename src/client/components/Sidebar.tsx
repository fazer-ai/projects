import * as DialogPrimitive from "@radix-ui/react-dialog";
import { CircleArrowUp, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { Link, NavLink } from "react-router";

import { BrandLockup } from "@/client/components/BrandLockup";
import { OrganizationSwitcher } from "@/client/components/OrganizationSwitcher";
import { PortalContainerProvider } from "@/client/components/PortalContainer";
import { Tooltip } from "@/client/components/Tooltip";
import { useAuth } from "@/client/contexts/AuthContext";
import {
  SIDEBAR_COLLAPSED_WIDTH,
  useSidebar,
} from "@/client/contexts/SidebarContext";
import { navCount, useViewCounts } from "@/client/contexts/TasksLiveContext";
import { useThemedAsset } from "@/client/contexts/ThemeContext";
import { useAdminBugReportSummary } from "@/client/lib/adminBugReportSummary";
import { useAdminPendingUsers } from "@/client/lib/adminPendingUsers";
import { APP_BRAND } from "@/client/lib/brand";
import { useTakesEscapeUnderToast } from "@/client/lib/keyboard";
import {
  filterNavItems,
  groupNavItems,
  NAV_ITEMS,
  type NavItem,
} from "@/client/lib/navigation";
import { useHidesPageBehind } from "@/client/lib/pageBehindDialog";
import { useReturnFocus } from "@/client/lib/returnFocus";
import { useUpdateStatus } from "@/client/lib/updateStatus";
import { cn, isSafeHttpUrl } from "@/client/lib/utils";
import { SidebarResizer } from "./SidebarResizer";

type SidebarVariant = "desktop" | "mobile";

interface SidebarNavProps {
  items: NavItem[];
  variant: SidebarVariant;
  collapsed?: boolean;
  onNavigate?: () => void;
}

function SidebarNav({
  items,
  variant,
  collapsed = false,
  onNavigate,
}: SidebarNavProps) {
  const { t } = useTranslation();
  const isCollapsed = variant === "desktop" && collapsed;
  const groupIdPrefix = useId();
  const counts = useViewCounts();
  const { user, bugReportsEnabled } = useAuth();
  const bugReportSummary = useAdminBugReportSummary(
    bugReportsEnabled &&
      user?.role === "ADMIN" &&
      items.some((item) => item.badge === "adminBugReports"),
  );
  // NOTE: fazer-ai/projects#1032. The accounts waiting for verification count on the same item.
  const pendingUsers = useAdminPendingUsers(
    user?.role === "ADMIN" &&
      items.some((item) => item.badge === "adminBugReports"),
  );

  const renderItem = (item: NavItem, nested = false) => {
    const Icon = item.icon;
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments in src/client/lib/navigation.tsx
    const label = t(item.labelKey, item.defaultLabel);
    const count = item.countKey
      ? navCount(counts, item.countKey)
      : item.badge === "adminBugReports"
        ? (bugReportSummary?.new ?? 0) + (pendingUsers ?? 0)
        : undefined;
    const link = (
      <NavLink
        to={item.to}
        end={item.end ?? item.to === "/"}
        onClick={onNavigate}
        className={({ isActive }) =>
          cn(
            // NOTE: never re-centered when collapsed. The icon keeps its
            // left-aligned position (see SIDEBAR_COLLAPSED_WIDTH), which is
            // already the rail's center, so nothing jumps when the label goes.
            "flex items-center gap-3 rounded-md py-1.5 text-sm font-medium transition-colors",
            {
              // NOTE: a child sits under its parent's label; collapsed, the rail keeps every icon
              // on the same axis, so the indent goes with the label.
              "px-4": !nested || isCollapsed,
              "pr-4 pl-8": nested && !isCollapsed,
              "bg-bg-hover text-text-primary": isActive,
              "text-text-muted hover:bg-bg-tertiary hover:text-text-primary":
                !isActive,
            },
          )
        }
      >
        <Icon className="h-4 w-4 shrink-0" />
        {isCollapsed ? (
          // NOTE: accessible name for the icon-only collapsed link; the
          // Tooltip wrapping this link contributes aria-describedby, not
          // a name, so the link still needs its own label.
          <span className="sr-only">{count ? `${label} ${count}` : label}</span>
        ) : (
          <span className="truncate">{label}</span>
        )}
        {!isCollapsed && count !== undefined && count > 0 && (
          <span
            data-nav-count={item.countKey ?? item.badge}
            className="ml-auto text-xs text-text-muted tabular-nums"
          >
            {count}
          </span>
        )}
      </NavLink>
    );

    return (
      <li key={item.to}>
        {/* NOTE: wrap in <span> so Radix Tooltip's Slot does not clone the
            NavLink directly; cloning breaks NavLink's function className
            (isActive) by stringifying it during prop merge. The wrapper stays
            in both states, only disabled while expanded, so collapsing with
            the focus on a link keeps the focus there. */}
        <Tooltip
          content={count ? `${label} (${count})` : label}
          side="right"
          sideOffset={10}
          disabled={!isCollapsed}
        >
          <span className="block">{link}</span>
        </Tooltip>
        {item.children && item.children.length > 0 && (
          <ul className="mt-0.5 flex flex-col gap-0.5">
            {item.children.map((child) => renderItem(child, true))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <nav
      aria-label={t("nav.mainNavigation", "Main navigation")}
      className="flex flex-col gap-3 p-2"
    >
      {groupNavItems(items).map((group, index) => {
        const headingId = `${groupIdPrefix}-${index}`;
        const heading = group.section
          ? // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments in src/client/lib/navigation.tsx
            t(group.section.labelKey, group.section.defaultLabel)
          : null;
        return (
          <div key={group.section?.labelKey ?? "__root"}>
            {heading &&
              (isCollapsed ? (
                // NOTE: collapsed, a heading has no room; a hairline keeps the
                // groups apart and the heading stays for screen readers.
                <div className="mx-2 mb-2 h-px bg-border">
                  <span id={headingId} className="sr-only">
                    {heading}
                  </span>
                </div>
              ) : (
                <p
                  id={headingId}
                  className="mb-1 truncate px-2.5 text-xs font-medium text-text-muted"
                >
                  {heading}
                </p>
              ))}
            <ul
              aria-labelledby={heading ? headingId : undefined}
              className="flex flex-col gap-0.5"
            >
              {group.items.map((item) => renderItem(item))}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

// NOTE: shown next to the collapse control so the shortcut useSidebarShortcut
// already handles is discoverable. Read once: the platform does not change.
const COLLAPSE_SHORTCUT =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? "⌘B"
    : "Ctrl+B";

function SidebarCollapseToggle({ collapsed }: { collapsed: boolean }) {
  const { t } = useTranslation();
  const { toggleCollapsed } = useSidebar();
  const label = collapsed
    ? t("nav.expand", "Expand")
    : t("nav.collapse", "Collapse");
  const Icon = collapsed ? PanelLeftOpen : PanelLeftClose;

  const button = (
    <button
      type="button"
      onClick={toggleCollapsed}
      aria-pressed={!collapsed}
      aria-controls="app-sidebar"
      aria-keyshortcuts="Meta+B Control+B"
      className="flex w-full items-center gap-3 rounded-md px-4 py-1.5 text-sm text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary"
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {collapsed ? (
        <span className="sr-only">{label}</span>
      ) : (
        <>
          <span className="flex-1 truncate text-left">{label}</span>
          {/* NOTE: only once the sidebar is wide enough for label and hint side
              by side; mid-transition the hint would otherwise sit on top of
              the label for a few frames. */}
          <kbd className="hidden shrink-0 font-sans text-xs text-text-muted @min-[11rem]:inline">
            {COLLAPSE_SHORTCUT}
          </kbd>
        </>
      )}
    </button>
  );

  // NOTE: the same element in both states (the tooltip is only disabled while
  // expanded): swapping a wrapped for a bare button unmounted the one the
  // keyboard had just pressed, and the focus fell to <body>.
  return (
    <Tooltip
      content={`${label} (${COLLAPSE_SHORTCUT})`}
      side="right"
      sideOffset={10}
      disabled={!collapsed}
    >
      {button}
    </Tooltip>
  );
}

// NOTE: the operator's mark that a newer server version is out (fazer-ai/projects#739, ported from
// bunfire#542). The banner over the content says the same and can be dismissed; this stays until the
// server is updated. Only the instance operator (`users.role = ADMIN`) asks or sees it. It links to
// the release when the source names one that is an absolute http(s) URL.
function SidebarUpdateItem({
  collapsed,
  onNavigate,
}: {
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const update = useUpdateStatus(user?.role === "ADMIN");
  if (!update?.latestVersion) return null;

  const label = t("updates.sidebarBadge", "Version {{version}} available", {
    version: `v${update.latestVersion}`,
  });
  const className =
    "flex w-full items-center gap-3 rounded-md px-4 py-1.5 text-sm font-medium text-accent transition-colors hover:bg-bg-tertiary";
  const body = (
    <>
      <CircleArrowUp className="h-4 w-4 shrink-0" aria-hidden="true" />
      {collapsed ? (
        <span className="sr-only">{label}</span>
      ) : (
        <span className="truncate">{label}</span>
      )}
    </>
  );
  const trigger =
    update.releaseUrl && isSafeHttpUrl(update.releaseUrl) ? (
      <a
        href={update.releaseUrl}
        onClick={onNavigate}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
      >
        {body}
      </a>
    ) : (
      <span className={className}>{body}</span>
    );

  return (
    <Tooltip content={label} side="right" sideOffset={10} disabled={!collapsed}>
      {trigger}
    </Tooltip>
  );
}

function SidebarBrand({ collapsed }: { collapsed: boolean }) {
  return APP_BRAND ? (
    <BrandedSidebarBrand collapsed={collapsed} product={APP_BRAND.product} />
  ) : (
    <TemplateSidebarBrand collapsed={collapsed} />
  );
}

// NOTE: The project's own branding (APP_BRAND): its mark renders at the full 8 steps in both
// states, so collapsing only hides the wordmark and the product name.
function BrandedSidebarBrand({
  collapsed,
  product,
}: {
  collapsed: boolean;
  product: string;
}) {
  const { t } = useTranslation();
  const mark = useThemedAsset("/assets/logo-mark.png");
  return (
    <div className="mt-2 flex h-12 shrink-0 items-center overflow-hidden pl-4">
      <NavLink
        to="/"
        end
        aria-label={t("nav.home", "Home")}
        className="flex shrink-0 items-center rounded-md"
      >
        {collapsed ? (
          <img src={mark.src} alt="" className="size-8 max-w-none shrink-0" />
        ) : (
          <BrandLockup size="md" brand={{ product }} className="shrink-0" />
        )}
      </NavLink>
    </div>
  );
}

function TemplateSidebarBrand({ collapsed }: { collapsed: boolean }) {
  const { t } = useTranslation();
  const logo = useThemedAsset("/assets/logo.png");
  const mark = useThemedAsset("/assets/logo-mark.png");
  return (
    // NOTE: mt-2 + h-12 centers the logo on the panel's top bar, which starts
    // below the panel's own top margin. The symbol has the same size and x in
    // both states, so the swap only adds or removes the name: the mark renders
    // at 5 steps, and the wordmark is scaled so its own symbol (470px of the
    // asset's 816px height) also lands at 5 steps. The 5.5-step padding
    // offsets the wordmark's transparent left margin.
    <div
      className={cn("mt-2 flex h-12 shrink-0 items-center overflow-hidden", {
        "pl-4": collapsed,
        "pl-[calc(var(--spacing)*5.5)]": !collapsed,
      })}
    >
      <NavLink
        to="/"
        end
        aria-label={t("nav.home", "Home")}
        className="flex shrink-0 items-center rounded-md"
      >
        {/* NOTE: switched on the collapsed flag, so the logo always matches
            the sidebar's state. The wordmark keeps its natural width
            (shrink-0 + max-w-none) and the container clips it, so while the
            rail grows it is revealed, never squeezed. */}
        {collapsed ? (
          <span className="grid size-8 shrink-0 place-items-center">
            <img src={mark.src} alt="" className="size-5 max-w-none" />
          </span>
        ) : (
          <img
            src={logo.src}
            alt=""
            className="h-[calc(var(--spacing)*5*816/470)] w-auto max-w-none shrink-0"
          />
        )}
      </NavLink>
    </div>
  );
}

interface MobileSidebarProps {
  items: NavItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sections?: SidebarSections;
}

function MobileSidebar({
  items,
  open,
  onOpenChange,
  sections,
}: MobileSidebarProps) {
  const { t } = useTranslation();
  // NOTE: closes on Escape with a toast on screen too (fazer-ai/projects#302).
  const escapeUnderToast = useTakesEscapeUnderToast(() => onOpenChange(false));
  // NOTE: fazer-ai/projects#329. Opened by code from the header's menu button, with no Radix
  // Dialog.Trigger, so Radix's own return dropped focus on <body>. Called before the early return:
  // the opener is recorded in the render that mounts the drawer.
  const returnFocus = useReturnFocus(open);
  // NOTE: the page's live regions behind the drawer leave the accessibility tree (#334).
  const hidePageBehind = useHidesPageBehind();

  // NOTE: avoid mounting a Radix Portal on desktop viewports; only attach the
  // dialog tree while the drawer is actually open.
  if (!open) return null;

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-(--z-drawer-overlay) bg-overlay data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 md:hidden" />
        <DialogPrimitive.Content
          // NOTE: read by reportSuggestion.ts (fazer-ai/projects#654): no report suggestion while a modal
          // is open.
          data-app-modal=""
          ref={hidePageBehind}
          aria-describedby={undefined}
          {...escapeUnderToast}
          onCloseAutoFocus={returnFocus}
          className="fixed inset-y-0 left-0 z-(--z-drawer) flex w-72 max-w-[85vw] flex-col border-r border-border bg-bg-primary pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] shadow-lg data-[state=closed]:animate-out data-[state=closed]:slide-out-to-left data-[state=open]:animate-in data-[state=open]:slide-in-from-left md:hidden"
        >
          <PortalContainerProvider>
            <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-3">
              <DialogPrimitive.Title className="sr-only">
                {t("nav.mainNavigation", "Main navigation")}
              </DialogPrimitive.Title>
              <Link
                to="/"
                onClick={() => onOpenChange(false)}
                aria-label={t("nav.home", "Home")}
                className="flex items-center"
              >
                <BrandLockup size="sm" />
              </Link>
              <DialogPrimitive.Close
                aria-label={t("nav.closeMenu", "Close menu")}
                className="rounded-md p-1 text-text-muted transition-colors hover:bg-bg-tertiary hover:text-text-primary"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </DialogPrimitive.Close>
            </div>
            {/* NOTE: `relative`, as the desktop one below. */}
            <OrganizationSwitcher />
            <div className="sidebar-nav relative flex flex-1 flex-col overflow-y-auto">
              <SidebarNav
                items={items}
                variant="mobile"
                onNavigate={() => onOpenChange(false)}
              />
              {sections?.({
                collapsed: false,
                onNavigate: () => onOpenChange(false),
              })}
            </div>
            {/* NOTE: the drawer's only footer item, and drawn only when there is a newer version
                for the operator (fazer-ai/projects#739). */}
            <MobileSidebarFooter onNavigate={() => onOpenChange(false)} />
          </PortalContainerProvider>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function MobileSidebarFooter({ onNavigate }: { onNavigate: () => void }) {
  const { user } = useAuth();
  const update = useUpdateStatus(user?.role === "ADMIN");
  return (
    <>
      {update?.latestVersion && (
        <div className="shrink-0 border-t border-border p-2">
          <SidebarUpdateItem collapsed={false} onNavigate={onNavigate} />
        </div>
      )}
    </>
  );
}

// NOTE: Feature sections under the main navigation (the project tree, saved views), handed in by
// <Layout> so the shell itself carries no feature data and renders on its own. They scroll with the
// navigation.
export type SidebarSections = (options: {
  collapsed: boolean;
  onNavigate?: () => void;
}) => ReactNode;

export function Sidebar({ sections }: { sections?: SidebarSections }) {
  const { user } = useAuth();
  const { collapsed, width, mobileOpen, setMobileOpen } = useSidebar();
  const items = filterNavItems(NAV_ITEMS, user?.role);
  const effectiveWidth = collapsed ? SIDEBAR_COLLAPSED_WIDTH : width;

  return (
    <>
      <aside
        id="app-sidebar"
        style={{ width: effectiveWidth }}
        className="group/sidebar @container relative hidden shrink-0 flex-col bg-bg-primary transition-[width] duration-200 ease-out md:flex"
      >
        <SidebarBrand collapsed={collapsed} />
        <OrganizationSwitcher collapsed={collapsed} />
        {/* NOTE: `relative` so the collapsed links' `sr-only` labels scroll and clip with the
          nav, not against the shell around it (#108). */}
        <div className="sidebar-nav relative flex flex-1 flex-col overflow-y-auto">
          <SidebarNav items={items} variant="desktop" collapsed={collapsed} />
          {sections?.({ collapsed })}
        </div>
        <div className="flex shrink-0 flex-col gap-1 p-2">
          <SidebarUpdateItem collapsed={collapsed} />
          <SidebarCollapseToggle collapsed={collapsed} />
        </div>
        <SidebarResizer />
      </aside>

      <MobileSidebar
        items={items}
        open={mobileOpen}
        onOpenChange={setMobileOpen}
        sections={sections}
      />
    </>
  );
}
