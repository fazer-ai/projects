import { useCallback, useEffect, useState } from "react";
import { api } from "@/client/lib/api";
import { unwrap } from "@/client/lib/tasks";

// Web Push in this browser (fazer-ai/projects#705, docs/notifications.md, "Web Push"). The browser's
// own `PushSubscription` is the source of truth for "push is on here": the server is asked whether
// that endpoint is one of the person's live subscriptions, so another account signed in to the same
// browser, a subscription the failures disabled, or one the browser dropped all read as off.

const CHANGED_EVENT = "projects:push-changed";

export type PushSupport =
  // NOTE: the browser can subscribe.
  | "supported"
  // NOTE: iPhone and iPad deliver Web Push only to the app added to the Home Screen (iOS 16.4 and
  // later); in Safari itself the API is not there.
  | "ios-not-installed"
  | "unsupported";

export function isIos(userAgent: string, maxTouchPoints: number): boolean {
  // NOTE: iPadOS reports a desktop Mac user agent by default; touch points tell them apart, as in
  // `resolveInstallMethod`.
  return (
    /\b(iPhone|iPod|iPad)\b/.test(userAgent) ||
    (/Macintosh/.test(userAgent) && maxTouchPoints > 1)
  );
}

function standalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches)
  );
}

export function pushSupport(): PushSupport {
  if (typeof window === "undefined") return "unsupported";
  const capable =
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window;
  if (isIos(navigator.userAgent, navigator.maxTouchPoints ?? 0)) {
    return capable && standalone() ? "supported" : "ios-not-installed";
  }
  return capable ? "supported" : "unsupported";
}

// NOTE: the VAPID key as `applicationServerKey` wants it.
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// NOTE: the worker push needs. In production the app registered it at boot; in dev it registers
// nothing (`initPwa`), and /sw.js answers the passthrough worker, which shows pushes too.
async function registration(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration();
  // NOTE: a registration whose worker is still installing (the first visit, while the precache
  // fills) cannot subscribe yet: `ready` waits for an active one (Codex r9 on #758).
  if (existing?.active) return existing;
  if (!existing) await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

// NOTE: the endpoint this browser last showed it holds, read on every look at the subscription (the
// first one as soon as someone is signed in, `noteBrowserPushEndpoint`), so a logout can have the
// server forget it in the same tick it starts, before the session cookie goes
// (`forgetBrowserPushOnServer`).
let knownEndpoint: string | null = null;

async function currentSubscription(): Promise<PushSubscription | null> {
  const existing = await navigator.serviceWorker.getRegistration();
  const subscription = (await existing?.pushManager.getSubscription()) ?? null;
  knownEndpoint = subscription?.endpoint ?? null;
  return subscription;
}

// NOTE: fazer-ai/projects#1047. The session's own look, on any page: a screen drawn in the workspace's
// place (the suspension notice) has no PushOpener, and signs the person out too. It only reads, and a
// browser with no service worker is the rejection it swallows.
export function noteBrowserPushEndpoint(): void {
  void currentSubscription().catch(() => undefined);
}

// NOTE: whether push carries this person's Inbox in this browser, so the tab notifications of
// fazer-ai/projects#186 step aside: the browser holds a subscription AND the server has push on and
// knows that endpoint as one of this person's live (not disabled) subscriptions. A subscription the
// failures disabled, or a server with push off, gets no PUSH rows, and the tab notification stays
// (Codex r1 on #758). Unknown (a failed request) reads as no.
export async function pushCarriesThisBrowser(): Promise<boolean> {
  if (pushSupport() !== "supported") return false;
  if (window.Notification.permission !== "granted") return false;
  const subscription = await currentSubscription().catch(() => null);
  if (!subscription) return false;
  try {
    const server = await fetchPushState(subscription.endpoint);
    return server.enabled && server.subscribed && !server.disabled;
  } catch {
    return false;
  }
}

// NOTE: the browser's own subscription, dropped without asking the server: on logout, so the next
// person on this device does not receive this one's pushes (the push service then answers 404 or 410
// and the server deletes the row on the next delivery), and when another account signs in to a
// browser still subscribed for someone else. Best effort, never throws, and gives up after
// `DROP_TIMEOUT_MS` so a worker that never answers does not hold the logout.
const DROP_TIMEOUT_MS = 3000;

export function dropBrowserPushSubscription(): Promise<boolean> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return Promise.resolve(false);
  }
  return Promise.race([
    drop(),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), DROP_TIMEOUT_MS),
    ),
  ]);
}

// NOTE: the logout's drop, under the lock a subscription holds through its PUT, so an opt-in still
// on its way in this tab or another finishes first and its subscription is the one dropped; and the
// logout's epoch moves first, so an opt-in that had not reached the lock yet stops before its PUT
// (Codex r12 on #758). Bounded like the drop; never throws.
export function dropBrowserPushSubscriptionForLogout(): Promise<boolean> {
  logoutEpoch++;
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) {
    return Promise.resolve(false);
  }
  return Promise.race([
    withPushLock(drop).catch(() => false),
    new Promise<boolean>((resolve) =>
      setTimeout(() => resolve(false), DROP_TIMEOUT_MS),
    ),
  ]);
}

// NOTE: logouts started in this tab; an opt-in that saw another number at its start was started
// by the session that is ending.
let logoutEpoch = 0;

export class PushOptInCancelledError extends Error {
  constructor() {
    super("the session ended while push was being turned on");
    this.name = "PushOptInCancelledError";
  }
}

async function drop(): Promise<boolean> {
  try {
    const subscription = await currentSubscription();
    if (!subscription) return false;
    const dropped = await subscription.unsubscribe();
    announce();
    return dropped;
  } catch {
    return false;
  }
}

// NOTE: on logout: the server forgets this browser's endpoint, so nothing is delivered to it even if
// the browser's own unsubscribe fails or times out (Codex r10 on #758). The request leaves at once,
// carrying the session cookie, before the logout that clears it, and without holding the logout back
// (Codex r11 on #758): the session is a stateless token, so the request authenticates whenever the
// server reads it. With no endpoint known yet (the browser has not answered the look), the browser's
// drop alone ends it, and the push service's 404 or 410 removes the row on the next delivery.
// Bounded and never throws.
export function forgetBrowserPushOnServer(): Promise<void> {
  const endpoint = knownEndpoint;
  if (!endpoint) return Promise.resolve();
  let request: Promise<void>;
  try {
    request = api.api.v1.me["push-subscription"]
      .delete({ endpoint })
      .then(() => undefined)
      .catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
  return Promise.race([
    request,
    new Promise<void>((resolve) => setTimeout(resolve, DROP_TIMEOUT_MS)),
  ]);
}

// NOTE: on sign-in, a subscription this browser holds that the server does not know as this
// person's (another account subscribed it, or the server already deleted it) is dropped, so this
// person never sees someone else's notifications here, even with push off on the server for now. A
// disabled one is theirs and stays, so the screen can say why push stopped.
export async function dropForeignBrowserPushSubscription(): Promise<boolean> {
  if (pushSupport() !== "supported") return false;
  return withPushLock(checkAndDropForeign);
}

async function checkAndDropForeign(): Promise<boolean> {
  const subscription = await currentSubscription().catch(() => null);
  if (!subscription) return false;
  if (subscribing > 0) return false;
  const generation = subscriptions;
  let server: PushServerState;
  try {
    server = await fetchPushState(subscription.endpoint);
  } catch {
    return false;
  }
  // NOTE: a switch turned on while the answer was on its way, finished or not, subscribed this person
  // meanwhile: the answer is stale and the subscription stays (Codex r3 on #758).
  if (subscribing > 0 || generation !== subscriptions) return false;
  // NOTE: ownership alone decides, whether or not the server has push on right now: kept while it is
  // off, someone else's subscription would deliver to this person once it comes back (Codex r7 on
  // #758). `subscribed` answers ownership either way.
  if (server.subscribed) return false;
  return dropBrowserPushSubscription();
}

export type PushServerState = Awaited<ReturnType<typeof fetchPushState>>;

export async function fetchPushState(endpoint: string | null) {
  return unwrap(
    await api.api.v1.me.push.get({
      query: endpoint ? { endpoint } : {},
    }),
  );
}

export interface BrowserPushState {
  // NOTE: whether this server has Web Push configured.
  enabled: boolean;
  support: PushSupport;
  // NOTE: this browser holds a live subscription of this person.
  subscribed: boolean;
  // NOTE: it held one, and five failed deliveries in a row stopped it.
  disabled: boolean;
  publicKey: string | null;
}

const UNKNOWN: BrowserPushState = {
  enabled: false,
  support: "unsupported",
  subscribed: false,
  disabled: false,
  publicKey: null,
};

export async function readBrowserPush(): Promise<BrowserPushState> {
  const support = pushSupport();
  const subscription =
    support === "supported"
      ? await currentSubscription().catch(() => null)
      : null;
  const server = await fetchPushState(subscription?.endpoint ?? null);
  return {
    enabled: server.enabled,
    support,
    subscribed: server.subscribed && !server.disabled,
    disabled: server.disabled,
    publicKey: server.publicKey,
  };
}

function announce(): void {
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
}

export class PushPermissionDeniedError extends Error {
  constructor() {
    super("notifications are blocked for this site");
    this.name = "PushPermissionDeniedError";
  }
}

// NOTE: asks the permission (from the switch's click: browsers require a user gesture), subscribes
// the worker and hands the subscription to the server, which answers the preferences after it (a
// person with no event on push yet gets reminders and mentions).
// NOTE: subscriptions in flight in this tab, and how many ever started, which the sign-in check
// above reads to leave a subscription made while it waited alone.
let subscribing = 0;
let subscriptions = 0;

export async function subscribeBrowserPush(publicKey: string) {
  subscribing++;
  subscriptions++;
  try {
    // NOTE: the prompt first, straight from the click: the lock below can wait on another tab, and a
    // prompt asked after that wait has lost the user gesture (Safari refuses it; Codex r5 on #758).
    const epoch = logoutEpoch;
    const permission = await window.Notification.requestPermission();
    if (permission !== "granted") throw new PushPermissionDeniedError();
    return await withPushLock(() => subscribe(publicKey, epoch));
  } finally {
    subscribing--;
  }
}

// NOTE: the browser's push subscription is one for every tab of the origin, while the counters above
// are this tab's: a Web Lock shared by the tabs puts a subscription and another tab's sign-in check
// one after the other, so the check reads the server after the subscription landed (Codex r4 on
// #758). Without the Locks API (old browsers), the run goes unlocked.
const PUSH_LOCK = "projects:push-subscription";

function withPushLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = (
    navigator as Navigator & {
      locks?: { request: (name: string, run: () => Promise<T>) => Promise<T> };
    }
  ).locks;
  return locks ? locks.request(PUSH_LOCK, run) : run();
}

async function subscribe(publicKey: string, epoch: number) {
  if (epoch !== logoutEpoch) throw new PushOptInCancelledError();
  const reg = await registration();
  const existing = await reg.pushManager.getSubscription();
  const subscription =
    existing ??
    (await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToBytes(publicKey),
    }));
  // NOTE: a logout while the worker subscribed: the subscription goes, and no PUT registers it.
  if (epoch !== logoutEpoch) {
    await subscription.unsubscribe().catch(() => false);
    throw new PushOptInCancelledError();
  }
  const json = subscription.toJSON();
  try {
    const answer = unwrap(
      await api.api.v1.me["push-subscription"].put({
        endpoint: subscription.endpoint,
        keys: {
          p256dh: json.keys?.p256dh ?? "",
          auth: json.keys?.auth ?? "",
        },
      }),
    );
    return answer;
  } finally {
    announce();
  }
}

export type TestPushResult = Awaited<ReturnType<typeof sendTestPush>>[number];

// NOTE: fazer-ai/projects#1129. One push to every browser of mine, with what the push service said
// for each (`POST /v1/me/push/test`); this browser's endpoint marks its own row. The answer can
// change this browser's state (a fifth failure disables it, a 404 deletes it), so it is read again.
export async function sendTestPush() {
  const subscription =
    pushSupport() === "supported"
      ? await currentSubscription().catch(() => null)
      : null;
  try {
    return unwrap(
      await api.api.v1.me.push.test.post(
        subscription ? { endpoint: subscription.endpoint } : {},
      ),
    ).results;
  } finally {
    announce();
  }
}

// NOTE: the server's row goes first, so a browser that cannot unsubscribe (a worker gone) still
// stops receiving; the browser's own subscription goes after, best effort.
export function unsubscribeBrowserPush(): Promise<void> {
  // NOTE: under the lock a subscription takes, so another tab turning push on cannot pick up this
  // subscription and register it again while it is being revoked (Codex r7 on #758).
  return withPushLock(unsubscribe);
}

async function unsubscribe(): Promise<void> {
  const subscription = await currentSubscription().catch(() => null);
  try {
    if (subscription) {
      unwrap(
        await api.api.v1.me["push-subscription"].delete({
          endpoint: subscription.endpoint,
        }),
      );
      await subscription.unsubscribe().catch(() => false);
    }
  } finally {
    announce();
  }
}

// NOTE: this browser's push state, read again when this tab changes it, when the tab comes back to
// the front, and when `reload` is called. Unknown (off) until the first answer. Settings only: it
// asks the server.
export function useBrowserPush(userId: string | null): {
  state: BrowserPushState;
  loaded: boolean;
  // NOTE: fazer-ai/projects#1419. The last read failed, so `state` is not what the server has.
  failed: boolean;
  reload: () => void;
} {
  const [state, setState] = useState<BrowserPushState>(UNKNOWN);
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [generation, setGeneration] = useState(0);
  const reload = useCallback(() => setGeneration((g) => g + 1), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `generation` is the reread trigger
  useEffect(() => {
    if (!userId) {
      setState(UNKNOWN);
      setLoaded(false);
      return;
    }
    let cancelled = false;
    readBrowserPush()
      .then((next) => {
        if (cancelled) return;
        setState(next);
        setFailed(false);
        setLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        setState(UNKNOWN);
        setFailed(true);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [userId, generation]);
  useEffect(() => {
    const reread = () => reload();
    const onVisible = () => {
      if (document.visibilityState === "visible") reload();
    };
    window.addEventListener(CHANGED_EVENT, reread);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener(CHANGED_EVENT, reread);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reload]);
  return { state, loaded, failed, reload };
}
