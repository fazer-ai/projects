import { type ReactNode, useRef } from "react";
import { type Location, Routes, useLocation } from "react-router";
import { BrowserNotifier } from "@/client/components/notifications/BrowserNotifier";
import { NotificationBell } from "@/client/components/notifications/NotificationBell";
import { PushOpener } from "@/client/components/notifications/PushOpener";
import { TaskPanelHost } from "@/client/components/TaskPanel";
import { AttachmentLimitsProvider } from "@/client/contexts/AttachmentLimitsContext";
import { useAuth } from "@/client/contexts/AuthContext";
import { NotificationsProvider } from "@/client/contexts/NotificationsContext";
import { StatusesProvider } from "@/client/contexts/StatusesContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import {
  backgroundLocationOf,
  TaskNavigationProvider,
} from "@/client/lib/taskLinks";
import { DrawnBehindPanelContext } from "@/client/lib/unsavedGuard";
import { appRoutes, rootRoutes } from "@/client/routes";

const runImmediately = (action: () => unknown) => action();

// NOTE: fazer-ai/projects#430. Names, for the page's modals, the entry the page is drawn at while a
// task panel is open over it (`DrawnBehindPanelContext`), and nothing when none is.
export function DrawnBehindPanel({
  location,
  children,
}: {
  location: Location;
  children: ReactNode;
}) {
  return (
    <DrawnBehindPanelContext.Provider
      value={backgroundLocationOf(location)?.key}
    >
      {children}
    </DrawnBehindPanelContext.Provider>
  );
}

// The app's <Routes>, plus the task panel on top of them. On `/t/:id` opened from a view, the routes
// keep rendering that view (the `backgroundLocation` in the history state) and the panel slides
// over it; a deep link has no background and renders its own route, which shows the default view.
// Both sit under the one live connection of the tab, so the views, the counters and the open task
// reread together.
//
// `TaskNavigationProvider` wraps BOTH the routed pages (`Layout`, and everything inside it, renders
// as one of the routes below) and `TaskPanelHost`, at THIS level -- above the `<Routes
// location={...}>` override -- so its own `useLocation()` reads the TRUE current location, not the
// background one every page sees. `guardRef` is how `TaskPanelHost` publishes its own currently
// open panel's guarded close for every OTHER caller of `useOpenTask()` to go through (round 32
// review).
//
// The routes are `appRoutes` and nothing else: no children, so a route cannot be added beside them
// where the layout sweep's fence would not see it (fazer-ai/projects#198).
export function ViewRoutes() {
  const location = useLocation();
  const { user } = useAuth();
  const guardRef = useRef<(action: () => unknown) => unknown>(runImmediately);
  return (
    <TasksLiveProvider enabled={!!user}>
      <NotificationsProvider enabled={!!user}>
        <AttachmentLimitsProvider enabled={!!user}>
          <StatusesProvider>
            <TaskNavigationProvider guardRef={guardRef}>
              <DrawnBehindPanel location={location}>
                <Routes location={backgroundLocationOf(location) ?? location}>
                  {appRoutes}
                </Routes>
              </DrawnBehindPanel>
              <TaskPanelHost
                enabled={!!user}
                headerActions={<NotificationBell />}
                onGuardChange={(guard) => {
                  guardRef.current = guard ?? runImmediately;
                }}
              />
              {user && <BrowserNotifier />}
              {user && <PushOpener />}
            </TaskNavigationProvider>
          </StatusesProvider>
        </AttachmentLimitsProvider>
      </NotificationsProvider>
    </TasksLiveProvider>
  );
}

// NOTE: fazer-ai/projects#649. An address with no organization in it renders only the root routes,
// with none of the providers that read an organization's tasks.
export function RootRoutes() {
  return <Routes>{rootRoutes}</Routes>;
}
