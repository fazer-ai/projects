import {
  scheduleUpdateChecks,
  type UpdateWatcher,
  watchServiceWorkerUpdates,
} from "@/client/lib/serviceWorkerUpdates";
import { BUILD_ID_META } from "@/client/sw/navigation";

// NOTE: Install and update state for the whole app, outside React because the two browser events
// it depends on fire before any component mounts: Chromium dispatches `beforeinstallprompt` once,
// early, and a waiting worker is announced as soon as the registration resolves. frontend.tsx
// calls initPwa() before rendering; components read the state through usePwa(). See docs/pwa.md.

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

// NOTE: How this browser installs the app, if it can:
// - "prompt": Chromium handed us its install dialog (beforeinstallprompt).
// - "ios": every iOS browser installs through the Share menu, and none of them exposes an API.
// - "safari-mac": Safari 17+ on macOS installs through File > Add to Dock, also with no API.
// null when already running installed, or when there is nothing actionable to offer (Firefox on
// desktop has no install at all; Chromium withholds the event until its own criteria pass).
export type InstallMethod = "prompt" | "ios" | "safari-mac";

export interface PwaState {
  installMethod: InstallMethod | null;
  standalone: boolean;
  // NOTE: bumped once per update this page should announce, not a flag: a dismissed toast, or a
  // Reload cancelled at the leave prompt, must not swallow the next deploy's announcement.
  updateGeneration: number;
}

export interface PlatformInfo {
  userAgent: string;
  maxTouchPoints: number;
  standalone: boolean;
  hasInstallPrompt: boolean;
}

export function resolveInstallMethod(info: PlatformInfo): InstallMethod | null {
  if (info.standalone) return null;
  if (info.hasInstallPrompt) return "prompt";
  const ua = info.userAgent;
  // NOTE: iPadOS reports a desktop Mac user agent by default; touch points are what tell them
  // apart, since no Mac has a touch screen.
  const iPadAsMac = /Macintosh/.test(ua) && info.maxTouchPoints > 1;
  if (/\b(iPhone|iPod|iPad)\b/.test(ua) || iPadAsMac) return "ios";
  const safariVersion = ua.match(/Version\/(\d+)[.\d]* Safari\//)?.[1];
  const otherEngine = /Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS/.test(ua);
  if (
    /Macintosh/.test(ua) &&
    !otherEngine &&
    safariVersion &&
    Number(safariVersion) >= 17
  ) {
    return "safari-mac";
  }
  return null;
}

export function detectStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    window.matchMedia("(display-mode: standalone)").matches
  );
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let updates: UpdateWatcher | null = null;
let state: PwaState = {
  installMethod: null,
  standalone: false,
  updateGeneration: 0,
};
const listeners = new Set<() => void>();

function setState(patch: Partial<PwaState>) {
  state = { ...state, ...patch };
  for (const listener of listeners) listener();
}

function refreshInstallMethod() {
  const standalone = detectStandalone();
  setState({
    standalone,
    installMethod: resolveInstallMethod({
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
      standalone,
      hasInstallPrompt: deferredPrompt !== null,
    }),
  });
}

export function subscribePwa(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPwaState(): PwaState {
  return state;
}

// NOTE: The event can be used once. Whatever the user picks, Chromium will not hand out another
// until the page reloads, so the item leaves the menu either way.
export async function promptInstall(): Promise<boolean> {
  const event = deferredPrompt;
  if (!event) return false;
  deferredPrompt = null;
  await event.prompt();
  const { outcome } = await event.userChoice;
  refreshInstallMethod();
  return outcome === "accepted";
}

// NOTE: The user accepted the new version. A waiting worker is told to take over and the tab
// reloads when it does, loading document and bundles together; when another tab already did that,
// the tab just reloads. Only the tab that asked reloads: another open tab keeps the code it loaded,
// exactly as after a deploy with no worker at all, and keeps its own toast.
export function announceUpdate() {
  setState({ updateGeneration: state.updateGeneration + 1 });
}

// NOTE: for tests only (`tests/setup.ts`, after every test): an announced update is this module's,
// for the whole process, and an updater mounted after one shows its toast, so a test that announced
// one would hand it to the next (fazer-ai/projects#548). The install state is left alone: a file
// sets it up once with `initPwa`.
export function resetPwaUpdatesForTests() {
  if (state.updateGeneration === 0) return;
  setState({ updateGeneration: 0 });
}

export function applyUpdate() {
  updates?.applyUpdate();
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const watcher = watchServiceWorkerUpdates({
    container: navigator.serviceWorker,
    scriptUrl: "/sw.js",
    onUpdateReady: announceUpdate,
    reload: () => window.location.reload(),
    pageBuildId:
      document
        .querySelector<HTMLMetaElement>(`meta[name="${BUILD_ID_META}"]`)
        ?.getAttribute("content") ?? null,
  });
  updates = watcher;
  // NOTE: An installed app can stay open for days; `scheduleUpdateChecks` says when it looks.
  scheduleUpdateChecks({
    check: () => watcher.checkForUpdate(),
    window,
    document,
  });
}

export function initPwa({ serviceWorker }: { serviceWorker: boolean }) {
  window.addEventListener("beforeinstallprompt", (event) => {
    // NOTE: Keeps Chromium's own mini-infobar from showing; the app offers install from the user
    // menu instead, where it does not interrupt anything.
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    refreshInstallMethod();
  });
  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    refreshInstallMethod();
  });
  window
    .matchMedia("(display-mode: standalone)")
    .addEventListener("change", refreshInstallMethod);
  refreshInstallMethod();
  // NOTE: Production only. In dev /sw.js is the passthrough worker anyway, and registering it
  // would only add a request per load.
  if (serviceWorker) registerServiceWorker();
}
