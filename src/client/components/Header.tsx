import { Menu, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { BrandLockup } from "@/client/components/BrandLockup";
import { Breadcrumbs } from "@/client/components/Breadcrumbs";
import { NotificationBell } from "@/client/components/notifications/NotificationBell";
import { Tooltip } from "@/client/components/Tooltip";
import { TaskSearchBox } from "@/client/components/tasks/TaskSearchBox";
import { UserMenu } from "@/client/components/UserMenu";
import {
  trailBelongsTo,
  useCurrentPageTrail,
} from "@/client/contexts/PageTrailContext";
import { useQuickCapture } from "@/client/contexts/QuickCaptureContext";
import { useSidebar } from "@/client/contexts/SidebarContext";
import { useThemedAsset } from "@/client/contexts/ThemeContext";
import { cn } from "@/client/lib/utils";

export function Header() {
  const { t } = useTranslation();
  const { setMobileOpen } = useSidebar();
  const location = useLocation();
  const mark = useThemedAsset("/assets/logo-mark.png");
  const isHome = location.pathname === "/";
  // NOTE: a page with its own trail (a project) shows it on a phone too, so the logo shrinks to its
  // mark there and leaves the room to the parent's name.
  const pageTrail = useCurrentPageTrail();
  const hasTrail = trailBelongsTo(pageTrail, location.pathname);
  // NOTE: the trail shows something on a phone only with an ancestor: the current project's own
  // crumb is for screen readers there (Codex r9 on #983).
  const hasAncestors = hasTrail && (pageTrail?.crumbs.length ?? 0) > 1;

  return (
    // NOTE: a size container: the header is the content panel's top bar, so an expanded sidebar
    // takes its width away at any viewport, and the search box and the New task label follow what
    // is left rather than the window.
    <header className="@container/header flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 md:gap-4 md:px-6">
      {/* NOTE: the brand lives in the desktop sidebar; on mobile the sidebar
          is a drawer, so the header keeps the menu button and the brand. */}
      <div className="flex shrink-0 items-center gap-2 md:hidden">
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-label={t("nav.openMenu", "Open menu")}
          className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border-hover bg-bg-tertiary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary md:hidden"
        >
          <Menu className="h-4 w-4" />
        </button>
        <Link
          to="/"
          aria-current={isHome ? "page" : undefined}
          aria-label={t("nav.home", "Home")}
          // NOTE: fazer-ai/projects#972, Codex r8 on #983. On a project page with ancestors, under
          // 24rem of header the trail needs the mark's room for its "…" (at 320px in the comfortable
          // density it had none left beside the search icon); home stays a tap away in the drawer.
          className={cn("items-center gap-3", {
            flex: !hasAncestors,
            "hidden @sm/header:flex": hasAncestors,
          })}
        >
          {/* NOTE: fazer-ai/projects#972. Under 26rem of header the lockup leaves no room for the
              search icon beside the other controls (measured: at 390px in the comfortable density
              the account menu ran 11px off screen, at 320px in the compact one 15px), so it folds
              to its mark there too. */}
          {hasTrail ? (
            <img src={mark.src} alt="" className="h-5 w-auto" />
          ) : (
            <>
              <img
                src={mark.src}
                alt=""
                className="h-5 w-auto @[26rem]/header:hidden"
              />
              <BrandLockup size="sm" className="hidden @[26rem]/header:flex" />
            </>
          )}
        </Link>
      </div>

      <Breadcrumbs />

      {/* NOTE: never narrower than its own controls (min-w-min): a box squeezed below them spills
          its content leftwards over the breadcrumbs, which truncate instead. */}
      <div className="ml-auto flex min-w-min items-center justify-end gap-2">
        <TaskSearchBox />
        <QuickCaptureButton />
        <NotificationBell />
        <UserMenu />
      </div>
    </header>
  );
}

function QuickCaptureButton() {
  const { t } = useTranslation();
  const quickCapture = useQuickCapture();
  if (!quickCapture) return null;
  const label = t("quickCapture.title", "New task");
  return (
    <Tooltip
      content={
        <span className="flex items-center gap-2">
          {label}
          <kbd className="rounded border border-border px-1 font-mono text-2xs">
            N
          </kbd>
        </span>
      }
    >
      <button
        type="button"
        onClick={quickCapture.open}
        aria-label={label}
        aria-keyshortcuts="n"
        className="inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-border-hover bg-bg-tertiary px-2 text-sm whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary @2xl/header:px-3"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        <span className="hidden @2xl/header:inline">{label}</span>
      </button>
    </Tooltip>
  );
}
