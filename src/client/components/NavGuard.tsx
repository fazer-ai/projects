import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type Location, useLocation } from "react-router";
import { DiscardDialog } from "@/client/components/DiscardDialog";
import { OUT_OF_SIGHT_SELECTOR } from "@/client/hooks/useLoadOnOpen";
import { pathInOrganization } from "@/client/lib/pageOrganization";
import { backgroundLocationOf, matchTaskPath } from "@/client/lib/taskLinks";
import {
  afterHistorySettles,
  followHistoryEntry,
  useBackGuard,
} from "@/client/lib/unsavedGuard";

// The in-app half of a PAGE form's unsaved-changes guard (fazer-ai/projects#29). A modal covers the
// navigation around it; a page form does not, and `<BrowserRouter>` has no `useBlocker`, so a click
// on a sidebar item or a settings tab, or the browser's Back, used to drop the edits without a
// word. While any page form reports dirty (`useUnsavedChanges` outside a `<Modal>`), this asks
// first, with the same `DiscardDialog` the modals use. The native prompt on reload, tab close and
// external links stays `useUnsavedChanges`' own (`useBeforeUnload`). See docs/unsaved-changes.md.

type Leave =
  | { kind: "href"; anchor: HTMLAnchorElement; href: string }
  | { kind: "back" }
  | { kind: "run"; run: LeaveRun };

// NOTE: a guarded leave may be async (a logout waits for its request before it navigates); the
// guard stays down until the promise it returns settles.
type LeaveRun = () => unknown;

interface NavGuardRegistry {
  report: (id: string, dirty: boolean) => void;
  release: (id: string) => void;
}

// NOTE: two contexts, so a page form's registry stays the same object while `confirmLeave` changes
// with the dirty state: a new registry each time would release and report every form again.
const NavGuardRegistryContext = createContext<NavGuardRegistry | null>(null);
const ConfirmLeaveContext = createContext<((run: LeaveRun) => void) | null>(
  null,
);
// NOTE: whether a confirmed leave has the page forms stood down, so each drops its native unload
// prompt too (Codex r3 on #162).
const SuspendedContext = createContext(false);
// NOTE: fazer-ai/projects#985. How many leaves were asked for so far, read when it matters: a page that
// awaits something before it opens a confirmation of its own (the deletions' lookup) compares the
// count from before the await, and opens nothing when a leave was asked for in between, so the
// question on screen stays this guard's Keep editing or Discard.
const LeaveRequestsContext = createContext<() => number>(() => 0);

// NOTE: which link clicks leave the page. A modifier or a middle click opens another tab (the
// browser's own, never a navigation of this one), a `target` other than this frame and a download
// do not navigate it either, another origin is a real unload (the native prompt's), the same path
// with another query or hash keeps the page mounted, and so does a task's address, whose panel
// opens OVER the view (`taskLinks.tsx`). A link in a layer still out of sight (`useLoadOnOpen`) does
// nothing on a click, so it is not asked about either (Codex r3 on fazer-ai/projects#1131).
function leavingAnchor(event: MouseEvent): HTMLAnchorElement | null {
  if (event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
    return null;
  }
  const target = event.target;
  const anchor = target instanceof Element ? target.closest("a[href]") : null;
  if (!(anchor instanceof HTMLAnchorElement)) return null;
  if (anchor.closest(OUT_OF_SIGHT_SELECTOR)) return null;
  if (anchor.target && anchor.target !== "_self") return null;
  if (anchor.hasAttribute("download")) return null;
  const url = new URL(anchor.href, window.location.href);
  if (url.origin !== window.location.origin) return null;
  if (url.pathname === window.location.pathname) return null;
  if (matchTaskPath(pathInOrganization(url.pathname)) !== null) return null;
  return anchor;
}

const LEAVE_GRACE_MS = 300;

// NOTE: the history entry a page form's Back trap protects: under a task panel, the view behind
// it (`backgroundLocation`), never the task's entry the guard may stand up again on after a leave
// that went nowhere (Codex r3 on #162); anywhere else, the entry on screen. The same key for the
// page with and without a panel over it, so opening or closing the panel does not register the
// trap again: releasing it for a moment on the page's own entry popped the page's sentinel.
export function pageEntryKey(location: Location): string {
  return backgroundLocationOf(location)?.key ?? location.key;
}

export function NavGuardProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  // NOTE: every page form mounted, by id, with whether it is dirty now. A form leaves only when it
  // unmounts (`release`), so one that is still on screen after a Discard is still counted.
  const [forms, setForms] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [pending, setPendingState] = useState<Leave | null>(null);
  const leaveRequestsRef = useRef(0);
  const setPending = useCallback((leave: Leave | null) => {
    if (leave) leaveRequestsRef.current += 1;
    setPendingState(leave);
  }, []);
  const leaveRequests = useCallback(() => leaveRequestsRef.current, []);
  const [leaving, setLeaving] = useState<Leave | null>(null);
  // NOTE: the location a confirmed leave started from. While set, the guard stands down; it stands
  // up again once the location has moved, and then counts only the forms still mounted and dirty.
  const [suspendedAt, setSuspendedAt] = useState<string | null>(null);
  const active = suspendedAt === null && [...forms.values()].some(Boolean);

  const report = useCallback((id: string, isDirty: boolean) => {
    setForms((current) =>
      current.get(id) === isDirty ? current : new Map(current).set(id, isDirty),
    );
  }, []);
  const release = useCallback((id: string) => {
    setForms((current) => {
      if (!current.has(id)) return current;
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }, []);

  useEffect(() => {
    if (suspendedAt !== null && location.key !== suspendedAt) {
      setSuspendedAt(null);
    }
  }, [suspendedAt, location.key]);

  // NOTE: the Back trap keys each guard to the history entry it protects, and the router's own
  // navigations are invisible to it (Codex r2 on #162).
  useEffect(() => {
    void location.key;
    followHistoryEntry();
  }, [location.key]);

  // NOTE: the capture phase on `document` runs before anything React does with the click (React
  // listens at the root, below it). Stopping it there keeps it from a `<Link>`, from a link with an
  // `onClick` of its own (a markdown link) and from the browser alike; Discard replays the same
  // click on the same anchor, so whatever that link would have done, a router navigation or a
  // native one (`/api/docs`, a static file), is what happens.
  useEffect(() => {
    if (!active) return;
    const onClick = (event: MouseEvent) => {
      const anchor = leavingAnchor(event);
      if (anchor === null) return;
      event.preventDefault();
      event.stopPropagation();
      setPending({ kind: "href", anchor, href: anchor.href });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [active, setPending]);

  // NOTE: order 0: a page form sits under every modal and panel, whose open order starts at 1, so
  // Back on the same entry is always theirs first.
  // The entry it protects is the page's (`pageEntryKey`).
  useBackGuard(
    active,
    () => setPending({ kind: "back" }),
    0,
    pageEntryKey(location),
  );

  // NOTE: Discard stands the guard down, which releases the Back trap; the leave waits for the
  // trap's cleanup traversal to land (`afterHistorySettles`), or it would bury the sentinel under
  // the new entry, or have the traversal pop the entry just pushed.
  useEffect(() => {
    if (!leaving) return;
    return afterHistorySettles(() => {
      if (leaving.kind === "run") {
        const settled = leaving.run();
        if (settled instanceof Promise) {
          void settled.finally(() => setLeaving(null));
        } else setLeaving(null);
        return;
      }
      setLeaving(null);
      if (leaving.kind === "back") window.history.back();
      else if (leaving.anchor.isConnected) leaving.anchor.click();
      else window.location.assign(leaving.href);
    });
  }, [leaving]);

  // NOTE: a confirmed leave that never moves the location stands the guard up again, or it stays
  // down for good: Back on the first entry of a tab has nowhere to go (Codex r2 on #162), and a
  // guarded `run` may do nothing that navigates. `leaving` is cleared when the leave ran, or, for a
  // `run` that returns a promise, once that promise settled, so the grace starts only then: a logout
  // slower than it no longer stands the page up again under the request (Codex r5 on #162). A leave
  // that does move the location has done so within the grace, and the effect above has already
  // stood the guard up by then.
  useEffect(() => {
    if (suspendedAt === null || leaving !== null) return;
    const timer = setTimeout(() => setSuspendedAt(null), LEAVE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [suspendedAt, leaving]);

  const confirmLeave = useCallback(
    (run: LeaveRun) => {
      if (active) setPending({ kind: "run", run });
      else run();
    },
    [active, setPending],
  );

  const registry = useMemo(() => ({ report, release }), [report, release]);

  return (
    <NavGuardRegistryContext.Provider value={registry}>
      <ConfirmLeaveContext.Provider value={confirmLeave}>
        <SuspendedContext.Provider value={suspendedAt !== null}>
          <LeaveRequestsContext.Provider value={leaveRequests}>
            {children}
          </LeaveRequestsContext.Provider>
        </SuspendedContext.Provider>
      </ConfirmLeaveContext.Provider>
      <DiscardDialog
        open={pending !== null}
        onKeep={() => setPending(null)}
        onDiscard={() => {
          setSuspendedAt(location.key);
          setLeaving(pending);
          setPending(null);
        }}
      />
    </NavGuardRegistryContext.Provider>
  );
}

// NOTE: for `useUnsavedChanges` only: a page form reports through it, a modal body through the
// modal's own context.
export function useNavGuardReport(): NavGuardRegistry | null {
  return useContext(NavGuardRegistryContext);
}

// NOTE: for `useUnsavedChanges`: a page form whose leave was confirmed drops its native unload
// prompt, so a leave that unloads the document (Back to another site, a link the router does not
// own) is not asked about twice; it comes back with the guard if the leave went nowhere.
export function useNavGuardSuspended(): boolean {
  return useContext(SuspendedContext);
}

// NOTE: for a programmatic navigation that leaves the page (a menu item that calls `navigate`, a
// logout): asks first while a page form is dirty, runs at once otherwise, and outside the provider.
export function useConfirmLeave(): (run: LeaveRun) => void {
  return useContext(ConfirmLeaveContext) ?? runNow;
}

function runNow(run: LeaveRun) {
  run();
}

// NOTE: fazer-ai/projects#985. A reader of how many leaves were asked for so far (always 0 outside the
// provider): see `LeaveRequestsContext`.
export function useLeaveRequests(): () => number {
  return useContext(LeaveRequestsContext);
}
