import type { ToastAction, TranslatableText } from "@/client/components/Toast";
import { isNetworkFailing } from "@/client/lib/connectivity";
import { CDN_URL } from "@/client/lib/env";
import {
  onRecordedFailure,
  type RecentError,
  type RecentRequest,
  type RecordedFailure,
} from "@/client/lib/recentActivity";

// NOTE: suggesting a bug report when an error of ours reached the person (#551, docs/bug-reports.md).
// Two kinds of failure qualify, judged here; the third, a page that broke, has its own screen
// (PageErrorBoundary) and always offers the report there.
// - A mutation (POST, PUT, PATCH, DELETE) answered with 500: the error toast the page raises gets a
//   "Report problem" action (Toast.tsx asks `claimRequestSuggestion`); a page that shows the error
//   some other way raises no toast, so after FALLBACK_MS the suggestion raises its own.
// - An uncaught exception whose top stack frame is in our bundle: a toast of its own.
// Everything else is left alone: a GET, any other status (4xx is the person's to fix, 429 and 503
// are the rate limit and a deploy, 502 and 504 the proxy's), a network failure (connectivity.ts),
// a frame from an extension or a third-party script, and the known noise below. Each failure is
// suggested once per tab session by its fingerprint (the page's route pattern and the first stack
// line, or the request), and never while the panel is open (nothing is recorded then) or while a
// draft is in progress.

export const FALLBACK_MS = 1500;
const SHOWN_KEY = "@app:bug-report-suggested";
const SHOWN_MAX = 50;

export type SuggestionMotive =
  | { kind: "exception"; error: RecentError }
  | { kind: "request"; request: RecentRequest };

export interface SuggestionHost {
  // NOTE: the pattern of the page's route (routes.tsx), the first half of every fingerprint.
  pageRoute: () => string;
  // NOTE: false while reporting is off, the panel is open or a draft is in progress.
  canSuggest: () => boolean;
  open: (motive: SuggestionMotive) => void;
  // NOTE: raises the suggestion's own toast, with the action that opens the panel.
  show: (action: ToastAction) => void;
  // NOTE: how long a 500 waits for the page's own error toast; injectable for the tests.
  fallbackMs?: number;
}

// NOTE: the attribute every focus-trapping dialog puts on its open content (<Modal>, DiscardDialog, the
// mobile sidebar drawer; a Radix dialog anywhere else is refused by lint). A suggestion accepted with a modal open
// would open the panel under the modal's overlay and focus trap, unusable, so none is offered then;
// the failure stays among the recent errors for a report made after the modal closes.
export const OPEN_MODAL_SELECTOR = "[data-app-modal]";

export function modalIsOpen(): boolean {
  return document.querySelector(OPEN_MODAL_SELECTOR) !== null;
}

export const SUGGESTION_ACTION_LABEL: TranslatableText = {
  // t('bugReports.suggest.action', 'Report problem')
  key: "bugReports.suggest.action",
  defaultValue: "Report problem",
};

const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function suggestsRequest(request: RecentRequest): boolean {
  return MUTATIONS.has(request.method) && request.status === 500;
}

const NOISE = [
  /ResizeObserver loop/i,
  /^Script error\.?$/i,
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Loading (CSS )?chunk \S+ failed/i,
  /ChunkLoadError/i,
  // NOTE: a fetch that got no answer, as each engine words it; the connection is connectivity.ts's.
  /^(TypeError: )?(Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed|Network request failed)$/i,
];

const FRAME_URL =
  /((?:[a-z][a-z0-9+.-]*-extension|https?|blob):\/\/[^\s()]+?)(?::\d+){1,2}(?:\)|\s|$)/i;

export function ownOrigins(): string[] {
  const origins = [window.location.origin];
  if (CDN_URL) {
    try {
      origins.push(new URL(CDN_URL).origin);
    } catch {
      // NOTE: a malformed CDN URL serves nothing; the app's origin is enough.
    }
  }
  return origins;
}

// NOTE: an extension's URL (chrome-extension://, moz-extension://, safari-web-extension://) has the
// opaque origin "null", which is never one of ours.
function isOwnUrl(url: string, origins: string[]): boolean {
  try {
    const parsed = new URL(url);
    // NOTE: a blob: URL carries its creator's origin (blob:https://app/...).
    const origin =
      parsed.protocol === "blob:"
        ? new URL(parsed.pathname).origin
        : parsed.origin;
    return origins.includes(origin);
  } catch {
    return false;
  }
}

function errorName(reason: unknown): string {
  return typeof reason === "object" && reason !== null && "name" in reason
    ? String((reason as { name: unknown }).name)
    : "";
}

// NOTE: the top frame of the recorded stack decides; with no stack, the file the browser named. An
// exception with neither ("Script error." from a cross-origin script, a rejected string) cannot be
// shown to be ours, so it is not suggested.
export function isOwnException(
  failure: Extract<RecordedFailure, { kind: "exception" }>,
  origins: string[] = ownOrigins(),
): boolean {
  const name = errorName(failure.reason);
  if (name === "AbortError" || name === "TimeoutError") return false;
  const { message: recorded } = failure.error;
  const texts = [failure.message, recorded];
  if (texts.some((text) => NOISE.some((rule) => rule.test(text.trim())))) {
    return false;
  }
  // NOTE: the raw frame first: the stored one is scrubbed, and a hostname label with letters and
  // digits (fullstack-preview-551-ab12.example.com) comes out as [removido] there.
  const top = failure.topFrame ?? failure.error.stack[0];
  const url = top?.match(FRAME_URL)?.[1] ?? failure.filename;
  return url ? isOwnUrl(url, origins) : false;
}

let memoryShown: string[] = [];

// NOTE: what storage holds plus what this tab's memory holds: a write can fail (storage full) while
// reads still work, and the memory is what keeps the suggestion to once then.
function readShown(): string[] {
  let stored: string[] = [];
  try {
    const raw = sessionStorage.getItem(SHOWN_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) {
      stored = parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // NOTE: storage off (a private window) or unreadable: memory alone.
  }
  return [...new Set([...stored, ...memoryShown])];
}

function markShown(fingerprint: string) {
  const next = [
    ...readShown().filter((f) => f !== fingerprint),
    fingerprint,
  ].slice(-SHOWN_MAX);
  memoryShown = next;
  try {
    sessionStorage.setItem(SHOWN_KEY, JSON.stringify(next));
  } catch {
    // NOTE: storage off (a private window): the tab's memory still keeps the suggestion to once.
  }
}

export function fingerprintOf(
  pageRoute: string,
  motive: SuggestionMotive,
): string {
  let detail: string;
  if (motive.kind === "exception") {
    const { stack, message } = motive.error;
    detail = stack[0] ?? message;
  } else {
    detail = `${motive.request.method} ${motive.request.route} ${motive.request.status}`;
  }
  return `${pageRoute}|${detail}`;
}

let host: SuggestionHost | null = null;
let pending: {
  action: ToastAction;
  fingerprint: string;
  timer: ReturnType<typeof setTimeout>;
} | null = null;

function clearPending() {
  if (pending) clearTimeout(pending.timer);
  pending = null;
}

// NOTE: the action can be pressed after a modal opened (a toast outlives what raised it, and a retry
// keeps the action on its toast), so whether the panel may open is decided again on the press: with
// a modal open, it opens once the last modal closes, never under its overlay.
export function openWhenNoModal(open: () => void) {
  if (!modalIsOpen()) {
    open();
    return;
  }
  const observer = new MutationObserver(() => {
    if (modalIsOpen()) return;
    observer.disconnect();
    open();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-app-modal"],
  });
}

function actionFor(
  current: SuggestionHost,
  motive: SuggestionMotive,
): ToastAction {
  return {
    label: SUGGESTION_ACTION_LABEL,
    // NOTE: the host is replaced when the account changes (a sign-out, another person signing in),
    // so a toast left from the previous session opens nothing, now or after a modal closes.
    onClick: () =>
      openWhenNoModal(() => {
        if (host === current) current.open(motive);
      }),
  };
}

function onFailure(failure: RecordedFailure) {
  const current = host;
  if (!current?.canSuggest() || isNetworkFailing() || modalIsOpen()) return;
  const motive: SuggestionMotive | null =
    failure.kind === "request"
      ? suggestsRequest(failure.request)
        ? { kind: "request", request: failure.request }
        : null
      : isOwnException(failure)
        ? { kind: "exception", error: failure.error }
        : null;
  if (!motive) return;
  const fingerprint = fingerprintOf(current.pageRoute(), motive);
  if (readShown().includes(fingerprint)) return;
  if (pending?.fingerprint === fingerprint) return;
  const action = actionFor(current, motive);
  if (motive.kind === "exception") {
    markShown(fingerprint);
    current.show(action);
    return;
  }
  clearPending();
  pending = {
    action,
    fingerprint,
    timer: setTimeout(() => {
      const claimed = pending;
      pending = null;
      if (
        !claimed ||
        host !== current ||
        !current.canSuggest() ||
        modalIsOpen()
      ) {
        return;
      }
      markShown(claimed.fingerprint);
      current.show(claimed.action);
    }, current.fallbackMs ?? FALLBACK_MS),
  };
}

// NOTE: called by the toast provider for every error toast raised without an action: the toast the
// page shows for the 500 it just got carries the suggestion instead of a second toast.
export function claimRequestSuggestion(): ToastAction | null {
  const claimed = pending;
  if (!claimed) return null;
  clearPending();
  if (!host?.canSuggest() || modalIsOpen()) return null;
  markShown(claimed.fingerprint);
  return claimed.action;
}

// NOTE: one host at a time, the bug report provider's; the returned function unregisters it.
export function registerSuggestionHost(next: SuggestionHost): () => void {
  host = next;
  const unsubscribe = onRecordedFailure(onFailure);
  return () => {
    unsubscribe();
    if (host === next) {
      host = null;
      clearPending();
    }
  };
}

// NOTE: for the tests.
export function resetSuggestions() {
  clearPending();
  host = null;
  memoryShown = [];
  try {
    sessionStorage.removeItem(SHOWN_KEY);
  } catch {}
}
