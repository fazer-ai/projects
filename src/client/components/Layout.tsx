import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AccountDeletionBanner } from "@/client/components/AccountDeletionBanner";
import { SavedViewsNav } from "@/client/components/board/SavedViewsNav";
import { ForgeConnectOutcome } from "@/client/components/forges/ForgeConnectOutcome";
import { Header } from "@/client/components/Header";
import { NamingOffer } from "@/client/components/NamingOffer";
import { OfflineBanner } from "@/client/components/OfflineBanner";
import { OrganizationDeletionBanner } from "@/client/components/OrganizationDeletionBanner";
import { PasskeyOffer } from "@/client/components/PasskeyOffer";
import { ProjectActionsProvider } from "@/client/components/projects/ProjectActions";
import { ProjectTree } from "@/client/components/projects/ProjectTree";
import { Sidebar, type SidebarSections } from "@/client/components/Sidebar";
import { StorageBanner } from "@/client/components/StorageBanner";
import {
  useQuickCaptureListSubmit,
  useQuickCaptureSubmit,
} from "@/client/components/tasks/useQuickCaptureSubmit";
import { UpdateBanner } from "@/client/components/UpdateBanner";
import { OrganizationDeletionProvider } from "@/client/contexts/OrganizationDeletionContext";
import { PageTrailProvider } from "@/client/contexts/PageTrailContext";
import { ProjectTreeProvider } from "@/client/contexts/ProjectTreeContext";
import { QuickCaptureProvider } from "@/client/contexts/QuickCaptureContext";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import { useSidebarShortcut } from "@/client/hooks/useSidebarShortcut";

interface LayoutProps {
  children: ReactNode;
}

const sidebarSections: SidebarSections = (options) => (
  <>
    <ProjectTree {...options} />
    <SavedViewsNav {...options} />
  </>
);

export function Layout({ children }: LayoutProps) {
  const { t } = useTranslation();
  useSidebarShortcut();
  const submitCapture = useQuickCaptureSubmit();
  const submitCaptureList = useQuickCaptureListSubmit();

  // NOTE: The project tree is part of the shell: the sidebar lists it and every project screen
  // reads it, so it is fetched once here, for a signed-in user only.
  return (
    <QuickCaptureProvider
      onSubmit={submitCapture}
      onSubmitList={submitCaptureList}
    >
      <ProjectTreeProvider>
        <SavedViewsProvider>
          <ProjectActionsProvider>
            <PageTrailProvider>
              <OrganizationDeletionProvider>
                {/* NOTE: the safe-area insets are non-zero only with viewport-fit=cover
                  (public/index.html): the notch in landscape and the home indicator, mostly in
                  the installed app. Below md the content panel runs to the bottom edge and the main element
                  pads its own scroll end instead, so the indicator sits over the panel's surface
                  rather than over a strip of another color. */}
                <div className="relative flex h-dvh overflow-hidden bg-bg-primary pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] md:pb-[env(safe-area-inset-bottom)]">
                  {/* NOTE: moves focus without navigating. A native fragment jump pushes a
                  history entry, so Back after using it lands on the same page, which
                  the unsaved-changes Back trap cannot tell from leaving it. */}
                  {/* biome-ignore lint/a11y/useValidAnchor: a skip link is an anchor by convention (WCAG G1) and the href keeps it working without JS; onClick only avoids the history entry */}
                  <a
                    href="#main-content"
                    onClick={(event) => {
                      event.preventDefault();
                      document.getElementById("main-content")?.focus();
                    }}
                    className="sr-only rounded-md bg-accent-solid px-3 py-1.5 text-sm text-accent-foreground focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-(--z-skip-link)"
                  >
                    {t("nav.skipToContent", "Skip to content")}
                  </a>
                  <Sidebar sections={sidebarSections} />
                  {/* NOTE: the content panel. The sidebar runs the full height beside it
                  and carries the brand; the header is the panel's own top bar. */}
                  <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-bg-secondary md:my-2 md:mr-2 md:rounded-xl md:border md:border-border">
                    <Header />
                    <OfflineBanner />
                    <UpdateBanner />
                    <OrganizationDeletionBanner />
                    <AccountDeletionBanner />
                    <StorageBanner />
                    <ForgeConnectOutcome />
                    {/* NOTE: `relative` makes the scroller the containing block of what it scrolls.
                    Without it an absolutely placed element inside (every `sr-only` label of a
                    task row) was placed against the page instead, outside this scroller's
                    overflow, so the last row mounted made the whole document taller than the
                    viewport, about 460px, and `window.scrollTo` moved the shell (#108).
                    `scrollbar-gutter: stable` keeps the content's width whether the scrollbar is
                    there or not (a browser with classic scrollbars): a page of a table that fits
                    the screen measures its rows by that width, and a width that moved with the
                    scrollbar read the two sizes in turn (Codex r21 on #971). */}
                    <main
                      id="main-content"
                      tabIndex={-1}
                      className="pb-[calc(--spacing(6)+env(safe-area-inset-bottom))] relative flex-1 [scrollbar-gutter:stable] overflow-y-auto px-4 pt-(--sticky-inset) focus:outline-none md:px-6 md:pb-6"
                    >
                      {children}
                    </main>
                  </div>
                  {/* NOTE: the cards that float over the page after a sign-in (the passkey offer, #298;
                    the suggestion to name the organization, fazer-ai/projects#851), stacked where the
                    toasts are: bottom right, full width at the bottom on a phone, clear of the
                    safe-area insets. Not toasts: no timer, never take focus when they appear.
                    Never taller than the screen: on a short phone the stack scrolls, so the top
                    card's controls stay reachable (Codex r1 on #864). */}
                  <div className="pr-[calc(--spacing(4)+env(safe-area-inset-right))] pb-[calc(--spacing(4)+env(safe-area-inset-bottom))] pointer-events-none fixed right-0 bottom-0 z-(--z-floating-card) flex max-h-dvh w-full flex-col gap-3 overflow-y-auto overscroll-contain p-4 *:shrink-0 min-[30rem]:max-w-[26rem]">
                    <NamingOffer />
                    <PasskeyOffer />
                  </div>
                </div>
              </OrganizationDeletionProvider>
            </PageTrailProvider>
          </ProjectActionsProvider>
        </SavedViewsProvider>
      </ProjectTreeProvider>
    </QuickCaptureProvider>
  );
}
