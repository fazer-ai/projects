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
import { useLocation } from "react-router";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";
import {
  BugReportPanel,
  BugReportPill,
  nextImageId,
} from "@/client/components/BugReportPanel";
import { useToast } from "@/client/components/Toast";
import { useAuth } from "@/client/contexts/AuthContext";
import { useDensity } from "@/client/contexts/DensityContext";
import { useTheme } from "@/client/contexts/ThemeContext";
import {
  type CaptureTools,
  domCapture,
  type Redaction,
} from "@/client/lib/bugReportCapture";
import {
  type Appearance,
  type ContextSnapshot,
  currentViewport,
  keyOfRecent,
  sameViewport,
  takeContextSnapshot,
} from "@/client/lib/bugReportContext";
import {
  clearDraftIfUnchanged,
  clearDraftsOf,
  draftScope,
  draftStorageKey,
  loadDraft,
  onDraftDropped,
  saveDraft,
  storedDraftRaw,
} from "@/client/lib/bugReportDraftStore";
import {
  apiTransport,
  type BugReportTransport,
} from "@/client/lib/bugReportTransport";
import {
  clearRecentActivity,
  pauseRecentActivity,
} from "@/client/lib/recentActivity";
import {
  registerSuggestionHost,
  type SuggestionMotive,
} from "@/client/lib/reportSuggestion";
import { UNKNOWN_ROUTE } from "@/client/lib/routePattern";
import { useBeforeUnload } from "@/client/lib/unsavedGuard";

// NOTE: the bug report in progress (#506, docs/bug-reports.md). It lives above the routes, so the
// text, the images and the context choices survive navigating; the panel is not a modal, so the page
// stays usable behind it, and it minimizes to a pill while a draft is in progress (#509). The draft
// is also kept in localStorage under the account, so it survives a reload. Cleared on send and on
// discard.

export interface DraftImage {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  // NOTE: a data: URL, which is both what the preview shows and what is sent (the server drops the
  // prefix). The CSP's img-src already allows data:.
  dataUrl: string;
}

export interface BugReportDraft {
  description: string;
  images: DraftImage[];
  // NOTE: the keys of the context items the person unchecked (`route`, `error:0`, ...).
  excluded: string[];
  snapshot: ContextSnapshot | null;
}

const EMPTY_DRAFT: BugReportDraft = {
  description: "",
  images: [],
  excluded: [],
  snapshot: null,
};

interface BugReportContextValue {
  enabled: boolean;
  // NOTE: the account the draft belongs to, sent with the preview and the send.
  account: string | null;
  // NOTE: who the server will list as the reporter, shown in the panel before sending.
  reporter: { email: string; name: string | null };
  transport: BugReportTransport;
  // NOTE: how long the panel waits after the last edit before asking for the preview.
  previewDebounceMs: number;
  isOpen: boolean;
  draft: BugReportDraft;
  // NOTE: `returnFocusTo` is where focus goes when the panel closes (the user menu passes its
  // trigger); without it, the element focused when the panel opened.
  openReport: (returnFocusTo?: HTMLElement | null) => void;
  // NOTE: opens the panel for a failure the app suggested reporting (#551): with no draft in
  // progress, a fresh snapshot with that failure marked and every item checked; a draft in progress
  // is opened as it is, since what the person already wrote wins.
  openReportFor: (motive: SuggestionMotive | null) => void;
  returnFocus: { current: HTMLElement | null };
  // NOTE: the panel's description field; the user menu focuses it once the menu has closed (a menu
  // traps focus while it is open, so the panel's own focus on open does not stick).
  descriptionRef: { current: HTMLTextAreaElement | null };
  closeReport: () => void;
  setDescription: (description: string) => void;
  // NOTE: every async step on the draft (an image being read, a send) carries the draft's
  // `generation` from when it started, and its completion is dropped when the draft it belongs to
  // is gone (a discard, an account change). `beginRead` reserves a slot for an image being read, so
  // reads in flight count against the limit; `reading` > 0 keeps Send disabled.
  generation: number;
  reading: number;
  beginRead: (generation: number) => boolean;
  finishRead: (generation: number, image: DraftImage) => void;
  // NOTE: the files of the last selection the browser could not read. They live here and not in the
  // panel, which unmounts when it is minimized or a capture starts: a read that fails meanwhile, or
  // before, is still named when the panel comes back (#1048).
  unreadable: string[];
  failRead: (generation: number, filename: string) => void;
  clearUnreadable: () => void;
  // NOTE: true when the draft that was sent is still the current one, and then clears it.
  completeSend: (generation: number) => boolean;
  // NOTE: removing an image or discarding the draft hands back what it took, so the panel can offer
  // Undo in a toast instead of asking first (#541). Restoring is refused (false) once the draft it
  // belonged to is gone (a send, another discard, an account change), when a new draft already has
  // content, or when the image would no longer fit: an Undo pressed late changes nothing.
  removeImage: (id: string) => RemovedImage | null;
  restoreImage: (removed: RemovedImage) => boolean;
  // NOTE: a send in flight belongs to the draft generation it started in: another account signing
  // in (or a discard) moves past it, so the new draft is not locked by the old request, and that
  // request finishing cannot unlock a newer send.
  sending: boolean;
  setSending: (generation: number, sending: boolean) => void;
  toggleContextItem: (key: string) => void;
  discard: () => DiscardedDraft | null;
  restoreDraft: (discarded: DiscardedDraft) => boolean;
  // NOTE: bumped on every successful send, so a mounted list of the reporter's own reports reloads.
  sentCount: number;
  // NOTE: false when the stored draft could not keep the images (localStorage is full): they last
  // only while the tab is open, and the panel says so.
  imagesKept: boolean;
  // NOTE: "Capture screen" (#509, #541). `captureScreen` hides the panel, renders the page and
  // attaches the capture to the draft at once: there is no separate "attach" step to forget. The
  // capture holds an image slot from the start, so it counts against the limit and keeps Send
  // disabled while the page renders.
  capturing: boolean;
  captureError: string | null;
  captureScreen: () => Promise<void>;
  // NOTE: the boxes drawn over each capture still being edited, by the id of its draft image, and
  // the image as rendered, without them. They live here, not in the editor, so minimizing and
  // reopening the panel keeps them; they are never stored, so after a reload the capture stays
  // attached with its boxes painted in and is no longer editable.
  captureEdits: Record<string, CaptureEdit>;
  // NOTE: every change of the boxes re-encodes the attached image with them painted in. Until it
  // is done (`refreshing` > 0) the image in the draft is the previous version, so Send waits.
  setCaptureRedactions: (id: string, redactions: Redaction[]) => void;
  // NOTE: each capture keeps the history of its boxes (#541): every committed change (a box drawn,
  // moved, resized, removed, the boxes cleared) is one step; a drag counts once, when it is let go.
  undoCapture: (id: string) => void;
  redoCapture: (id: string) => void;
  // NOTE: a drag over a capture (drawing, moving or resizing a box) shows boxes the image does not
  // carry until the pointer is let go; an editor reports it here, under its own key, so Send and
  // a reload wait for it like for a re-encoding.
  setCaptureDragging: (key: string, dragging: boolean) => void;
  refreshing: number;
  // NOTE: whether "See exactly what will be sent" is open. Here and not in the panel, which steps
  // aside while a capture renders, so the record stays open across a capture and a minimize.
  showPayload: boolean;
  setShowPayload: (show: boolean) => void;
}

export interface CaptureEdit {
  original: string;
  redactions: Redaction[];
  past: Redaction[][];
  future: Redaction[][];
}

export interface RemovedImage {
  image: DraftImage;
  index: number;
  edit: CaptureEdit | null;
  generation: number;
}

export interface DiscardedDraft {
  draft: BugReportDraft;
  edits: Record<string, CaptureEdit>;
  // NOTE: the generation the discard left behind; any later send, discard or account change moves
  // past it.
  generation: number;
}

function sameRedactions(a: Redaction[], b: Redaction[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (r, i) =>
        r.x === b[i]?.x &&
        r.y === b[i]?.y &&
        r.width === b[i]?.width &&
        r.height === b[i]?.height,
    )
  );
}

function draftHasContent(draft: BugReportDraft): boolean {
  return draft.description.trim() !== "" || draft.images.length > 0;
}

// NOTE: keyboard nudges come one per key press; re-encoding the image once they settle, not on
// each of them.
const REFRESH_DEBOUNCE_MS = 150;

function captureFilename(contentType: string): string {
  return `capture-${new Date().toISOString().replace(/[:.]/g, "-")}.${contentType === "image/jpeg" ? "jpg" : "png"}`;
}

function withExtension(filename: string, contentType: string): string {
  return filename.replace(
    /\.(png|jpg)$/,
    contentType === "image/jpeg" ? ".jpg" : ".png",
  );
}

const BugReportContext = createContext<BugReportContextValue | null>(null);

export function BugReportProvider({
  routePattern,
  children,
}: {
  routePattern: (pathname: string) => string;
  children: ReactNode;
}) {
  const {
    user,
    bugReportsEnabled,
    organization,
    organizationSuspended,
    organizationNotFound,
  } = useAuth();
  const { theme, resolvedTheme } = useTheme();
  const { density } = useDensity();
  const appearance = useMemo(
    () => ({ theme: { choice: theme, resolved: resolvedTheme }, density }),
    [theme, resolvedTheme, density],
  );
  const email = user?.email ?? "";
  const name = user?.name ?? null;
  const reporter = useMemo(() => ({ email, name }), [email, name]);
  return (
    <BugReportRoot
      account={user?.id ?? null}
      organization={organization?.id ?? null}
      // NOTE: Codex r3 and r5 on #1015. A suspended organization's page draws only the notice, and a
      // page whose organization is gone (or never was the person's) only the not-found screen: no
      // panel, no pill, nothing captured from it shown over them.
      enabled={
        bugReportsEnabled &&
        !!user &&
        !organizationSuspended &&
        !organizationNotFound
      }
      reporter={reporter}
      transport={apiTransport}
      routePattern={routePattern}
      appearance={appearance}
    >
      {children}
    </BugReportRoot>
  );
}

// NOTE: the provider without the session lookup, so a test renders the panel with a reporter and a
// stub transport instead of mocking the auth context for the whole process.
export function BugReportRoot({
  account,
  organization,
  enabled,
  reporter,
  transport,
  capture = domCapture,
  previewDebounceMs = 300,
  viewportDebounceMs = 250,
  routePattern,
  appearance,
  children,
}: {
  // NOTE: the signed-in account. When it changes (a sign-out, another person signing in on the same
  // tab) the draft, its images and context, and the recent errors and requests are dropped: they
  // belong to the person who was signed in, and must not be sent under someone else's name.
  account: string | null;
  // NOTE: Codex r1 on #1015. The id of the organization the page is in, null until it is known. The
  // stored draft is this account's in this organization only (`draftScope`), so a screenshot taken in
  // one organization is never offered, nor filed, in another. Left out (a test of the panel alone),
  // the draft is the account's.
  organization?: string | null;
  enabled: boolean;
  reporter: { email: string; name: string | null };
  transport: BugReportTransport;
  capture?: CaptureTools;
  // NOTE: injectable so a test can tell a preview that was never asked for from one still waiting.
  previewDebounceMs?: number;
  // NOTE: the pause after a resize before the window in the context follows it.
  viewportDebounceMs?: number;
  // NOTE: the app's route table (routes.tsx), passed in so this module does not import every page.
  routePattern?: (pathname: string) => string;
  // NOTE: the theme and density as the app's providers hold them; without it (a test of the panel
  // alone), what the document carries.
  appearance?: Appearance;
  children: ReactNode;
}) {
  const location = useLocation();
  const [isOpen, setOpen] = useState(false);
  // NOTE: what fails while the panel is open (its preview, its capture) is the panel's own failure,
  // not the page's, so the recent errors stop recording until it closes (#550).
  useEffect(() => {
    pauseRecentActivity(isOpen);
    return () => pauseRecentActivity(false);
  }, [isOpen]);
  // NOTE: the stored value this tab wrote or loaded, null when the stored draft is not this tab's to
  // erase (see the write effect); erasing compares it with what is stored now.
  const ownDraft = useRef<string | null>(null);
  const scope = draftScope(account, organization);
  const [draft, setDraft] = useState<BugReportDraft>(() => {
    const stored = loadDraft(scope);
    ownDraft.current = stored !== null ? storedDraftRaw(scope) : null;
    return stored ?? EMPTY_DRAFT;
  });
  const [imagesKept, setImagesKept] = useState(true);
  // NOTE: another tab of the same account wrote the stored draft after this one did, so what this tab
  // holds is no longer what a reload brings back; it stays so until this tab writes again.
  const [overwritten, setOverwritten] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [captureEdits, setCaptureEdits] = useState<Record<string, CaptureEdit>>(
    {},
  );
  const captureEditsRef = useRef(captureEdits);
  captureEditsRef.current = captureEdits;
  // NOTE: per capture, bumped on every change of its boxes and when it is removed; a re-encoding
  // that answers for an older version is dropped, so the attached image is always the latest one.
  const editVersions = useRef<Record<string, number>>({});
  // NOTE: versions come from one counter that never goes back, so an encoding started before a
  // capture was removed can never pass as current for the same capture brought back by Undo.
  const encodeSeq = useRef(0);
  // NOTE: a send in flight carries the draft as it was; nothing may come back into it meanwhile.
  const [sendingFor, setSendingFor] = useState<number | null>(null);
  const sendingForRef = useRef<number | null>(null);
  const setSending = useCallback((forGeneration: number, value: boolean) => {
    if (value) {
      sendingForRef.current = forGeneration;
      setSendingFor(forGeneration);
    } else if (sendingForRef.current === forGeneration) {
      sendingForRef.current = null;
      setSendingFor(null);
    }
  }, []);
  const refreshTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>(
    {},
  );
  const [refreshingIds, setRefreshingIds] = useState<string[]>([]);
  // NOTE: the window in the context follows the one on screen while the panel is open (#541): a
  // resize, or a move to a screen with another pixel ratio, which fires no resize and is caught by a
  // resolution query armed for the current ratio. Between the change and the update (a pause, so a
  // drag of the window's edge is one update) the context is stale, so Send and the preview wait.
  const [viewportPending, setViewportPending] = useState(false);
  const [draggingKeys, setDraggingKeys] = useState<string[]>([]);
  const setCaptureDragging = useCallback((key: string, dragging: boolean) => {
    setDraggingKeys((current) => {
      if (dragging) return current.includes(key) ? current : [...current, key];
      return current.includes(key)
        ? current.filter((other) => other !== key)
        : current;
    });
  }, []);
  const [showPayload, setShowPayload] = useState(false);
  const capturingRef = useRef(false);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [sentCount, setSentCount] = useState(0);
  const [generation, setGeneration] = useState(0);
  const generationRef = useRef(0);
  const [reading, setReading] = useState(0);
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const readingRef = useRef(0);
  const imagesRef = useRef(0);
  imagesRef.current = draft.images.length;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const dropCaptureEdits = useCallback(() => {
    for (const timer of Object.values(refreshTimers.current)) {
      clearTimeout(timer);
    }
    refreshTimers.current = {};
    editVersions.current = {};
    captureEditsRef.current = {};
    setCaptureEdits({});
    setRefreshingIds([]);
  }, []);
  useEffect(() => dropCaptureEdits, [dropCaptureEdits]);
  const resetDraft = useCallback(() => {
    generationRef.current += 1;
    readingRef.current = 0;
    setGeneration(generationRef.current);
    setReading(0);
    setUnreadable([]);
    setDraft(EMPTY_DRAFT);
    dropCaptureEdits();
    setCaptureError(null);
    // NOTE: Codex r5 on #1015. The record's open state is this draft's: the next draft starts folded,
    // so nothing goes to the preview before its author asks.
    setShowPayload(false);
    // NOTE: send and discard erase the stored draft only when it is this tab's; one another tab wrote
    // since is that tab's report in progress.
    clearDraftIfUnchanged(scope, ownDraft.current);
    ownDraft.current = null;
  }, [scope, dropCaptureEdits]);
  const [draftAccount, setDraftAccount] = useState(account);
  const [draftScopeHeld, setDraftScopeHeld] = useState(scope);
  // NOTE: reset during render, not in an effect, so not one frame shows the previous account's draft.
  // The stored drafts of the account that signed out are erased with it, in every organization (a
  // shared computer must not keep them), and the account that signed in gets back its own. The same
  // account in another organization keeps the first one's draft stored, and gets this one's.
  if (draftAccount !== account || draftScopeHeld !== scope) {
    if (draftAccount !== account) {
      clearDraftsOf(draftAccount);
      setDraftAccount(account);
      clearRecentActivity();
    }
    setDraftScopeHeld(scope);
    generationRef.current += 1;
    readingRef.current = 0;
    setGeneration(generationRef.current);
    setReading(0);
    setUnreadable([]);
    const stored = loadDraft(scope);
    ownDraft.current = stored !== null ? storedDraftRaw(scope) : null;
    setDraft(stored ?? EMPTY_DRAFT);
    dropCaptureEdits();
    setCaptureError(null);
    setShowPayload(false);
    setOpen(false);
  }
  // NOTE: Codex r3 and r4 on #1015. Turned off while a draft is held (the organization found
  // suspended, the feature switched off): the panel and the pill go at once, and the draft stays in
  // memory, out of sight, with what storage could not keep. A suspension's live confirmation drops it
  // with the organization's other offline data (`onDraftDropped` below), and a check that finds the
  // organization active turns the page on again with the draft as it was.
  const [enabledHeld, setEnabledHeld] = useState(enabled);
  if (enabledHeld !== enabled) {
    setEnabledHeld(enabled);
    setOpen(false);
  }
  useEffect(
    () =>
      onDraftDropped((dropped) => {
        if (dropped !== scope) return;
        generationRef.current += 1;
        readingRef.current = 0;
        setGeneration(generationRef.current);
        setReading(0);
        setUnreadable([]);
        ownDraft.current = null;
        setDraft(EMPTY_DRAFT);
        dropCaptureEdits();
        setCaptureError(null);
        setShowPayload(false);
        setOpen(false);
        // NOTE: Codex r9 on #1015. The errors and requests seen before the drop go with it, so a
        // report after a reactivation starts from what happened since.
        clearRecentActivity();
      }),
    [scope, dropCaptureEdits],
  );

  // NOTE: written on every change. A draft emptied here erases what this tab stored, but a tab
  // that never wrote one (another tab of the same account opening an empty panel) leaves the stored
  // draft alone: it may be the one another tab is still writing. Send, discard and an account
  // switch erase it explicitly.
  useEffect(() => {
    if (!enabled || !scope) return;
    if (
      draft.description === "" &&
      draft.images.length === 0 &&
      draft.excluded.length === 0
    ) {
      clearDraftIfUnchanged(scope, ownDraft.current);
      ownDraft.current = null;
      setImagesKept(true);
      setOverwritten(false);
      return;
    }
    // NOTE: only a write that landed makes the stored draft this tab's; when nothing could be
    // written, what is stored may still be another tab's draft, and this tab must not erase it.
    const { saved, raw } = saveDraft(scope, draft);
    if (raw !== null) {
      ownDraft.current = raw;
      setOverwritten(false);
    }
    setImagesKept(saved === "all");
  }, [enabled, scope, draft]);

  // NOTE: the storage event reaches only the other tabs, so this is always someone else's write.
  useEffect(() => {
    if (!enabled || !scope) return;
    const watched = draftStorageKey(scope);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== watched && event.key !== null) return;
      // NOTE: the event arrives after the write it reports (#535). When this tab has saved again
      // since, what is stored is still this tab's own last write, and it stays this tab's to erase.
      if (
        ownDraft.current !== null &&
        storedDraftRaw(scope) === ownDraft.current
      )
        return;
      // NOTE: the stored draft is now the other tab's: emptying this one must not erase it.
      ownDraft.current = null;
      setOverwritten(true);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [enabled, scope]);

  // NOTE: the context is read when the panel opens, so "page" is the page the person was on when
  // they asked to report, and the errors are the ones that happened before.
  const returnFocus = useRef<HTMLElement | null>(null);
  const openReport = useCallback(
    (returnFocusTo?: HTMLElement | null) => {
      // NOTE: an onClick handler passed straight in hands over its event, not an element.
      returnFocus.current =
        returnFocusTo instanceof HTMLElement
          ? returnFocusTo
          : document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      // NOTE: a draft that already has its snapshot is returned as it is, so reopening the panel is
      // not a change and does not write a copy over what another tab stored since. A panel left empty
      // (opened only to follow "See my reports") takes a fresh one, so a report started later on
      // another page carries that page and its recent errors (Codex r5 on #1015).
      const held = draftRef.current;
      if (
        !(held.snapshot && (draftHasContent(held) || held.excluded.length > 0))
      ) {
        // NOTE: Codex r6 on #1015. A new context is a new record: it starts folded, so this page's
        // context and errors go to the preview only when the person asks.
        setShowPayload(false);
        setDraft((current) => ({
          ...current,
          snapshot: takeContextSnapshot(
            location.pathname,
            routePattern,
            appearance,
          ),
        }));
      }
      setOpen(true);
    },
    [location.pathname, routePattern, appearance],
  );

  const openReportFor = useCallback(
    (motive: SuggestionMotive | null) => {
      // NOTE: reporting off (signed out, switched off): opening would only pause the recent errors.
      if (!enabled) return;
      returnFocus.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      setDraft((current) => {
        if (draftHasContent(current) && current.snapshot) return current;
        const snapshot = takeContextSnapshot(
          location.pathname,
          routePattern,
          appearance,
        );
        const key = motive
          ? keyOfRecent(
              snapshot,
              motive.kind === "exception"
                ? { error: motive.error }
                : { request: motive.request },
            )
          : null;
        return {
          ...current,
          excluded: draftHasContent(current) ? current.excluded : [],
          snapshot: key ? { ...snapshot, motive: key } : snapshot,
        };
      });
      setOpen(true);
    },
    [enabled, location.pathname, routePattern, appearance],
  );

  const closeReport = useCallback(() => setOpen(false), []);
  const descriptionRef = useRef<HTMLTextAreaElement | null>(null);

  const discard = useCallback((): DiscardedDraft | null => {
    const before = draftRef.current;
    const edits = captureEditsRef.current;
    resetDraft();
    setOpen(false);
    if (!draftHasContent(before) && before.excluded.length === 0) return null;
    return { draft: before, edits, generation: generationRef.current };
  }, [resetDraft]);

  // NOTE: the stored draft survives a reload, so a reload or a closed tab asks first only for what
  // storage did not keep: a draft it could not hold (full, or off in a private window), a draft
  // another tab has since overwritten, an image still being read or a capture still being
  // rendered, which nothing holds yet, and boxes not yet painted into their capture.
  const hasContent = draft.description.trim() !== "" || draft.images.length > 0;
  const hasSnapshot = draft.snapshot !== null;
  useEffect(() => {
    if (!isOpen || !hasSnapshot) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ratioQuery: MediaQueryList | null = null;
    const apply = () => {
      setViewportPending(false);
      const next = currentViewport();
      setDraft((current) =>
        current.snapshot && !sameViewport(current.snapshot.viewport, next)
          ? { ...current, snapshot: { ...current.snapshot, viewport: next } }
          : current,
      );
    };
    const schedule = () => {
      setViewportPending(true);
      clearTimeout(timer);
      timer = setTimeout(apply, viewportDebounceMs);
      armRatio();
    };
    // NOTE: a query for the ratio now in effect stops matching when it changes; armed again for
    // the new ratio each time, so every later move is caught too.
    function armRatio() {
      ratioQuery?.removeEventListener("change", schedule);
      ratioQuery =
        window.matchMedia?.(
          `(resolution: ${window.devicePixelRatio || 1}dppx)`,
        ) ?? null;
      ratioQuery?.addEventListener("change", schedule);
    }
    armRatio();
    // NOTE: a draft reopened after the window changed shows the window as it is now.
    apply();
    window.addEventListener("resize", schedule);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("resize", schedule);
      ratioQuery?.removeEventListener("change", schedule);
      setViewportPending(false);
    };
  }, [isOpen, hasSnapshot, viewportDebounceMs]);

  // NOTE: the suggestion to report a failure (#551) goes through this provider: it knows whether
  // reporting is on, whether the panel is open or a draft is in progress, and the page's route.
  const { showToast } = useToast();
  const suggestionState = useRef({
    enabled,
    isOpen,
    hasContent,
    pathname: location.pathname,
    openReportFor,
  });
  suggestionState.current = {
    enabled,
    isOpen,
    hasContent,
    pathname: location.pathname,
    openReportFor,
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `account` is read by no line here on purpose: a new account re-registers the host, which retires the toast actions of the previous session.
  useEffect(
    () =>
      registerSuggestionHost({
        pageRoute: () =>
          routePattern
            ? routePattern(suggestionState.current.pathname)
            : UNKNOWN_ROUTE,
        canSuggest: () => {
          const state = suggestionState.current;
          return state.enabled && !state.isOpen && !state.hasContent;
        },
        open: (motive) => suggestionState.current.openReportFor(motive),
        show: (action) =>
          showToast(
            {
              // t('bugReports.suggest.message', 'Something went wrong on our side.')
              key: "bugReports.suggest.message",
              defaultValue: "Something went wrong on our side.",
            },
            "error",
            {
              id: "bug-report-suggestion",
              description: {
                // t('bugReports.suggest.description', 'Telling us what you were doing helps us fix it.')
                key: "bugReports.suggest.description",
                defaultValue: "Telling us what you were doing helps us fix it.",
              },
              action,
            },
          ),
      }),
    [routePattern, showToast, account],
  );

  useBeforeUnload(
    enabled &&
      (((!imagesKept || overwritten) && hasContent) ||
        reading > 0 ||
        capturing ||
        refreshingIds.length > 0 ||
        draggingKeys.length > 0),
  );

  const captureScreen = useCallback(async () => {
    const startedIn = generationRef.current;
    if (capturingRef.current) return;
    if (
      imagesRef.current + readingRef.current >=
      BUG_REPORT_LIMITS.attachmentsMax
    ) {
      return;
    }
    readingRef.current += 1;
    setReading(readingRef.current);
    setCaptureError(null);
    capturingRef.current = true;
    setCapturing(true);
    // NOTE: two frames, so the panel and the pill are off the screen before the page is rendered.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    let shot: string | null = null;
    let out: Awaited<ReturnType<CaptureTools["finalize"]>> | null = null;
    try {
      shot = await capture.capturePage();
      // NOTE: encoded once right away, with no boxes yet, so the capture is in the draft (and in
      // the preview) as soon as the panel is back; the raw render can be over the size limit.
      out = await capture.finalize(shot, []);
    } catch (error) {
      if (startedIn === generationRef.current) {
        // NOTE: fazer-ai/projects#654. The renderer's own words are not shown (error-message-fence):
        // the panel says the capture failed, and the console keeps why.
        console.warn("Screen capture failed", error);
        setCaptureError("failed");
      }
    }
    capturingRef.current = false;
    setCapturing(false);
    // NOTE: a draft discarded or an account switched meanwhile: the capture belongs to neither.
    if (startedIn !== generationRef.current) return;
    setOpen(true);
    readingRef.current = Math.max(0, readingRef.current - 1);
    setReading(readingRef.current);
    if (!shot || !out) return;
    const id = nextImageId();
    const original = shot;
    const encoded = out;
    imagesRef.current += 1;
    encodeSeq.current += 1;
    editVersions.current[id] = encodeSeq.current;
    setCaptureEdits((current) => ({
      ...current,
      [id]: { original, redactions: [], past: [], future: [] },
    }));
    // NOTE: Codex r3 on #1015. A new capture is the whole screen, before any box hides a part of it:
    // the record folds, so the image goes to the preview only when the person opens it again, after
    // redacting what they mean to.
    setShowPayload(false);
    setDraft((current) => ({
      ...current,
      images: [
        ...current.images,
        {
          id,
          filename: captureFilename(encoded.contentType),
          contentType: encoded.contentType,
          size: encoded.size,
          dataUrl: encoded.dataUrl,
        },
      ],
    }));
  }, [capture]);

  const forgetCaptureEdit = useCallback((id: string) => {
    if (id in captureEditsRef.current) {
      const { [id]: _gone, ...rest } = captureEditsRef.current;
      captureEditsRef.current = rest;
    }
    clearTimeout(refreshTimers.current[id]);
    delete refreshTimers.current[id];
    delete editVersions.current[id];
    setCaptureEdits((current) => {
      if (!(id in current)) return current;
      const { [id]: _gone, ...rest } = current;
      return rest;
    });
    setRefreshingIds((current) => current.filter((other) => other !== id));
  }, []);

  // NOTE: re-encodes the attached image with these boxes painted in, once they settle. Until it is
  // done the image in the draft is the previous version, so Send and the preview wait.
  const scheduleEncode = useCallback(
    (id: string, original: string, redactions: Redaction[]) => {
      encodeSeq.current += 1;
      const version = encodeSeq.current;
      editVersions.current[id] = version;
      const startedIn = generationRef.current;
      setRefreshingIds((current) =>
        current.includes(id) ? current : [...current, id],
      );
      clearTimeout(refreshTimers.current[id]);
      refreshTimers.current[id] = setTimeout(async () => {
        delete refreshTimers.current[id];
        const current = () =>
          startedIn === generationRef.current &&
          editVersions.current[id] === version;
        try {
          const out = await capture.finalize(original, redactions);
          if (!current()) return;
          setDraft((draftNow) => ({
            ...draftNow,
            images: draftNow.images.map((image) =>
              image.id === id
                ? {
                    ...image,
                    filename: withExtension(image.filename, out.contentType),
                    contentType: out.contentType,
                    size: out.size,
                    dataUrl: out.dataUrl,
                  }
                : image,
            ),
          }));
          setRefreshingIds((ids) => ids.filter((other) => other !== id));
        } catch (error) {
          if (!current()) return;
          // NOTE: the attached image no longer matches the boxes on screen, and a version without
          // a box the person drew must never be sent: the capture leaves the draft.
          console.warn("Capture encoding failed", error);
          setCaptureError("failed");
          imagesRef.current = Math.max(0, imagesRef.current - 1);
          setDraft((draftNow) => ({
            ...draftNow,
            images: draftNow.images.filter((image) => image.id !== id),
          }));
          forgetCaptureEdit(id);
        }
      }, REFRESH_DEBOUNCE_MS);
    },
    [capture, forgetCaptureEdit],
  );

  // NOTE: one place moves a capture's boxes, whether by a new change (recorded in its history) or
  // by Undo and Redo (walking it); the ref is updated at once, so two moves in one event chain.
  const moveCaptureBoxes = useCallback(
    (id: string, step: (edit: CaptureEdit) => CaptureEdit | null) => {
      const edit = captureEditsRef.current[id];
      if (!edit) return;
      const next = step(edit);
      if (!next) return;
      captureEditsRef.current = { ...captureEditsRef.current, [id]: next };
      setCaptureEdits((current) =>
        current[id] ? { ...current, [id]: next } : current,
      );
      scheduleEncode(id, next.original, next.redactions);
    },
    [scheduleEncode],
  );

  // NOTE: a change that leaves every box where it was (a box pressed and let go without moving, a
  // nudge against an edge) is no step: recording it would clear Redo for nothing.
  const setCaptureRedactions = useCallback(
    (id: string, redactions: Redaction[]) =>
      moveCaptureBoxes(id, (edit) =>
        sameRedactions(edit.redactions, redactions)
          ? null
          : {
              ...edit,
              redactions,
              past: [...edit.past, edit.redactions],
              future: [],
            },
      ),
    [moveCaptureBoxes],
  );
  const undoCapture = useCallback(
    (id: string) =>
      moveCaptureBoxes(id, (edit) => {
        const previous = edit.past.at(-1);
        if (!previous) return null;
        return {
          ...edit,
          redactions: previous,
          past: edit.past.slice(0, -1),
          future: [edit.redactions, ...edit.future],
        };
      }),
    [moveCaptureBoxes],
  );
  const redoCapture = useCallback(
    (id: string) =>
      moveCaptureBoxes(id, (edit) => {
        const [next, ...rest] = edit.future;
        if (!next) return null;
        return {
          ...edit,
          redactions: next,
          past: [...edit.past, edit.redactions],
          future: rest,
        };
      }),
    [moveCaptureBoxes],
  );

  // NOTE: a capture brought back by Undo is re-encoded with its boxes: it may have been removed while
  // its last change was still being painted in, so the image it carried can be the one before.
  const reviveCapture = useCallback(
    (id: string, edit: CaptureEdit) => {
      captureEditsRef.current = { ...captureEditsRef.current, [id]: edit };
      setCaptureEdits((current) => ({ ...current, [id]: edit }));
      scheduleEncode(id, edit.original, edit.redactions);
    },
    [scheduleEncode],
  );

  const restoreImage = useCallback(
    (removed: RemovedImage): boolean => {
      if (removed.generation !== generationRef.current) return false;
      if (sendingForRef.current === generationRef.current) return false;
      if (draftRef.current.images.some((i) => i.id === removed.image.id)) {
        return false;
      }
      if (
        imagesRef.current + readingRef.current >=
        BUG_REPORT_LIMITS.attachmentsMax
      ) {
        return false;
      }
      imagesRef.current += 1;
      const images = [...draftRef.current.images];
      images.splice(Math.min(removed.index, images.length), 0, removed.image);
      draftRef.current = { ...draftRef.current, images };
      setDraft((current) => {
        const next = [...current.images];
        next.splice(Math.min(removed.index, next.length), 0, removed.image);
        return { ...current, images: next };
      });
      if (removed.edit) reviveCapture(removed.image.id, removed.edit);
      return true;
    },
    [reviveCapture],
  );

  const restoreDraft = useCallback(
    (discarded: DiscardedDraft): boolean => {
      if (discarded.generation !== generationRef.current) return false;
      if (draftHasContent(draftRef.current)) return false;
      // NOTE: an image being read or a capture being rendered for the new draft holds a slot the
      // restored images would not leave room for.
      if (readingRef.current > 0 || capturingRef.current) return false;
      imagesRef.current = discarded.draft.images.length;
      draftRef.current = discarded.draft;
      setDraft(discarded.draft);
      for (const [id, edit] of Object.entries(discarded.edits)) {
        if (discarded.draft.images.some((i) => i.id === id)) {
          reviveCapture(id, edit);
        }
      }
      setOpen(true);
      return true;
    },
    [reviveCapture],
  );

  const value = useMemo<BugReportContextValue>(
    () => ({
      enabled,
      account,
      reporter,
      transport,
      previewDebounceMs,
      isOpen: enabled && isOpen,
      draft,
      openReport,
      openReportFor,
      returnFocus,
      descriptionRef,
      closeReport,
      setDescription: (description) =>
        setDraft((current) => ({ ...current, description })),
      generation,
      reading,
      beginRead: (readGeneration) => {
        if (readGeneration !== generationRef.current) return false;
        if (
          imagesRef.current + readingRef.current >=
          BUG_REPORT_LIMITS.attachmentsMax
        ) {
          return false;
        }
        readingRef.current += 1;
        setReading(readingRef.current);
        return true;
      },
      finishRead: (readGeneration, image) => {
        if (readGeneration !== generationRef.current) return;
        readingRef.current = Math.max(0, readingRef.current - 1);
        setReading(readingRef.current);
        imagesRef.current += 1;
        setDraft((current) => ({
          ...current,
          images: [...current.images, image],
        }));
      },
      unreadable,
      failRead: (readGeneration, filename) => {
        if (readGeneration !== generationRef.current) return;
        readingRef.current = Math.max(0, readingRef.current - 1);
        setReading(readingRef.current);
        setUnreadable((names) => [...names, filename]);
      },
      clearUnreadable: () => setUnreadable([]),
      completeSend: (sendGeneration) => {
        if (sendGeneration !== generationRef.current) return false;
        resetDraft();
        setOpen(false);
        setSentCount((n) => n + 1);
        return true;
      },
      removeImage: (id) => {
        const index = draftRef.current.images.findIndex((i) => i.id === id);
        const image = draftRef.current.images[index];
        if (!image) return null;
        const edit = captureEditsRef.current[id] ?? null;
        forgetCaptureEdit(id);
        imagesRef.current = Math.max(0, imagesRef.current - 1);
        draftRef.current = {
          ...draftRef.current,
          images: draftRef.current.images.filter((i) => i.id !== id),
        };
        setDraft((current) => ({
          ...current,
          images: current.images.filter((i) => i.id !== id),
        }));
        return { image, index, edit, generation: generationRef.current };
      },
      restoreImage,
      restoreDraft,
      undoCapture,
      redoCapture,
      sending: sendingFor !== null && sendingFor === generation,
      setSending,
      toggleContextItem: (key) =>
        setDraft((current) => ({
          ...current,
          excluded: current.excluded.includes(key)
            ? current.excluded.filter((k) => k !== key)
            : [...current.excluded, key],
        })),
      discard,
      sentCount,
      imagesKept,
      capturing,
      captureError,
      captureScreen,
      captureEdits,
      setCaptureRedactions,
      setCaptureDragging,
      refreshing:
        refreshingIds.length + draggingKeys.length + (viewportPending ? 1 : 0),
      showPayload,
      setShowPayload,
    }),
    [
      showPayload,
      captureEdits,
      setCaptureRedactions,
      undoCapture,
      redoCapture,
      restoreImage,
      restoreDraft,
      sendingFor,
      setSending,
      forgetCaptureEdit,
      refreshingIds,
      draggingKeys,
      viewportPending,
      setCaptureDragging,
      imagesKept,
      capturing,
      captureError,
      captureScreen,
      generation,
      reading,
      unreadable,
      resetDraft,
      sentCount,
      enabled,
      account,
      reporter,
      transport,
      previewDebounceMs,
      isOpen,
      draft,
      openReport,
      openReportFor,
      closeReport,
      discard,
    ],
  );

  return (
    <BugReportContext.Provider value={value}>
      {children}
      {value.isOpen && !capturing && <BugReportPanel />}
      {enabled &&
        !isOpen &&
        !capturing &&
        (draft.description.trim() !== "" || draft.images.length > 0) && (
          <BugReportPill onOpen={openReport} />
        )}
    </BugReportContext.Provider>
  );
}

// NOTE: for the user menu, which also renders outside the provider (its own tests, a derived
// project that drops the feature): no provider, no item.
export function useOptionalBugReport(): BugReportContextValue | null {
  return useContext(BugReportContext);
}

export function useBugReport() {
  const context = useContext(BugReportContext);
  if (!context) {
    throw new Error("useBugReport must be used within a BugReportProvider");
  }
  return context;
}
