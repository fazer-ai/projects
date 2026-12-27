import "@/public/index.css";
import "@/client/lib/i18n";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { BrowserRouter } from "react-router";
import { GlobalApiToasts, ToastProvider } from "@/client/components";
import { CollabRouteReporter } from "@/client/components/CollabRouteReporter";
import { CopyFallbackProvider } from "@/client/components/CopyFallback";
import { NavGuardProvider } from "@/client/components/NavGuard";
import { OrganizationGate } from "@/client/components/OrganizationGate";
import { ServiceWorkerUpdater } from "@/client/components/ServiceWorkerUpdater";
import { SetupGate } from "@/client/components/SetupGate";
import { RootRoutes, ViewRoutes } from "@/client/components/ViewRoutes";
import { AuthProvider } from "@/client/contexts/AuthContext";
import { BugReportProvider } from "@/client/contexts/BugReportContext";
import { DensityProvider } from "@/client/contexts/DensityContext";
import { MeProvider } from "@/client/contexts/MeContext";
import { SidebarProvider } from "@/client/contexts/SidebarContext";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { pageBasename } from "@/client/lib/pageOrganization";
import { routePattern } from "@/client/routes";

export function App() {
  return (
    <ThemeProvider>
      <DensityProvider>
        <ToastProvider>
          {/* NOTE: inside ToastProvider, outside the router — the signals it bridges
            (a 429 on any request) are not tied to a route. */}
          <GlobalApiToasts />
          <ServiceWorkerUpdater />
          <TooltipPrimitive.Provider delayDuration={200}>
            <AuthProvider>
              <MeProvider>
                {/* NOTE: a navigation renders at once, not as a transition. The app suspends nowhere,
                    so a transition only kept the page being left mounted, and its reads going, for
                    as long as the next page took to render: a board still paging asked for its next
                    page after the click that left it (#102). */}
                {/* NOTE: fazer-ai/projects#649. Inside an organization the router runs under its slug
                    (`/<slug>/...`), so every path of the app stays what it was; an address with no
                    slug gets only the root routes. */}
                <BrowserRouter useTransitions={false} basename={pageBasename()}>
                  <CollabRouteReporter />
                  {/* NOTE: inside the router (it navigates) and outside the routes, so the
                      discard dialog outlives the page it guards. */}
                  <NavGuardProvider>
                    <CopyFallbackProvider>
                      <SidebarProvider>
                        {/* NOTE: fazer-ai/projects#654. Above the routes, so a report in progress
                          survives navigation. */}
                        <BugReportProvider routePattern={routePattern}>
                          <SetupGate>
                            {pageBasename() ? (
                              <OrganizationGate>
                                <ViewRoutes />
                              </OrganizationGate>
                            ) : (
                              <RootRoutes />
                            )}
                          </SetupGate>
                        </BugReportProvider>
                      </SidebarProvider>
                    </CopyFallbackProvider>
                  </NavGuardProvider>
                </BrowserRouter>
              </MeProvider>
            </AuthProvider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </DensityProvider>
    </ThemeProvider>
  );
}

export default App;
