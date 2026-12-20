import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useMemo,
  useRef,
} from "react";
import {
  type Location,
  matchPath,
  useLocation,
  useNavigate,
} from "react-router";

// `/t/:id` is the task's address: the deep link the MCP and the notifications hand out, and what the
// app itself navigates to when a task is opened from a list. The panel opens OVER whatever view the
// user was on, which travels in the history state as `backgroundLocation` (react-router's "modal
// route" pattern). A deep link arrives without one and gets the default view behind it.

export const TASK_ROUTE = "/t/:id";

export function taskPath(id: string | number | bigint): string {
  return `/t/${id}`;
}

export function matchTaskPath(pathname: string): string | null {
  return matchPath(TASK_ROUTE, pathname)?.params.id ?? null;
}

// `/p/:id` is the project's address (issue #39, merging right after this one). Defined here rather
// than inline at each call site so every task-row/panel link to a project's own page agrees on the
// same path.
export function projectPath(id: string | number | bigint): string {
  return `/p/${id}`;
}

export interface TaskLocationState {
  backgroundLocation?: Location;
  // NOTE: fazer-ai/projects#391. How many entries the open panel stacked over the view: a link
  // inside a panel to another task pushes one more, so Back returns to the place it left, and
  // closing steps back over all of them to the view. `fromStart` marks a stack that began on the
  // tab's first entry (a deep link opened fresh), which has no view behind to step back to.
  panelDepth?: number;
  fromStart?: boolean;
  // NOTE: fazer-ai/projects#1241. The merged task whose address led here, which the panel names in
  // a notice with its undo, and the task it led to: a link followed from there copies the state, and
  // the notice belongs only to that task.
  mergedFrom?: string;
  mergedInto?: string;
}

export function panelDepthOf(location: Location): {
  depth: number;
  fromStart: boolean;
} {
  const state = location.state as TaskLocationState | null;
  return {
    depth: state?.panelDepth ?? 1,
    fromStart: state?.fromStart ?? location.key === "default",
  };
}

export function backgroundLocationOf(location: Location): Location | undefined {
  if (matchTaskPath(location.pathname) === null) return undefined;
  return (location.state as TaskLocationState | null)?.backgroundLocation;
}

// NOTE: `fragment` is the place inside the task to open at (fazer-ai/projects#340): `c-<id>`,
// `descricao` or `revisao`, without the `#`. Opening the task already shown at a new fragment is a
// navigation like any other, so the panel reads it and scrolls there.
export function openTaskAt(
  location: Location,
  navigate: ReturnType<typeof useNavigate>,
  id: string | number | bigint,
  fragment?: string,
  { stack = false, from }: { stack?: boolean; from?: string } = {},
): void {
  const to = { pathname: taskPath(id), hash: fragment ? `#${fragment}` : "" };
  if (matchTaskPath(location.pathname) !== null) {
    // NOTE: a link followed inside the panel (`stack`) keeps the entry it left, so Back returns
    // there (fazer-ai/projects#391); opening another task from the view (a row, a search) replaces.
    if (stack) {
      // NOTE: Codex r8 on #392. The entry left names the place the link was in (`from`, the comment
      // or the description), so Back reaches it even when the panel was opened with no fragment
      // and the comment was read on an older page.
      if (from && location.hash !== `#${from}`) {
        navigate(
          {
            pathname: location.pathname,
            search: location.search,
            hash: `#${from}`,
          },
          { replace: true, state: location.state },
        );
      }
      const { depth, fromStart } = panelDepthOf(location);
      const state: TaskLocationState = {
        ...(location.state as TaskLocationState | null),
        panelDepth: depth + 1,
        fromStart,
      };
      navigate(to, { state });
      return;
    }
    navigate(to, { replace: true, state: location.state });
    return;
  }
  const state: TaskLocationState = { backgroundLocation: location };
  navigate(to, { state });
}

export interface TaskNavigation {
  // Opens a task over the CURRENT view, from anywhere in the app -- a list row, a search result, a
  // capture toast, a keyboard shortcut. Goes through whatever guard the currently open task panel
  // has registered (round 32 review): swapping the open task without asking first would silently
  // drop an unsaved edit already in it, the same protection `<Modal>` gives its own Esc/X/Back/
  // outside-click. When no panel is open, or it is clean, this runs immediately.
  // `onOpen` runs with the navigation, once the guard lets it through, and never when the person keeps
  // their draft: what opening means beyond the move (a notification marked read, fazer-ai/projects#405).
  openTask: (
    id: string | number | bigint,
    fragment?: string,
    onOpen?: () => void,
  ) => void;
  // NOTE: the same gate for a navigation that is not a task: a notification of a comment on a
  // project, from the bell or the operating system (Codex r3 on #356). Asks the task panel, then a
  // routed sheet that published its guard (a project's comments), before running `action`.
  guardNavigation: (action: () => void) => void;
  // NOTE: for a routed sheet with drafts of its own (`ProjectCommentsSheet`), which is not the task
  // panel: its guard joins the panel's while it is mounted. Returns the remover.
  publishGuard: (guard: (action: () => unknown) => unknown) => () => void;
}

const TaskNavigationContext = createContext<TaskNavigation | null>(null);

// NOTE: the ONE place with access to both the TRUE current location and the currently open panel's
// guard, which is exactly what a caller rendered inside `Layout` (the quick capture toast, a
// keyboard shortcut, the search box) does NOT have on its own: `Layout` is rendered as part of the
// CHILDREN of `<Routes location={backgroundLocation}>` (`ViewRoutes`'s own override, see the NOTE
// there), so a bare `useLocation()` called from inside it reports the BACKGROUND view even while a
// task panel is open. Two consequences, both round 32 review findings: (1) `useOpenTask()`'s own
// "already on a task path, replace" check never fired for those callers, so opening a SECOND task
// from a toast/shortcut/search while a panel was already open PUSHED a new history entry instead of
// replacing the first one's -- closing it landed back on the FIRST task, not the view (finding 3);
// (2) nothing asked before discarding an unsaved edit already open in that OTHER task's panel
// (finding 2). `TaskPanelHost` (a sibling of `<Routes>` here, not inside it) registers ITS OWN
// guarded close into `guardRef` whenever a task is shown; every `openTask` call goes through
// whatever is registered there, defaulting to "run immediately" when nothing is.
export function TaskNavigationProvider({
  guardRef,
  children,
}: {
  guardRef: RefObject<(action: () => unknown) => unknown>;
  children: ReactNode;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const sheetGuards = useRef<((action: () => unknown) => unknown)[]>([]);
  const guardNavigation = useCallback(
    (action: () => void) => {
      const sheets = sheetGuards.current.slice();
      // NOTE: each guard hands back the next one's answer (fazer-ai/projects#388), so the panel's
      // stays released while the sheet's confirmation is open, and comes back on its Keep editing.
      const throughSheets = (index: number): unknown => {
        const guard = sheets[index];
        if (!guard) {
          action();
          return true;
        }
        return guard(() => throughSheets(index + 1));
      };
      guardRef.current(() => throughSheets(0));
    },
    [guardRef],
  );
  const publishGuard = useCallback(
    (guard: (action: () => unknown) => unknown) => {
      sheetGuards.current.push(guard);
      return () => {
        const index = sheetGuards.current.lastIndexOf(guard);
        if (index >= 0) sheetGuards.current.splice(index, 1);
      };
    },
    [],
  );
  const openTask = useCallback(
    (id: string | number | bigint, fragment?: string, onOpen?: () => void) => {
      guardNavigation(() => {
        onOpen?.();
        openTaskAt(location, navigate, id, fragment);
      });
    },
    [location, navigate, guardNavigation],
  );
  const value = useMemo(
    () => ({ openTask, guardNavigation, publishGuard }),
    [openTask, guardNavigation, publishGuard],
  );
  return (
    <TaskNavigationContext.Provider value={value}>
      {children}
    </TaskNavigationContext.Provider>
  );
}

// Opens a task over the current view. From inside the panel (already on `/t/:id`) it REPLACES the
// entry and keeps the same background, so closing the panel always returns to the view in one step
// instead of walking back through every task visited on the way.
//
// Reads `TaskNavigationProvider` (mounted once, at `ViewRoutes`) when available, which is what
// makes this guarded and immune to the background-location trap described above; a caller with no
// such ancestor (a unit test rendering a component in isolation, with no `ViewRoutes` in its tree)
// falls back to the ungated, locally-scoped behavior this hook always had, since there is no panel
// or true/background split to reconcile there anyway.
export function useOpenTask(): (
  id: string | number | bigint,
  fragment?: string,
  onOpen?: () => void,
) => void {
  const ctx = useContext(TaskNavigationContext);
  const navigate = useNavigate();
  const location = useLocation();
  const fallback = useCallback(
    (id: string | number | bigint, fragment?: string, onOpen?: () => void) => {
      onOpen?.();
      openTaskAt(location, navigate, id, fragment);
    },
    [location, navigate],
  );
  return ctx ? ctx.openTask : fallback;
}

// NOTE: the app's navigation gate (`TaskNavigation`), or null outside `ViewRoutes` (a unit test that
// renders a page alone), where nothing is there to guard.
export function useTaskNavigation(): TaskNavigation | null {
  return useContext(TaskNavigationContext);
}
