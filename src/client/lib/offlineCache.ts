import { useSyncExternalStore } from "react";
import {
  DEFAULT_ORGANIZATION_ID,
  knownOrganizationIds,
  pageOrganizationId,
  pageOrganizationSlug,
  rememberOrganizations,
} from "@/client/lib/pageOrganization";
import { clockNow } from "@/client/lib/taskParts";

// NOTE: fazer-ai/projects#433. The answers the offline screens read, kept per person in IndexedDB so
// they can be shown with no connection: My tasks, Today, Next 7 days and the Inbox, a task panel of
// any task in them, the sidebar's tree and counters, and the task lists of projects already opened.
// Written by the page from the answers it already gets, never by the service worker (docs/pwa.md:
// an authenticated answer never goes in the precache). A read that reached nobody gets the copy
// from the last answer, up to `OFFLINE_MAX_AGE_MS` old, marked with `OFFLINE_CACHED_HEADER`; every
// other screen fails as before. Logout clears the store before redirecting, and so does a 401 or a
// sign-in as someone else.

export const OFFLINE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const OFFLINE_CACHED_HEADER = "X-Offline-Cached-At";
// NOTE: on an answer from the copy, the read clock (`clockNow`) when the read it keeps was sent, when
// this tab sent it: a count laid over the rows later than that read stays over them, an older one
// does not (Codex r18 on #437).
export const OFFLINE_READ_STAMP_HEADER = "X-Offline-Read-Stamp";
// NOTE: an answer from the copy read before a write this tab saw confirmed: a screen already showing
// data keeps it, since what it shows may hold that write (Codex r35 on #437).
export const OFFLINE_BEHIND_WRITE_HEADER = "X-Offline-Behind-Write";
// NOTE: an answer the write queue put together for a read with no copy (a project's thread): only
// what the queue knows, not the whole read, so a screen adds it to what it shows (Codex r55 on
// #438).
export const OFFLINE_PARTIAL_HEADER = "X-Offline-Partial";
// NOTE: by user and key, the copy kept now (by its save time) and its stamp, in memory only: the
// clock starts over with the page, and a key holds one copy (Codex r20 on #437).
const readStamps = new Map<string, { savedAt: number; stamp: number }>();
// NOTE: per slot, when the last refusal (or a delete) of it was answered, kept here too: a mark the
// store could not take (an aborted write) still keeps every copy read before it out (Codex r53 on
// #437).
const refusedAt = new Map<string, number>();

function refusedSince(slot: string, answer: CachedAnswer | undefined): boolean {
  const at = refusedAt.get(slot);
  return (
    at !== undefined &&
    answer !== undefined &&
    (answer.sentAt ?? answer.savedAt) <= at
  );
}
const USER_KEY = "@app:offline-user";
const DB_PREFIX = "projects-offline-";
const STORE = "answers";

// NOTE: the reads the offline screens make, by method and path. A search (`POST /tasks/search`) is a
// read, keyed by its body like every entry here.
const CACHEABLE: ReadonlyArray<readonly [string, RegExp]> = [
  ["GET", /^\/api\/auth\/me$/],
  ["GET", /^\/api\/v1\/me$/],
  ["GET", /^\/api\/v1\/views\/[a-z-]+(\/[a-z-]+)?$/],
  ["GET", /^\/api\/v1\/saved-views$/],
  ["GET", /^\/api\/v1\/notifications(\/counts)?$/],
  ["GET", /^\/api\/v1\/projects\/tree$/],
  ["GET", /^\/api\/v1\/projects\/\d+$/],
  ["GET", /^\/api\/v1\/tasks\/\d+$/],
  [
    "GET",
    /^\/api\/v1\/tasks\/\d+\/(comments|activity|completions|attachments|links)$/,
  ],
  // NOTE: fazer-ai/projects#489. A root's replies past the newest few its thread page brings.
  ["GET", /^\/api\/v1\/comments\/\d+\/replies$/],
  ["GET", /^\/api\/v1\/(statuses|labels)$/],
  ["GET", /^\/api\/v1\/(projects\/\d+\/)?people$/],
  ["GET", /^\/api\/v1\/attachments\/limits$/],
  ["POST", /^\/api\/v1\/tasks\/search$/],
];

const AUTH_ME_PATH = "/api/auth/me";

// NOTE: reads not kept whose answers still carry the writes waiting (`setAnswerOverlay`).
const OVERLAID_UNKEPT: ReadonlyArray<RegExp> = [
  /^\/api\/v1\/projects\/\d+\/comments$/,
];

// NOTE: the reads that draw a screen's own list, served from the copy only while a screen the issue
// names is open (My tasks and Inbox in list layout, a project's list): every other screen (a saved
// view, the reviews, a board in kanban or gantt) keeps its "no connection" state (fazer-ai/projects
// #433, the verifier on #437). The sidebar's reads and the task panel's are served wherever.
const SCREEN_READS: readonly RegExp[] = [
  /^\/api\/v1\/views\/(?!counts$)[a-z-]+(\/[a-z-]+)?$/,
  /^\/api\/v1\/tasks\/search$/,
  /^\/api\/v1\/projects\/\d+$/,
];
let screensServed = 0;

// NOTE: a screen the issue names says so while it is open; the returned function takes it back.
export function serveScreenFromCopy(): () => void {
  screensServed += 1;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    screensServed -= 1;
  };
}

// NOTE: a 2xx worth keeping: JSON the API writes (an object or an array, no `error`). A captive
// portal's page or broken JSON never replaces a copy that can be read (Codex r6 on #437).
function readableAnswer(body: string): boolean {
  try {
    const json = JSON.parse(body) as unknown;
    if (Array.isArray(json)) return true;
    return (
      typeof json === "object" &&
      json !== null &&
      typeof (json as { error?: unknown }).error !== "string"
    );
  } catch {
    return false;
  }
}

// NOTE: fazer-ai/projects#1251. What of an answer is kept. A bug report's notice keeps neither the start
// of the report nor its link to the Admin: they are for whoever can read the reports at the moment of
// the live read, and a copy served offline after a demotion, or with the reports turned off, would
// show them to someone who no longer may. Offline, the notice names the report by its number.
// NOTE: fazer-ai/projects#1671. Nor does a burst of sign-in attempts keep where it came from.
const NOTIFICATIONS_PATH = "/api/v1/notifications";

export function keptBody(path: string, body: string): string {
  if (path !== NOTIFICATIONS_PATH) return body;
  try {
    const json = JSON.parse(body) as { data?: unknown };
    if (!Array.isArray(json.data)) return body;
    let changed = false;
    const data = json.data.map((row: unknown) => {
      const notice = row as {
        kind?: unknown;
        bugReport?: { id?: unknown; excerpt?: unknown } | null;
      };
      if (notice?.kind === "auth_burst") {
        changed = true;
        return { ...notice, authBurst: null };
      }
      if (notice?.kind !== "bug_report") return row;
      changed = true;
      return {
        ...notice,
        path: null,
        bugReport: notice.bugReport
          ? { ...notice.bugReport, excerpt: null }
          : null,
      };
    });
    return changed ? JSON.stringify({ ...json, data }) : body;
  } catch {
    return body;
  }
}

// NOTE: who the boot's answer says is signed in: an id, null for an explicit `{ user: null }`, and
// undefined for an answer that cannot be read that way (a captive portal's page, broken JSON), which
// says nothing about who is signed in and so never drops the copy (Codex r5 on #437).
function signedInIdOf(body: string): string | null | undefined {
  try {
    const parsed = JSON.parse(body) as { user?: { id?: unknown } | null };
    if (typeof parsed !== "object" || parsed === null || !("user" in parsed))
      return undefined;
    if (parsed.user === null) return null;
    const id = parsed.user?.id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

// NOTE: fazer-ai/projects#649. The organizations /auth/me names, so the first visit to one this device
// never met knows its store before the answer is kept, rather than skip the copy (Codex r1 on #771).
function organizationsOf(body: string): { id: string; slug: string }[] {
  try {
    const parsed = JSON.parse(body) as {
      organization?: unknown;
      organizations?: unknown;
    };
    const named = [
      parsed.organization,
      ...(Array.isArray(parsed.organizations) ? parsed.organizations : []),
    ];
    return named.flatMap((item) => {
      if (typeof item !== "object" || item === null) return [];
      const { id, slug } = item as { id?: unknown; slug?: unknown };
      return typeof id === "string" && typeof slug === "string"
        ? [{ id, slug }]
        : [];
    });
  } catch {
    return [];
  }
}

export function isCacheable(method: string, path: string): boolean {
  return CACHEABLE.some(([m, pattern]) => m === method && pattern.test(path));
}

export interface CachedAnswer {
  status: number;
  contentType: string | null;
  body: string;
  savedAt: number;
  // NOTE: when the read it keeps was sent, by the wall clock every tab shares: a read another tab
  // sent later and kept first is not replaced by this one (Codex r25 on #437).
  sentAt?: number;
  // NOTE: the server refused this read for good: the mark stays in place of the answer so an older
  // read another tab sent does not bring the copy back (Codex r27 on #437).
  gone?: true;
  // NOTE: fazer-ai/projects#478. The confirmations of writes (`confirmedWrites`) the write queue
  // put into this copy when their replays answered: it is not behind those.
  carries?: string[];
  // NOTE: when the read the copy holds was sent, kept as it was when the queue rewrites the copy and
  // moves `sentAt` past the write it applies: a write confirmed before is still not in it (Codex r1
  // on #510).
  readAt?: number;
}

// NOTE: where the answers live; IndexedDB in the browser, a map in a test.
export interface AnswerStore {
  get(user: string, key: string): Promise<CachedAnswer | undefined>;
  put(user: string, key: string, value: CachedAnswer): Promise<void>;
  drop(user: string): Promise<void>;
  // NOTE: fazer-ai/projects#781. Whether the store is there, without making it. Rejects when it cannot
  // tell.
  exists?(user: string): Promise<boolean>;
  // NOTE: fazer-ai/projects#434. The write queue keeps one entry per write, so two tabs adding
  // writes never overwrite each other's (Codex r1 on #438).
  list?(user: string, prefix: string): Promise<[string, CachedAnswer][]>;
  remove?(user: string, key: string): Promise<void>;
  // NOTE: puts `value` unless the answer kept under `key` was read later (`sentAt`), in one
  // read-write transaction, so two writes that overlap cannot both pass the check (Codex r26 on
  // #437).
  putNewer?(user: string, key: string, value: CachedAnswer): Promise<boolean>;
  // NOTE: replaces the answer kept under `key` with what `change` makes of it (undefined leaves it),
  // reading and writing in one read-write transaction, so an answer kept meanwhile is the one
  // changed, never overwritten by an older one (Codex r48 on #438).
  rewrite?(
    user: string,
    key: string,
    change: (kept: CachedAnswer | undefined) => CachedAnswer | undefined,
  ): Promise<void>;
  // NOTE: removes the answers saved before `before`, which no read takes any more, so a long session's
  // searches and filters do not fill the quota (Codex r67 on #437). Keys under `#` are not answers
  // and stay.
  prune?(user: string, before: number): Promise<void>;
}

// NOTE: whether the answer kept was read later than the one to write; on a tie (two tabs within one
// millisecond) a refusal kept stands over an answer, so a task gone stays gone (Codex r34 on #437).
function keptIsNewer(
  kept: CachedAnswer | undefined,
  value: CachedAnswer,
): boolean {
  if (kept?.sentAt === undefined || value.sentAt === undefined) return false;
  if (kept.sentAt !== value.sentAt) return kept.sentAt > value.sentAt;
  return kept.gone === true && !value.gone;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb(user: string): Promise<IDBDatabase> {
  const open = indexedDB.open(`${DB_PREFIX}${user}`, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(STORE))
      open.result.createObjectStore(STORE);
  };
  // NOTE: an open queued behind a drop another connection blocks (a suspended tab) is given up past
  // `OPEN_WAIT_MS`, so a read falls back to its own failure instead of waiting for that tab; the
  // connection, if it opens later, is closed at once (Codex r52 on #437).
  return new Promise<IDBDatabase>((resolve, reject) => {
    let gaveUp = false;
    const timer = setTimeout(() => {
      gaveUp = true;
      reject(new Error("offline store did not open in time"));
    }, OPEN_WAIT_MS);
    request(open).then(
      (db) => {
        clearTimeout(timer);
        if (gaveUp) {
          db.close();
          return;
        }
        // NOTE: a drop asked for elsewhere closes this connection, so it is not what holds the drop
        // up (Codex r50 on #437).
        db.onversionchange = () => db.close();
        resolve(db);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export const OPEN_WAIT_MS = 3000;

// NOTE: how long a read of the store is waited for once the store is open.
export const READ_WAIT_MS = 3000;
let readWaitMs = READ_WAIT_MS;

export function setReadWaitForTests(ms: number | null): void {
  readWaitMs = ms ?? READ_WAIT_MS;
}

function withinWait<T>(work: Promise<T>, giveUp: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      giveUp();
      reject(new Error("offline store did not answer in time"));
    }, readWaitMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// NOTE: at most once an hour per person, after an answer is kept (Codex r67 on #437).
export const PRUNE_EVERY_MS = 60 * 60 * 1000;
const prunedAt = new Map<string, number>();

function prunedSometimes(target: AnswerStore, user: string): void {
  if (!target.prune) return;
  const now = Date.now();
  if (now - (prunedAt.get(user) ?? 0) < PRUNE_EVERY_MS) return;
  prunedAt.set(user, now);
  void target.prune(user, now - OFFLINE_MAX_AGE_MS).catch(() => undefined);
}

export function resetPruneForTests(): void {
  prunedAt.clear();
}

// NOTE: how long a drop is waited for: one another connection blocks (a suspended tab) goes on by
// itself once that lets go, and the logout and the sign-ins behind it do not wait for that (Codex
// r50 on #437).
export const DROP_WAIT_MS = 3000;

export const indexedDbStore: AnswerStore = {
  async exists(user) {
    const open = indexedDB.open(`${DB_PREFIX}${user}`);
    return new Promise<boolean>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("offline store did not open in time")),
        OPEN_WAIT_MS,
      );
      // NOTE: opening one that is not there would make it: the upgrade is undone, and it is not.
      let missing = false;
      open.onupgradeneeded = () => {
        missing = true;
        open.transaction?.abort();
      };
      open.onsuccess = () => {
        clearTimeout(timer);
        open.result.close();
        resolve(true);
      };
      open.onerror = (event) => {
        event.preventDefault();
        clearTimeout(timer);
        if (missing) resolve(false);
        else reject(open.error);
      };
    });
  },
  async get(user, key) {
    const db = await openDb(user);
    try {
      const tx = db.transaction(STORE);
      // NOTE: a read queued behind another tab's transaction (a suspended tab) is given up past
      // `READ_WAIT_MS`, as an open is: the reads that wait on it (the session's, at boot) go on to
      // their own failure (Codex r69 on #437).
      return (await withinWait(request(tx.objectStore(STORE).get(key)), () => {
        try {
          tx.abort();
        } catch {
          // NOTE: already finished.
        }
      })) as CachedAnswer | undefined;
    } finally {
      db.close();
    }
  },
  async put(user, key, value) {
    const db = await openDb(user);
    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(value, key);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        // NOTE: a commit can abort (a full quota) with no request error (Codex r8 on #437).
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
    } finally {
      db.close();
    }
  },
  async list(user, prefix) {
    const db = await openDb(user);
    try {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const tx = db.transaction(STORE);
      const os = tx.objectStore(STORE);
      // NOTE: bounded as a read is: the queue loads from a list, and the boot's reads wait on that
      // load (Codex r105 on #438).
      const [keys, values] = await withinWait(
        Promise.all([request(os.getAllKeys(range)), request(os.getAll(range))]),
        () => {
          try {
            tx.abort();
          } catch {
            // NOTE: already finished.
          }
        },
      );
      return keys.map(
        (key, i) =>
          [String(key), values[i] as CachedAnswer] as [string, CachedAnswer],
      );
    } finally {
      db.close();
    }
  },
  async remove(user, key) {
    const db = await openDb(user);
    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(key);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        // NOTE: an abort with no request error settles too, or the queue waits on it for good
        // (Codex r57 on #438).
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
    } finally {
      db.close();
    }
  },
  async putNewer(user, key, value) {
    const db = await openDb(user);
    try {
      const tx = db.transaction(STORE, "readwrite");
      const objects = tx.objectStore(STORE);
      let wrote = false;
      const read = objects.get(key);
      read.onsuccess = () => {
        if (keptIsNewer(read.result as CachedAnswer | undefined, value)) return;
        objects.put(value, key);
        wrote = true;
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
      return wrote;
    } finally {
      db.close();
    }
  },
  async rewrite(user, key, change) {
    const db = await openDb(user);
    try {
      const tx = db.transaction(STORE, "readwrite");
      const objects = tx.objectStore(STORE);
      const read = objects.get(key);
      read.onsuccess = () => {
        const next = change(read.result as CachedAnswer | undefined);
        if (next) objects.put(next, key);
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
    } finally {
      db.close();
    }
  },
  async prune(user, before) {
    const db = await openDb(user);
    try {
      const tx = db.transaction(STORE, "readwrite");
      const cursor = tx.objectStore(STORE).openCursor();
      cursor.onsuccess = () => {
        const at = cursor.result;
        if (!at) return;
        const kept = at.value as CachedAnswer | undefined;
        if (
          !String(at.key).startsWith("#") &&
          typeof kept?.savedAt === "number" &&
          kept.savedAt < before
        )
          at.delete();
        at.continue();
      };
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
      });
    } finally {
      db.close();
    }
  },
  async drop(user) {
    const deleting = indexedDB.deleteDatabase(`${DB_PREFIX}${user}`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, DROP_WAIT_MS);
      deleting.onsuccess = () => {
        clearTimeout(timer);
        resolve();
      };
      deleting.onerror = () => {
        clearTimeout(timer);
        reject(deleting.error);
      };
      deleting.onblocked = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  },
};

// NOTE: fazer-ai/projects#649. A person's answers and queued writes are kept per organization: the
// page's organization picks the store (`<user>` for organization 1, which is where every copy kept
// before the slugs already lives, `<user>~o<id>` for any other). A page whose organization's id is not
// known yet (a slug `/auth/me` never listed on this device) opens no store at all, and every read goes
// to the network, so one organization's copy is never served or written in another's. Dropping a
// person's store drops it in every organization this device knows.
export function organizationScope(user: string): string | null {
  const orgId = pageOrganizationId();
  if (orgId === null) return null;
  return orgId === DEFAULT_ORGANIZATION_ID ? user : `${user}~o${orgId}`;
}

// NOTE: fazer-ai/projects#781. Whose store a call means: a person, for the one of the page's
// organization, or a person in a named organization, for another one's, which the write queue sends
// from any page. Each names its own slots in memory too, so neither is taken for the other.
const OWNER_MARK = "~o";

export function organizationOwner(user: string, orgId: string): string {
  return `${user}${OWNER_MARK}${orgId}`;
}

export function isOtherOrganization(owner: string): boolean {
  return owner.includes(OWNER_MARK);
}

export function personOf(owner: string): string {
  return owner.split(OWNER_MARK, 1)[0] ?? owner;
}

function scopeOf(owner: string): string | null {
  if (!isOtherOrganization(owner)) return organizationScope(owner);
  const person = personOf(owner);
  return owner === organizationOwner(person, DEFAULT_ORGANIZATION_ID)
    ? person
    : owner;
}

function unknownOrganization(): never {
  throw new Error("offline store: this page's organization is not known");
}

// NOTE: a proxy, so a method is looked up on the inner store at each call: a store whose methods change
// after it was installed (a test's) is still the one called.
function scoped(inner: AnswerStore): AnswerStore {
  const at = (user: string): string => scopeOf(user) ?? unknownOrganization();
  const dropEverywhere = async (user: string) => {
    const scopes = [
      user,
      ...knownOrganizationIds()
        .filter((id) => id !== DEFAULT_ORGANIZATION_ID)
        .map((id) => `${user}~o${id}`),
    ];
    const results = await Promise.allSettled(
      scopes.map((scope) => inner.drop(scope)),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  };
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "drop") return dropEverywhere;
      const value: unknown = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      // NOTE: every method answers a promise, so a store this page may not open is a rejection,
      // which every caller already reads as "nothing kept".
      return (user: string, ...rest: unknown[]) => {
        let scope: string;
        try {
          scope = at(user);
        } catch (error) {
          return Promise.reject(error);
        }
        const run = () =>
          (value as (...args: unknown[]) => unknown).call(
            target,
            scope,
            ...rest,
          );
        // NOTE: fazer-ai/projects#781. Another organization's store is only used while it is there: one
        // dropped meanwhile (the person removed from it) is never made again from this page.
        if (!isOtherOrganization(user) || prop === "exists" || !target.exists)
          return run();
        return target.exists(scope).then((there) => {
          if (!there) throw new StoreNotThereError();
          return run();
        });
      };
    },
  });
}

// NOTE: the unscoped store, kept for the one drop that names a single organization's scope.
let innerStore: AnswerStore | null =
  typeof indexedDB === "undefined" ? null : indexedDbStore;
let store: AnswerStore | null = innerStore ? scoped(innerStore) : null;

export function setAnswerStoreForTests(next: AnswerStore | null) {
  innerStore = next;
  store = next ? scoped(next) : null;
}

// NOTE: set when naming the owner failed and the previous one could not be taken off either: this
// tab then keeps nothing and serves nothing, rather than file the new person's answers under the
// previous one (Codex r51 on #437).
let ownerUnknown = false;

function readUser(): string | null {
  if (ownerUnknown) return null;
  try {
    return localStorage.getItem(USER_KEY);
  } catch {
    return null;
  }
}

function writeUser(user: string | null) {
  try {
    if (user === null) localStorage.removeItem(USER_KEY);
    else localStorage.setItem(USER_KEY, user);
    ownerUnknown = false;
  } catch {
    // NOTE: no storage, no cache: every read goes to the network as before.
    try {
      localStorage.removeItem(USER_KEY);
    } catch {
      // NOTE: nothing more to try; `ownerUnknown` keeps this tab out of the store.
    }
    ownerUnknown = true;
  }
}

// NOTE: the person whose answers are kept. A different person signing in on this device drops the
// previous one's store first; nobody (signed out) drops it too.
// NOTE: fazer-ai/projects#434. Told whenever whose store it is changes (a sign-in as someone else,
// logout, a 401): the write queue lives in the same store and goes with it.
const identityListeners = new Set<() => void>();

// NOTE: bumped whenever whose store it is changes: an answer to a request sent under another
// generation is never written, so a read of the person who left cannot land in the next one's store
// (Codex r1 on #437).
let generation = 0;

export async function setOfflineUser(user: string | null): Promise<void> {
  const previous = readUser();
  if (previous === user) return;
  generation += 1;
  // NOTE: the new owner is published before the old store is dropped, so a logout or another switch
  // made while the drop runs is the one that stays (Codex r3 on #437).
  writeUser(user);
  for (const listener of identityListeners) listener();
  if (previous !== null) {
    for (const slot of readStamps.keys())
      if (slot.startsWith(`${previous} `)) readStamps.delete(slot);
    for (const slot of refusedAt.keys())
      if (slot.startsWith(`${previous} `)) refusedAt.delete(slot);
    // NOTE: and the writes the previous person saw confirmed (Codex r56 on #437).
    confirmedWrites.length = 0;
    await dropStore(previous);
  }
}

// NOTE: answers on their way to the store: a drop waits for them, so none recreates a dropped
// person's copy after it (Codex r26 on #437). Every drop bumps `generation` first, so a write not
// started yet skips.
const pendingWrites = new Set<Promise<void>>();

// NOTE: a refusal's mark is kept without holding the answer it came with: the mark in memory
// (`refusedAt`) already keeps the copy out, and a store write queued behind another tab's transaction
// (a suspended tab) must not keep a delete or a reread from its caller (Codex r70 on #437). A drop
// still waits for it.
function inBackground(write: Promise<unknown>): void {
  const settled = write.then(
    () => undefined,
    () => undefined,
  );
  pendingWrites.add(settled);
  void settled.finally(() => pendingWrites.delete(settled));
}

async function dropStore(user: string): Promise<void> {
  // NOTE: at most `DROP_WAIT_MS`: a write whose open waits behind a blocked drop does not hold the
  // logout, nor the lock behind it (Codex r51 on #437).
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...pendingWrites]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DROP_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  // NOTE: the same person signed back in meanwhile (another tab shares the owner) owns this store
  // again: its answers stay (Codex r46 on #437).
  if (readUser() === user) return;
  forgetSuspensionTracking(user);
  await store?.drop(user).catch(() => undefined);
}

// NOTE: Codex r34 on #895. The departing owner's sightings and suspension signal go with their store,
// so a shared browser keeps nothing of their organizations after they leave. A newer owner's stay.
function forgetSuspensionTracking(user: string): void {
  for (const announced of [...announcedOthers.keys()])
    if (announced.startsWith(`${user}~`)) announcedOthers.delete(announced);
  try {
    const prefix = `${ACTIVE_SEEN_PREFIX}${user}~`;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
    if (lastOrganizationOf(user) !== null)
      localStorage.removeItem(LAST_ORGANIZATION_KEY);
    const signal = localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL);
    if (signal && (JSON.parse(signal) as { user?: unknown }).user === user)
      localStorage.removeItem(ORGANIZATION_SUSPENDED_SIGNAL);
  } catch {
    // NOTE: storage refused or a malformed signal: nothing more to forget here.
  }
}

// NOTE: the lock every sign-in and logout holds, across tabs, while the session cookie changes; a
// queued write is sent holding it shared, so it goes under the session it was checked against
// (Codex r106 on #438).
export const SESSION_LOCK = "projects:logout";

// NOTE: a sign-in names the store before the signed-in screens mount, so their first answers are
// kept (Codex r2 on #437); the /auth/me reread that follows confirms it.
export function claimOfflineUser(user: string): void {
  const previous = readUser();
  if (previous === user) return;
  generation += 1;
  writeUser(user);
  for (const listener of identityListeners) listener();
  if (previous !== null) void dropStore(previous);
}

// NOTE: another tab signing out or in as someone else changes the shared owner without telling this
// one: the `storage` event does, and this tab's listeners hear it as their own change (Codex r2 on
// #438).
if (typeof window !== "undefined")
  window.addEventListener("storage", (event) => {
    if (event.key !== USER_KEY && event.key !== null) return;
    generation += 1;
    for (const listener of identityListeners) listener();
  });

export function onOfflineIdentity(listener: () => void): () => void {
  identityListeners.add(listener);
  return () => identityListeners.delete(listener);
}

export function identityListenersForTests(): number {
  return identityListeners.size;
}

// NOTE: fazer-ai/projects#649. Told when this page's organization, unknown to the device until the
// /auth/me answer named it (a slug it never saw, such as one just renamed), becomes known: its store
// opens only then, and the write queue has to read and replay it (Codex r19 on #771).
const organizationKnownListeners = new Set<() => void>();

export function onPageOrganizationKnown(listener: () => void): () => void {
  organizationKnownListeners.add(listener);
  return () => organizationKnownListeners.delete(listener);
}

export function offlineUser(): string | null {
  return readUser();
}

// NOTE: the last answer kept for a read, parsed, whatever its age: what the write queue builds the
// screen's copy of a change from.
export async function readCachedJson<T>(
  method: string,
  path: string,
  body = "",
  user: string | null = readUser(),
): Promise<T | null> {
  if (!store || user === null || readUser() !== personOf(user)) return null;
  const cached = await store
    .get(user, `${method} ${path} ${body}`)
    .catch(() => undefined);
  if (!cached) return null;
  try {
    return JSON.parse(keptBody(path, cached.body)) as T;
  } catch {
    return null;
  }
}

// NOTE: the write queue's entries, under keys no request can have (a request's key starts with its
// method). Each call names the person whose store it is, and a write rejects when it did not land:
// a write the queue acknowledges has to be on disk first (Codex r1 on #438).
// NOTE: and only once the page's organization is known (fazer-ai/projects#649): a write is not queued
// where it could not be read back.
export function canKeepQueue(): boolean {
  return !!store?.list && !!store.remove && organizationScope("probe") !== null;
}

export class StoreNotThereError extends Error {}

export async function listQueueEntries(
  user: string,
  prefix: string,
): Promise<[string, string][]> {
  if (!store?.list) return [];
  return (await store.list(user, prefix)).map(
    ([key, value]) => [key, value.body] as [string, string],
  );
}

export async function putQueueEntry(
  user: string,
  key: string,
  body: string,
): Promise<void> {
  if (!store) throw new Error("no offline store");
  await store.put(user, key, {
    status: 200,
    contentType: "application/json",
    body,
    savedAt: Date.now(),
  });
}

// NOTE: the kept answers of reads under a prefix, each rewritten by `update` (null leaves it), with
// its time kept: a task created offline goes into the lists kept here once its create replays, so
// they still show it offline before they are read again (Codex r20 on #438).
export async function updateKeptAnswers(
  user: string,
  prefixes: readonly string[],
  // NOTE: `keptSentAt`, when the read kept was sent: on a tie of versions, it says which is newer
  // (Codex r55 on #438).
  update: (read: OverlaidRead, json: unknown, keptSentAt?: number) => unknown,
  // NOTE: when the request whose answer the rewrite applies was sent: the answer rewritten is dated
  // no earlier, so a read another tab sent before it, answering late, does not put the old version
  // back through `keepNewer` (Codex r61 on #438). A read sent after it still replaces it.
  fenceAt?: number,
  // NOTE: the confirmation of the write whose answer the rewrite applies (fazer-ai/projects#478).
  carries?: string,
): Promise<void> {
  const target = store;
  if (!target?.list || readUser() !== personOf(user)) return;
  for (const prefix of prefixes)
    for (const [key] of await target.list(user, prefix)) {
      const [method = "", rest = ""] = key.split(/ (.*)/s);
      const [path = "", body = ""] = rest.split(/ (.*)/s);
      const url = new URL(path, "http://localhost");
      // NOTE: applied to the answer kept when the write runs, not to the one listed, so a read kept
      // in between is not put back to its older version (Codex r48 on #438).
      const change = (
        kept: CachedAnswer | undefined,
      ): CachedAnswer | undefined => {
        if (!kept || kept.gone || readUser() !== personOf(user))
          return undefined;
        let json: unknown;
        try {
          json = JSON.parse(kept.body);
        } catch {
          return undefined;
        }
        const next = update(
          { method, path: url.pathname, search: url.search, body },
          json,
          kept.sentAt,
        );
        if (next === null) return undefined;
        fenceReads(`${user} ${key}`, orderAt(fenceAt));
        return {
          ...kept,
          body: JSON.stringify(next),
          ...(fenceAt !== undefined && {
            sentAt: Math.max(kept.sentAt ?? kept.savedAt, fenceAt),
            readAt: kept.readAt ?? kept.sentAt ?? kept.savedAt,
          }),
          ...(carries !== undefined && {
            carries: [...(kept.carries ?? []), carries],
          }),
        };
      };
      if (target.rewrite) {
        await target.rewrite(user, key, change);
        continue;
      }
      const next = change(await target.get(user, key));
      if (next) await target.put(user, key, next);
    }
}

// NOTE: a task the server acknowledged to a replayed write, kept as its own read's copy (Codex r4
// on #438).
// NOTE: when the server last refused a read of `path` (a 404, a 403) for this person, kept or only
// in memory: an answer to a request sent before it is older than the refusal (Codex r61 on #438).
export async function refusedReadAt(
  user: string,
  path: string,
): Promise<number | undefined> {
  const key = `GET ${path} `;
  const kept = await store?.get(user, key).catch(() => undefined);
  if (kept?.gone) return kept.sentAt ?? kept.savedAt;
  return refusedAt.get(`${user} ${key}`);
}

export async function keepAnswer(
  user: string,
  path: string,
  json: unknown,
  // NOTE: told what is kept under that read (undefined for nothing), and false keeps it: checked in
  // the same transaction that writes, so a newer answer kept meanwhile is not overwritten (Codex
  // r49 on #438).
  over: (kept: unknown, keptSentAt?: number) => boolean = () => true,
  // NOTE: when the request this answers was sent: a refusal kept from a read sent at or after it is
  // newer and stays (the task deleted, or out of reach, since), and with no time any refusal stays
  // (Codex r52 on #438).
  sentAt?: number,
  // NOTE: the confirmation of the write this answers (fazer-ai/projects#478).
  carries?: string,
): Promise<void> {
  const target = store;
  if (!target || readUser() !== personOf(user)) return;
  const key = `GET ${path} `;
  const change = (kept: CachedAnswer | undefined): CachedAnswer | undefined => {
    if (readUser() !== personOf(user)) return undefined;
    const refused = kept?.gone
      ? (kept.sentAt ?? kept.savedAt)
      : refusedAt.get(`${user} ${key}`);
    if (refused !== undefined && (sentAt === undefined || refused >= sentAt))
      return undefined;
    let shown: unknown;
    if (kept && !kept.gone)
      try {
        shown = JSON.parse(kept.body);
      } catch {
        shown = undefined;
      }
    if (!over(shown, kept?.gone ? undefined : kept?.sentAt)) return undefined;
    fenceReads(`${user} ${key}`, orderAt(sentAt));
    const at = Date.now();
    // NOTE: dated when its request went, not now: a read sent after it, answering later, is the
    // newer and replaces it, in this tab and in another (Codex r62 on #438).
    return {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(json),
      savedAt: at,
      sentAt: sentAt ?? at,
      ...(carries !== undefined && { carries: [carries] }),
    };
  };
  if (target.rewrite) {
    await target.rewrite(user, key, change);
    return;
  }
  const next = change(await target.get(user, key));
  if (next) await target.put(user, key, next);
}

export async function removeQueueEntry(
  user: string,
  key: string,
): Promise<void> {
  if (!store?.remove) throw new Error("no offline store");
  await store.remove(user, key);
}

// NOTE: how the write queue shows what waits on what is read: applied to every kept read's answer,
// from the network or from the copy, never to what is stored.
export interface OverlaidRead {
  method: string;
  path: string;
  search: string;
  body: string;
  // NOTE: tasks deleted or refused since this copy was read, which a copy read before a write this
  // tab saw confirmed still holds (Codex r92 on #438).
  gone?: readonly string[];
}

// NOTE: the tasks whose own read was refused (deleted here, or no longer visible) after `at`.
function goneSince(user: string, at: number): string[] {
  const out: string[] = [];
  const prefix = `${user} GET /api/v1/tasks/`;
  for (const [slot, when] of refusedAt) {
    if (when <= at || !slot.startsWith(prefix)) continue;
    const id = /^(\d+) $/.exec(slot.slice(prefix.length))?.[1];
    if (id) out.push(id);
  }
  return out;
}
type AnswerOverlay = (read: OverlaidRead, json: unknown) => unknown;
let answerOverlay: AnswerOverlay | null = null;

export function setAnswerOverlay(next: AnswerOverlay | null) {
  answerOverlay = next;
}

// NOTE: a read the write queue answers itself, or sends elsewhere: a task created offline has no id
// the server knows until its create replays (Codex r1 on #438).
export type LocalRoute = (
  read: OverlaidRead,
) => Promise<{ path: string } | { status: number; json: unknown } | null>;
let localRoute: LocalRoute | null = null;

export function setLocalRoute(next: LocalRoute | null) {
  localRoute = next;
}

// NOTE: a read that reached nobody and has no copy, answered by the write queue when it knows the
// answer: the thread of a task that had no comments until one was written offline (Codex r8 on
// #438).
type OfflineFallback = (read: OverlaidRead) => unknown;
let offlineFallback: OfflineFallback | null = null;

export function setOfflineFallback(next: OfflineFallback | null) {
  offlineFallback = next;
}

function rerouted(input: RequestInfo | URL, path: string): RequestInfo | URL {
  if (input instanceof Request) {
    const url = new URL(input.url);
    url.pathname = path;
    return new Request(url, input);
  }
  const text = String(input);
  const url = new URL(text, "http://localhost");
  url.pathname = path;
  return /^[a-z]+:/i.test(text)
    ? url.toString()
    : `${url.pathname}${url.search}`;
}

function overlaid(read: OverlaidRead, answer: string): string | null {
  if (!answerOverlay) return null;
  let json: unknown;
  try {
    json = JSON.parse(answer);
  } catch {
    return null;
  }
  const next = answerOverlay(read, json);
  if (next === json) return null;
  // NOTE: an overlay copies what it walks, so a copy is not a change: only an answer whose content
  // the queue changed counts as changed (Codex r51 on #438).
  const text = JSON.stringify(next);
  return text === JSON.stringify(json) ? null : text;
}

// NOTE: fazer-ai/projects#781. For a request that goes past `offlineCaching`: its 401 drops the copy all
// the same, while whoever it was sent for is still the one signed in.
export async function droppingOnSignOut(
  send: () => Promise<Response>,
): Promise<Response> {
  const sentUnder = generation;
  const sentFor = readUser();
  const response = await send();
  if (
    response.status === 401 &&
    generation === sentUnder &&
    readUser() === sentFor
  )
    await clearOfflineData();
  return response;
}

export async function clearOfflineData(): Promise<void> {
  generation += 1;
  const user = readUser();
  writeUser(null);
  resetServed();
  readStamps.clear();
  refusedAt.clear();
  confirmedWrites.length = 0;
  if (user !== null) await dropStore(user);
  for (const listener of identityListeners) listener();
}

// NOTE: fazer-ai/projects#887 (Codex r13 on #895). No read in flight is written to the store any more,
// and nothing is dropped: another tab announced this page's organization suspended and dropped the
// shared store, and a read sent before that must not write a pre-suspension answer back into it while
// this tab waits for a live reread to confirm the suspension.
export function fenceOfflineWrites(): void {
  generation += 1;
  resetServed();
  // NOTE: the queue's identity moves too, so an enqueue or a replay in flight finds itself gone and
  // writes nothing back (Codex r15 on #895).
  for (const listener of identityListeners) listener();
}

// NOTE: fazer-ai/projects#649. The person lost this page's organization (removed from it) but not
// the session: only this organization's answers and queued writes go, the other organizations' copies
// and the signed-in owner stay (Codex r1 on #771).
// NOTE: `stillOwed`, when given, is asked again after the wait for the writes in flight, right before
// the store goes: false keeps it (Codex r33 on #895).
export async function clearOrganizationOfflineData(
  stillOwed?: () => boolean,
): Promise<void> {
  const user = readUser();
  const scope = user === null ? null : organizationScope(user);
  generation += 1;
  resetServed();
  readStamps.clear();
  refusedAt.clear();
  confirmedWrites.length = 0;
  // NOTE: the queue's identity moves before the drop, so a replay waiting on its answer finds itself
  // gone and does not write the removed organization's write back; and again after, so the queue
  // reloads from the emptied store (Codex r3 on #771).
  for (const listener of identityListeners) listener();
  if (scope === null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...pendingWrites]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, DROP_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (stillOwed && !stillOwed()) {
    for (const listener of identityListeners) listener();
    return;
  }
  await innerStore?.drop(scope).catch(() => undefined);
  for (const listener of identityListeners) listener();
}

// NOTE: fazer-ai/projects#887. Another organization of the person's was suspended (the membership
// list says so): its answers and queued writes go, so the page opened at it offline never boots from a
// copy kept before the suspension (Codex r1 on #895). The page's own organization is left to
// `clearOrganizationOfflineData`, which also moves the queue's identity.
// NOTE: Codex r4 on #895. The other tabs of this person are told, through this key's `storage` event,
// which organization was found suspended: a tab open at it drops its own copy itself, after its reads in
// flight settle (`clearOrganizationOfflineData`), and draws the notice, so none of its reads lands in the
// store dropped here.
export const ORGANIZATION_SUSPENDED_SIGNAL = "@app:organization-suspended";

// NOTE: tells the person's other tabs; the page's own organization too, so a second tab open at it does
// not keep writing to its store until its own answer comes back (Codex r5 on #895).
export function announceOrganizationSuspended(orgId: string): void {
  const user = readUser();
  if (user === null) return;
  try {
    localStorage.setItem(
      ORGANIZATION_SUSPENDED_SIGNAL,
      JSON.stringify({ user, orgId, at: Date.now() }),
    );
  } catch {
    // NOTE: storage refused (a private window): the tab open at it learns from its own next answer.
  }
}

// NOTE: fazer-ai/projects#776. The organization the person was in last on this device, where an address
// with no slug (the installed app's) opens with no connection. The server keeps its own
// (`lastOrganizationId`), which a copy only knows as of when it was read.
const LAST_ORGANIZATION_KEY = "@app:last-organization";

export function rememberLastOrganization(user: string, orgId: string): void {
  try {
    localStorage.setItem(
      LAST_ORGANIZATION_KEY,
      JSON.stringify({ user, orgId }),
    );
  } catch {
    // NOTE: storage refused (a private window): such an address opens organization 1's copy.
  }
}

function lastOrganizationOf(user: string): string | null {
  try {
    const kept = JSON.parse(
      localStorage.getItem(LAST_ORGANIZATION_KEY) ?? "null",
    ) as { user?: unknown; orgId?: unknown } | null;
    return kept?.user === user && typeof kept.orgId === "string"
      ? kept.orgId
      : null;
  } catch {
    return null;
  }
}

// NOTE: fazer-ai/projects#776. The session as that organization's copy has it, for a page with no slug,
// naming it as the last one: the page then goes to its address, as it does online.
async function sessionOfLastOrganization(
  target: AnswerStore,
  user: string,
  key: string,
): Promise<CachedAnswer | undefined> {
  if (pageOrganizationSlug() !== null) return undefined;
  const orgId = lastOrganizationOf(user);
  if (orgId === null) return undefined;
  const kept = await target
    .get(organizationOwner(user, orgId), key)
    .catch(() => undefined);
  if (!kept || kept.gone) return undefined;
  try {
    const body = JSON.stringify({
      ...(JSON.parse(kept.body) as object),
      lastOrganizationId: orgId,
    });
    return { ...kept, body };
  } catch {
    return undefined;
  }
}

// NOTE: Codex r29 on #895. When a live read of the session last saw each of the person's organizations
// active, by the time that read was sent, shared by the person's tabs. A suspension read sent before it
// is older than that sighting (a reactivation landed in between, and another tab may already have
// queued writes there since), so it drops nothing: the next read decides.
const ACTIVE_SEEN_PREFIX = "@app:organization-active-seen:";

export function noteOrganizationActive(orgId: string, sentAt: number): void {
  const user = readUser();
  if (user === null) return;
  announcedOthers.delete(`${user}~${orgId}`);
  const key = `${ACTIVE_SEEN_PREFIX}${user}~${orgId}`;
  try {
    const before = Number(localStorage.getItem(key) ?? 0);
    if (!(before >= sentAt)) localStorage.setItem(key, String(sentAt));
  } catch {
    // NOTE: storage refused (a private window): no sighting is kept, and a suspension read drops as
    // before.
  }
}

export function organizationSeenActiveAfter(
  orgId: string,
  sentAt: number,
): boolean {
  const user = readUser();
  if (user === null) return false;
  try {
    return (
      Number(localStorage.getItem(`${ACTIVE_SEEN_PREFIX}${user}~${orgId}`)) >
      sentAt
    );
  } catch {
    return false;
  }
}

// NOTE: Codex r34 on #895. The other organizations this tab already announced suspended, each with the
// shared sighting of it active it saw then, so a reread that lists the same suspension again (one woken
// by a tab at another suspended organization) does not announce it again and wake that tab in turn.
// A newer sighting, in any tab, means a reactivation came between: the next suspension is announced.
// Only the announcement is held back, never the drop (Codex r35 on #895).
const announcedOthers = new Map<string, string | null>();

function activeSighting(user: string, orgId: string): string | null {
  try {
    return localStorage.getItem(`${ACTIVE_SEEN_PREFIX}${user}~${orgId}`);
  } catch {
    return null;
  }
}

export async function clearOtherOrganizationOfflineData(
  orgId: string,
): Promise<void> {
  const user = readUser();
  if (user === null || orgId === pageOrganizationId()) return;
  const announced = `${user}~${orgId}`;
  const sighting = activeSighting(user, orgId);
  if (
    !announcedOthers.has(announced) ||
    announcedOthers.get(announced) !== sighting
  ) {
    announcedOthers.set(announced, sighting);
    announceOrganizationSuspended(orgId);
  }
  const scope = orgId === DEFAULT_ORGANIZATION_ID ? user : `${user}~o${orgId}`;
  await innerStore?.drop(scope).catch(() => undefined);
}

// NOTE: the oldest copy shown since the connection went, for the banner; cleared once a request
// gets an answer again.
let servedSince: number | null = null;
const listeners = new Set<() => void>();
function notify() {
  for (const listener of listeners) listener();
}
function noteServed(savedAt: number) {
  if (servedSince === null || savedAt < servedSince) {
    servedSince = savedAt;
    notify();
  }
}
function resetServed() {
  if (servedSince !== null) {
    servedSince = null;
    notify();
  }
}

export function useOfflineDataSince(): number | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => servedSince,
    () => null,
  );
}

function describe(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(
    input instanceof Request ? input.url : String(input),
    "http://localhost",
  );
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  const body = typeof init?.body === "string" ? init.body : "";
  // NOTE: an id is one number however it is written: `/t/0012` reads, keeps and loses the same copy
  // as `/t/12` (Codex r35 on #437).
  const path = url.pathname.replace(/\/0+(?=\d)/g, "/");
  return {
    method,
    path,
    search: url.search,
    read: { method, path, search: url.search, body },
    key: `${method} ${path}${url.search} ${body}`,
  };
}

// NOTE: a part of a task the panel never read, because the task counted none of it (it skips the
// read on a zero), has no copy: offline, the task's own copy saying zero answers it as an empty
// page, so the section shows empty as it did online instead of an error. A copy of the part itself
// is always used first (Codex r9 on #437).
const PART_COUNTS: Record<string, string> = {
  comments: "commentsCount",
  attachments: "attachmentsCount",
  completions: "completionsCount",
};

async function keepNewer(
  target: AnswerStore,
  user: string,
  key: string,
  answer: CachedAnswer,
): Promise<boolean> {
  if (target.putNewer) return target.putNewer(user, key, answer);
  const kept = await target.get(user, key).catch(() => undefined);
  if (keptIsNewer(kept, answer)) return false;
  await target.put(user, key, answer);
  return true;
}

// NOTE: a task's links come with the task itself (`links`): a panel whose Links tab was never opened
// online still shows them offline, from the task's own copy (fazer-ai/projects#433, the verifier on
// #437).
async function inferredLinks(
  user: string,
  path: string,
): Promise<CachedAnswer | undefined> {
  const match = /^\/api\/v1\/tasks\/(\d+)\/links$/.exec(path);
  if (!match || !store) return undefined;
  const key = `GET /api/v1/tasks/${match[1]} `;
  const task = await store.get(user, key).catch(() => undefined);
  if (task?.status !== 200 || task.gone || refusedSince(`${user} ${key}`, task))
    return undefined;
  let links: unknown;
  try {
    links = (JSON.parse(task.body) as { links?: unknown }).links;
  } catch {
    return undefined;
  }
  if (!Array.isArray(links)) return undefined;
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ data: links }),
    savedAt: task.savedAt,
    sentAt: task.sentAt,
  };
}

async function inferredEmpty(
  user: string,
  path: string,
  search: string,
): Promise<CachedAnswer | undefined> {
  const match =
    /^\/api\/v1\/tasks\/(\d+)\/(comments|attachments|completions)$/.exec(path);
  const field = match?.[2] ? PART_COUNTS[match[2]] : undefined;
  if (!match || !field || !store) return undefined;
  const query = new URLSearchParams(search);
  if (Number(query.get("offset") ?? 0) !== 0) return undefined;
  const task = await store
    .get(user, `GET /api/v1/tasks/${match[1]} `)
    .catch(() => undefined);
  if (
    task?.status !== 200 ||
    task.gone ||
    refusedSince(`${user} GET /api/v1/tasks/${match[1]} `, task)
  )
    return undefined;
  let count: unknown;
  try {
    count = (JSON.parse(task.body) as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
  if (count !== 0) return undefined;
  const limit = Number(query.get("limit") ?? 200) || 200;
  return {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ data: [], total: 0, offset: 0, limit }),
    savedAt: task.savedAt,
  };
}

// NOTE: the order reads of one key were sent in: an answer is written only when no read of that key
// sent after it was written already, so an older answer that arrives last never replaces a newer
// one (Codex r4 on #437).
let sentSeq = 0;
// NOTE: when this tab saw writes confirmed, by the wall clock the copies' `sentAt` uses; one older
// than a copy can be is no longer kept.
const confirmedWrites: { at: number; id: string }[] = [];
// NOTE: fazer-ai/projects#478. Which confirmation a response was, for the write queue to say a copy
// it rewrites with that answer carries it. Its own id, not its time: two writes confirmed in the
// same millisecond are two (Codex r1 on #510), and another tab's are never this tab's.
const confirmedBy = new WeakMap<Response, string>();
// NOTE: `getRandomValues`, not `randomUUID`, which a page served over plain http outside localhost
// does not have (Codex r2 on #510).
const confirmationTab = Array.from(
  crypto.getRandomValues(new Uint8Array(8)),
  (byte) => byte.toString(16).padStart(2, "0"),
).join("");
let confirmationSeq = 0;

export function writeConfirmation(response: Response): string | undefined {
  return confirmedBy.get(response);
}

function confirmWrite(response: Response) {
  const at = Date.now();
  while (
    confirmedWrites.length > 0 &&
    (confirmedWrites[0]?.at ?? 0) < at - OFFLINE_MAX_AGE_MS
  )
    confirmedWrites.shift();
  confirmationSeq += 1;
  const id = `${confirmationTab}:${confirmationSeq}`;
  confirmedWrites.push({ at, id });
  confirmedBy.set(response, id);
}
const writtenSeq = new Map<string, number>();

// NOTE: a write the queue makes to a kept answer is newer than every read of that key already sent:
// one that answers after it does not put the version from before the replay back (Codex r27 on
// #438).
// NOTE: given `upTo`, only the reads sent up to that point: one sent after the request whose answer
// is written went is newer, and still lands (Codex r62 on #438).
function fenceReads(slot: string, upTo?: number) {
  if (upTo === undefined) {
    sentSeq += 1;
    writtenSeq.set(slot, sentSeq);
    return;
  }
  writtenSeq.set(slot, Math.max(writtenSeq.get(slot) ?? 0, upTo));
}

// NOTE: the reads this tab sent, by when they went (the wall clock the copies use): what a request
// sent at a given time fences is the reads sent up to then.
const sentLog: [at: number, seq: number][] = [];

function orderAt(at: number | undefined): number | undefined {
  if (at === undefined) return undefined;
  let seq = 0;
  for (const [sentAt, s] of sentLog) if (sentAt <= at) seq = s;
  return seq;
}

// NOTE: wraps the fetcher Eden uses (outermost, so connectivity still sees the failure first).
export function offlineCaching(inner: typeof fetch): typeof fetch {
  return Object.assign(
    async (original: RequestInfo | URL, init?: RequestInit) => {
      let input = original;
      const routed = localRoute
        ? await localRoute(describe(input, init).read)
        : null;
      if (routed && "json" in routed) {
        const first = describe(input, init).read;
        const shown = overlaid(first, JSON.stringify(routed.json));
        return new Response(shown ?? JSON.stringify(routed.json), {
          status: routed.status,
          headers: { "content-type": "application/json" },
        });
      }
      if (routed) input = rerouted(input, routed.path);
      const { method, path, search, key, read } = describe(input, init);
      const cacheable = isCacheable(method, path);
      const sentUnder = generation;
      // NOTE: and for whom: localStorage is shared by every tab, so another tab switching person
      // changes the owner without bumping this tab's generation (Codex r2 on #437).
      const sentFor = readUser();
      sentSeq += 1;
      const seq = sentSeq;
      const sentOnClock = clockNow();
      const sentAtWall = Date.now();
      sentLog.push([sentAtWall, seq]);
      if (sentLog.length > 2000) sentLog.splice(0, sentLog.length - 1000);
      const stillTheSame = () =>
        generation === sentUnder && readUser() === sentFor;
      let response: Response;
      try {
        response = await inner(input, init);
      } catch (error) {
        // NOTE: the copy is the one of whom the request was sent for, and only while that is still
        // who is signed in, before and after the lookup (Codex r3 on #437).
        if (
          (screensServed === 0 && SCREEN_READS.some((re) => re.test(path))) ||
          init?.signal?.aborted ||
          sentFor === null ||
          !stillTheSame()
        )
          throw error;
        // NOTE: a read with no copy (one never kept, like a project's thread, or none saved) may
        // still be one the write queue knows the answer to (Codex r9 on #438).
        const fallback = () => {
          const known = offlineFallback?.(read);
          if (known === undefined) throw error;
          const text = JSON.stringify(known);
          return new Response(overlaid(read, text) ?? text, {
            status: 200,
            headers: {
              "content-type": "application/json",
              [OFFLINE_CACHED_HEADER]: new Date().toISOString(),
              [OFFLINE_PARTIAL_HEADER]: "1",
            },
          });
        };
        if (!cacheable || !store) return fallback();
        // NOTE: a kept answer past its age is no answer: a part it held may still be told empty by
        // a fresh count (Codex r19 on #437).
        const fresh = (answer: CachedAnswer | undefined) =>
          answer &&
          !answer.gone &&
          Date.now() - answer.savedAt <= OFFLINE_MAX_AGE_MS
            ? answer
            : undefined;
        // NOTE: a refusal kept for this very read answers nothing, not an empty page inferred from
        // the task (Codex r28 on #437).
        const last =
          path === AUTH_ME_PATH
            ? fresh(await sessionOfLastOrganization(store, sentFor, key))
            : undefined;
        const own =
          last ?? (await store.get(sentFor, key).catch(() => undefined));
        // NOTE: a refusal kept only in memory, of a read never kept, stops the inference too (Codex
        // r55 on #437).
        const slot = `${sentFor} ${key}`;
        const cached =
          own?.gone ||
          refusedSince(slot, own) ||
          (own === undefined && refusedAt.has(slot))
            ? undefined
            : (fresh(own) ??
              fresh(await inferredEmpty(sentFor, path, search)) ??
              fresh(await inferredLinks(sentFor, path)));
        if (!stillTheSame()) throw error;
        if (!cached) return fallback();
        // NOTE: fazer-ai/projects#1251. Redacted on the way out as well: a copy written by an older
        // bundle (a tab left open across an update) kept a bug report notice whole.
        const body = keptBody(path, cached.body);
        noteServed(cached.savedAt);
        const kept = readStamps.get(`${sentFor} ${key}`);
        const stamp = kept?.savedAt === cached.savedAt ? kept.stamp : undefined;
        const readAt = cached.readAt ?? cached.sentAt ?? cached.savedAt;
        const before = confirmedWrites.some(
          ({ at, id }) => at >= readAt && !cached.carries?.includes(id),
        );
        const shown = overlaid(
          before
            ? {
                ...read,
                gone: goneSince(sentFor, cached.sentAt ?? cached.savedAt),
              }
            : read,
          body,
        );
        // NOTE: a copy the write queue changed carries what is waiting to be sent, newer than what
        // the screen holds: it goes on screen even when read before a write this tab saw confirmed
        // (Codex r50 on #438). A task row still shows that write through its snapshot (TaskRow).
        const behind = shown === null && before;
        return new Response(shown ?? body, {
          status: cached.status,
          headers: {
            ...(cached.contentType && { "content-type": cached.contentType }),
            [OFFLINE_CACHED_HEADER]: new Date(cached.savedAt).toISOString(),
            ...(stamp !== undefined && {
              [OFFLINE_READ_STAMP_HEADER]: String(stamp),
            }),
            ...(behind && { [OFFLINE_BEHIND_WRITE_HEADER]: "1" }),
          },
        });
      }
      resetServed();
      if (
        response.ok &&
        method !== "GET" &&
        method !== "HEAD" &&
        !cacheable &&
        path.startsWith("/api/v1/")
      )
        confirmWrite(response);
      // NOTE: only while whoever it was sent for is still the one signed in: a late 401 of a
      // session another tab already replaced does not drop the new person's copy (Codex r9 on #437).
      if (response.status === 401) {
        if (stillTheSame()) await clearOfflineData();
        return response;
      }
      // NOTE: a task deleted here leaves the same mark on its kept read, so a URL opened again offline
      // does not show it before a read sees it gone (Codex r30 on #437).
      if (
        method === "DELETE" &&
        /^\/api\/v1\/tasks\/\d+$/.test(path) &&
        response.ok &&
        store &&
        sentFor !== null &&
        stillTheSame()
      ) {
        // NOTE: as of when the delete was answered: a read sent while it ran may have found the task
        // still there, and the mark stands over it too (Codex r31 on #437).
        const read = `GET ${path} `;
        const slot = `${sentFor} ${read}`;
        writtenSeq.set(slot, Math.max(writtenSeq.get(slot) ?? 0, sentSeq));
        readStamps.delete(slot);
        const at = Date.now();
        refusedAt.set(slot, at);
        inBackground(
          keepNewer(store, sentFor, read, {
            status: 404,
            contentType: null,
            body: "",
            savedAt: at,
            sentAt: at,
            gone: true,
          }),
        );
        return response;
      }
      // NOTE: a read the server now refuses for good (the task deleted, or no longer visible) loses its
      // copy, so a later failure never shows it again (Codex r5 on #437).
      if (
        cacheable &&
        (response.status === 403 ||
          response.status === 404 ||
          response.status === 410) &&
        store &&
        sentFor !== null &&
        stillTheSame()
      ) {
        // NOTE: only when no read of it sent later was written already (Codex r6 on #437), and in
        // place of the copy, through the same compare-and-put, so no tab writes back a read sent
        // before it (Codex r27 on #437).
        const slot = `${sentFor} ${key}`;
        if ((writtenSeq.get(slot) ?? 0) < seq) {
          writtenSeq.set(slot, seq);
          readStamps.delete(slot);
          refusedAt.set(slot, Math.max(refusedAt.get(slot) ?? 0, sentAtWall));
          inBackground(
            keepNewer(store, sentFor, key, {
              status: response.status,
              contentType: null,
              body: "",
              savedAt: Date.now(),
              sentAt: sentAtWall,
              gone: true,
            }),
          );
        }
        return response;
      }
      // NOTE: a read never kept (a project's thread) still shows the writes waiting on it while
      // the connection works but the queue has not sent them yet (Codex r16 on #438).
      if (
        !cacheable &&
        response.ok &&
        method === "GET" &&
        OVERLAID_UNKEPT.some((pattern) => pattern.test(path))
      ) {
        const text = await response
          .clone()
          .text()
          .catch(() => null);
        const shown = text === null ? null : overlaid(read, text);
        return shown === null
          ? response
          : new Response(shown, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
      }
      if (!cacheable || !response.ok || !store || !stillTheSame())
        return response;
      const body = await response
        .clone()
        .text()
        .catch(() => null);
      // NOTE: checked again once the body is in: a logout or a switch while it was read lands here.
      if (body === null || !stillTheSame()) return response;
      // NOTE: the boot's own answer says whose store this is: someone else signed in drops the
      // previous person's, and nobody signed in drops it all.
      if (path === AUTH_ME_PATH) {
        const signedIn = signedInIdOf(body);
        if (signedIn === undefined) return response;
        if (signedIn === null) {
          await clearOfflineData();
          return response;
        }
        await setOfflineUser(signedIn);
        if (readUser() !== signedIn) return response;
        const unknownBefore = pageOrganizationId() === null;
        rememberOrganizations(organizationsOf(body));
        if (unknownBefore && pageOrganizationId() !== null)
          for (const listener of organizationKnownListeners) listener();
      } else if (sentFor === null || !readableAnswer(body)) return response;
      const user = path === AUTH_ME_PATH ? readUser() : sentFor;
      const slot = `${user} ${key}`;
      if (user !== null && (writtenSeq.get(slot) ?? 0) < seq) {
        writtenSeq.set(slot, seq);
        const savedAt = Date.now();
        const stampOf = { savedAt, stamp: sentOnClock };
        readStamps.set(slot, stampOf);
        const answer: CachedAnswer = {
          status: response.status,
          contentType: response.headers.get("content-type"),
          body: keptBody(path, body),
          savedAt,
          sentAt: sentAtWall,
        };
        const target = store;
        const write = (async () => {
          // NOTE: a logout or a switch while the body was read leaves this person's copy alone;
          // one that comes after waits for this write before dropping it (Codex r26 on #437).
          if (path === AUTH_ME_PATH ? readUser() !== user : !stillTheSame())
            return;
          const wrote = await keepNewer(target, user, key, answer);
          if (wrote) prunedSometimes(target, user);
          // NOTE: an answer read after the refusal kept here is the copy again.
          if (wrote && (refusedAt.get(slot) ?? 0) < sentAtWall)
            refusedAt.delete(slot);
          // NOTE: only this write's own stamp: a newer read may have laid its own since (Codex r34
          // on #437).
          if (!wrote && readStamps.get(slot) === stampOf)
            readStamps.delete(slot);
        })().catch(() => undefined);
        pendingWrites.add(write);
        void write.finally(() => pendingWrites.delete(write));
      }
      const shown = overlaid(read, body);
      if (shown === null) return response;
      return new Response(shown, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
}

export function keptReadStampsForTests(): number {
  return readStamps.size;
}
