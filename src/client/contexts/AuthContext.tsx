import { Loader2 } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { BrandLockup } from "@/client/components/BrandLockup";
import { ConnectionErrorScreen } from "@/client/components/ConnectionErrorScreen";
import { resetAdminBugReportSummary } from "@/client/lib/adminBugReportSummary";
import { resetAdminPendingUsers } from "@/client/lib/adminPendingUsers";
import { api } from "@/client/lib/api";
import { applyUserUpdate } from "@/client/lib/applyUserUpdate";
import {
  type BootAnswer,
  isAuthState,
  resolveWithRetries,
  retryAfterMs,
} from "@/client/lib/bootRetry";
import { clearOrganizationDraft } from "@/client/lib/bugReportDraftStore";
import { clearConfirmedTasks } from "@/client/lib/confirmedTasks";
import { PROBE_INTERVAL_MS } from "@/client/lib/connectivity";
import {
  setErrorReportingUser,
  startErrorReporting,
} from "@/client/lib/errorReporting";
import { resetMyBugReportUpdates } from "@/client/lib/myBugReportUpdates";
import { clearNudgeHolds } from "@/client/lib/nudgeHolds";
import {
  announceOrganizationSuspended,
  claimOfflineUser,
  clearOfflineData,
  clearOrganizationOfflineData,
  clearOtherOrganizationOfflineData,
  fenceOfflineWrites,
  noteOrganizationActive,
  OFFLINE_CACHED_HEADER,
  ORGANIZATION_SUSPENDED_SIGNAL,
  offlineUser,
  organizationSeenActiveAfter,
  SESSION_LOCK,
} from "@/client/lib/offlineCache";
import {
  forgetPageOrganization,
  pageOrganizationId,
  rememberOrganizations,
} from "@/client/lib/pageOrganization";
import { resetPasskeyOffer } from "@/client/lib/passkeyOffer";
import { clearPostedComments } from "@/client/lib/postedComments";
import {
  dropBrowserPushSubscriptionForLogout,
  forgetBrowserPushOnServer,
  noteBrowserPushEndpoint,
} from "@/client/lib/push";
import { clearTaskSnapshots } from "@/client/lib/taskMutations";
import { resetUpdateStatus } from "@/client/lib/updateStatus";
import type { ForgeDirectory } from "@/shared/forge-files";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";
import type { ReferenceOrganization } from "@/shared/references";

export interface User {
  id: string;
  // NOTE: null for an AGENT principal; a browser session is always a human, so the SPA only ever
  // sees a string here, but the API type is shared with the agent surface.
  email: string | null;
  name: string | null;
  role: string;
  // NOTE: the person's picture, or null for initials (fazer-ai/projects#208).
  avatarUrl: string | null;
}

export interface GoogleAuthProvider {
  clientId: string;
  // NOTE: which Google client the sign-in screens load (fazer-ai/projects#239): `code` when the
  // server holds a client secret, the ID-token button otherwise.
  flow: "code" | "id_token";
}

export interface SignInMethods {
  password: boolean;
  google: boolean;
  // NOTE: fazer-ai/projects#633. Whether two-step verification is on, which the passkey form reads
  // to ask for a code next to the password.
  twoFactor: boolean;
}

export interface AuthProviders {
  google?: GoogleAuthProvider;
}

export type OrganizationRole = "owner" | "admin" | "member";

const ORGANIZATION_ROLES: readonly string[] = ["owner", "admin", "member"];

function organizationRoleOf(
  organization: { role?: string | null } | null | undefined,
): OrganizationRole | null {
  const role = organization?.role;
  return typeof role === "string" && ORGANIZATION_ROLES.includes(role)
    ? (role as OrganizationRole)
    : null;
}

// NOTE: fazer-ai/projects#647 (S4c). The organization the session acts in, by id and slug: what a
// pasted address of the app is matched against (`appReferenceOf`). Null when signed out or until
// the `/auth/me` answer lands.
function organizationOf(
  organization: { id?: unknown; slug?: unknown } | null | undefined,
): ReferenceOrganization | null {
  const id = organization?.id;
  const slug = organization?.slug;
  if (typeof id !== "string" || typeof slug !== "string") return null;
  return { id, slug };
}

export type OrganizationsLoad = "loading" | "loaded" | "failed";

// NOTE: fazer-ai/projects#649. An organization the signed-in person is in, for the switcher and for
// leaving an address with no slug.
export interface MemberOrganization {
  id: string;
  slug: string;
  name: string;
  role: OrganizationRole;
  // NOTE: fazer-ai/projects#887. Suspended by the instance operator: the switcher marks it.
  suspended: boolean;
}

function memberOrganizationsOf(list: unknown): MemberOrganization[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const role = organizationRoleOf(item);
    return item &&
      typeof item.id === "string" &&
      typeof item.slug === "string" &&
      typeof item.name === "string" &&
      role
      ? [
          {
            id: item.id,
            slug: item.slug,
            name: item.name,
            role,
            suspended: item.suspended === true,
          },
        ]
      : [];
  });
}

function legacyOrganizationOf(organization: unknown): MemberOrganization[] {
  if (!organization || typeof organization !== "object") return [];
  const { id, slug } = organization as { id?: unknown; slug?: unknown };
  return typeof id === "string" && typeof slug === "string"
    ? memberOrganizationsOf([{ ...organization, name: slug }])
    : [];
}

export type LegalLinks = {
  termsUrl: string | null;
  privacyUrl: string | null;
};

const NO_LEGAL_LINKS: LegalLinks = { termsUrl: null, privacyUrl: null };

// NOTE: only an http(s) address becomes a link, whatever the answer carries: the server already
// refuses anything else at boot, and this keeps an unexpected value from ever reaching an `href`.
function legalUrlOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function legalLinksOf(value: unknown): LegalLinks {
  if (typeof value !== "object" || value === null) return NO_LEGAL_LINKS;
  const { termsUrl, privacyUrl } = value as Record<string, unknown>;
  return { termsUrl: legalUrlOf(termsUrl), privacyUrl: legalUrlOf(privacyUrl) };
}

interface AuthContextType {
  user: User | null;
  loading: boolean;
  providers: AuthProviders;
  setupRequired: boolean;
  setupTokenRequired: boolean;
  // NOTE: fazer-ai/projects#632. Whether new accounts can be created at all (SIGNUP_ENABLED), and by
  // password, which also needs a mail provider for the code; and whether the reset by emailed code
  // is available. The password login itself is always on.
  signupEnabled: boolean;
  // NOTE: fazer-ai/projects#651. Whether a signed-in person creates organizations here
  // (`ORGANIZATIONS_MODE=multi`): the switcher's "New organization".
  organizationCreation: boolean;
  passwordSignupEnabled: boolean;
  passwordResetEnabled: boolean;
  // NOTE: fazer-ai/projects#1032 (docs/auth.md). PASSWORD_LOGIN_ENABLED: off, no screen offers a password,
  // Settings → Security hides it and the two-step section, and a passkey is confirmed with Google.
  passwordLoginEnabled: boolean;
  // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). ACCOUNT_VERIFICATION: whether
  // /signup mails a code before the account exists (`email`), or creates it pending, for an administrator
  // to verify (`admin`).
  accountVerification: "email" | "admin";
  // NOTE: fazer-ai/projects#1032 (docs/auth.md). EMAIL_CODE_LOGIN_ENABLED: whether the login offers a code
  // mailed to the address, and whether that code creates an account for an address with none.
  codeSignInEnabled: boolean;
  codeSignupEnabled: boolean;
  // NOTE: fazer-ai/projects#654 (docs/bug-reports.md). BUG_REPORTS_ENABLED: "Report a problem", the
  // person's own reports and the Admin's sections render only when on.
  bugReportsEnabled: boolean;
  // NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The forges whose file links open inside a task.
  forges: ForgeDirectory;
  // NOTE: fazer-ai/projects#821. MCP_DCR_ENABLED: off, no MCP client can sign in through the browser.
  mcpClientRegistration: boolean;
  // NOTE: fazer-ai/projects#1034. The slug of this instance's plugin; empty until /auth/me answers.
  pluginSlug: string;
  // NOTE: how the signed-in person can get in (Settings → Security), null when signed out or until
  // the `/auth/me` answer for the current session lands.
  signInMethods: SignInMethods | null;
  // NOTE: fazer-ai/projects#646. The signed-in person's role in the organization the session acts in
  // (`owner`, `admin`, `member`), null when signed out, not a member, or until the `/auth/me` answer
  // lands. What `admin` inside the organization comes from; `user.role` is the instance operator's.
  organizationRole: OrganizationRole | null;
  organization: ReferenceOrganization | null;
  // NOTE: fazer-ai/projects#649. Every organization the person is in, whether the page's slug names
  // one of them (false when it names none or one they are not in), and the one they switched to last.
  organizations: MemberOrganization[];
  organizationNotFound: boolean;
  // NOTE: fazer-ai/projects#887. The organization the page names is suspended by the instance operator:
  // the page draws only the suspension notice. And the support address it names, null when unset.
  organizationSuspended: boolean;
  supportEmail: string | null;
  lastOrganizationId: string | null;
  // NOTE: whether `organizations` is an answer for this session yet: `loading` until an `/auth/me`
  // read for it lands, `failed` when the one after a sign-in did not (a retry is `loadSignInMethods`),
  // so an empty list is never read as "in no organization" before the server said so (Codex r9 on
  // #771).
  organizationsLoad: OrganizationsLoad;
  // NOTE: reads them again for the current session; false when the read failed (the caller offers a
  // retry). An answer that lands after another sign-in or logout is dropped.
  loadSignInMethods: () => Promise<boolean>;
  // NOTE: applies a change this tab just made (two-step verification turned on or off) without a
  // round trip; a no-op while the methods are unknown.
  updateSignInMethods: (fields: Partial<SignInMethods>) => void;
  // NOTE: the server's own configured address (`PUBLIC_URL`), not this browser's
  // `window.location.origin`. Empty until the first successful `/auth/me` read; a consumer that
  // needs an address right away (an MCP command to paste) falls back to
  // `window.location.origin` itself, see `resolveMcpOrigin`.
  publicUrl: string;
  // NOTE: fazer-ai/projects#861. The terms of use and privacy policy links (`TERMS_URL`, `PRIVACY_URL`),
  // each null when unset or until the first `/auth/me` read lands; a screen draws only what is set.
  legal: LegalLinks;
  login: (user: User) => void;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  // NOTE: fazer-ai/projects#887 (Codex r7 and r8 on #895). `refresh`, reporting what this read said of
  // the page's organization: `suspended` or `active` only when the server itself answered with the
  // field for a signed-in person, `inconclusive` otherwise (offline, a saved copy, a failure, a replica
  // without the field, a sign-out, an answer older than a sign-in), so the notice says "still
  // suspended" only when that is what it learned.
  recheck: () => Promise<SuspensionRead>;
  // NOTE: applies fields a mutation already returned (PATCH /auth/me), so the user menu follows a
  // save without a follow-up refresh. Keyed by the account that made the change: a response landing
  // after a sign-out and a sign-in as someone else must not rename the new account.
  updateUser: (userId: string, fields: Partial<User>) => void;
}

export type SuspensionRead = "suspended" | "active" | "inconclusive";

const AuthContext = createContext<AuthContextType | null>(null);

// NOTE: fazer-ai/projects#433. A logout the server has not heard yet, kept across reloads.
const LOGOUT_PENDING_KEY = "projects:logout-pending";

function logoutPending(): boolean {
  try {
    return localStorage.getItem(LOGOUT_PENDING_KEY) !== null;
  } catch {
    return false;
  }
}

function readLogoutMark(): string | null {
  try {
    return localStorage.getItem(LOGOUT_PENDING_KEY);
  } catch {
    return null;
  }
}

// NOTE: the mark names the attempt that left it, in storage every tab shares: a sign-in in any tab
// removes it, and a logout answered after that leaves it alone (Codex r32 and r33 on #437).
function markLogoutPending(pending: false): void;
function markLogoutPending(pending: true, attempt: string): void;
function markLogoutPending(pending: boolean, attempt?: string): void {
  try {
    if (pending && attempt) localStorage.setItem(LOGOUT_PENDING_KEY, attempt);
    else localStorage.removeItem(LOGOUT_PENDING_KEY);
  } catch {
    // NOTE: no storage: the logout is only as good as this attempt.
  }
}

// NOTE: true when the server cleared the session (a 2xx), or says it is already gone (a 401); false
// otherwise, a 429 or a 5xx included, and then the logout waits for the next boot (Codex r23 on
// #437).
// NOTE: the logout still on its way. Its answer clears the session cookie whichever session the
// browser holds by then, so a sign-in waits for it, at most `LOGOUT_WAIT_MS`, and then cuts it
// (Codex r38 on #437).
let logoutInFlight: {
  done: Promise<boolean>;
  abort: () => void;
  startedAt: number;
  retry: boolean;
} | null = null;
export const LOGOUT_WAIT_MS = 5000;

async function localLogoutSettled(): Promise<void> {
  const current = logoutInFlight;
  if (current) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), LOGOUT_WAIT_MS);
    });
    const outcome = await Promise.race([
      current.done.then(() => "done" as const),
      late,
    ]);
    clearTimeout(timer);
    if (outcome === "late") {
      current.abort();
      await current.done;
    }
  }
}

export async function logoutSettled(): Promise<void> {
  await localLogoutSettled();
  // NOTE: and for one another tab has out: every logout runs under one lock the tabs share, held at
  // most `LOGOUT_WAIT_MS` each (Codex r41 on #437).
  await logoutLocks()
    ?.request(LOGOUT_LOCK, { signal: lockWait() }, async () => undefined)
    .catch(() => undefined);
}

// NOTE: how long a tab waits for the lock before going on without it. A tab holds it at most a
// logout's or a sign-in's wait, but one suspended while holding it holds it until it resumes, and
// no sign-in or boot here may wait on that (Codex r67 on #437).
let lockWaitMs: number | null = null;

export function setLockWaitForTests(ms: number | null): void {
  lockWaitMs = ms;
}

function lockWait(): AbortSignal {
  return AbortSignal.timeout(
    lockWaitMs ?? Math.max(LOGOUT_WAIT_MS, signInWaitMs) + 1000,
  );
}

const LOGOUT_LOCK = SESSION_LOCK;

// NOTE: fazer-ai/projects#1548, how old the last read of the session gets on an open page, and how often
// that age is looked at.
const SESSION_READ_EVERY_MS = 60 * 60 * 1000;
const SESSION_READ_CHECK_MS = 10 * 60 * 1000;
// NOTE: a longer wait is looked at again after this one: past 2^31 ms a timer fires at once.
const MAX_TIMER_MS = 60 * 60 * 1000;

function logoutLocks(): LockManager | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.locks;
}

// NOTE: a sign-in runs whole under the lock every logout takes, through the pending mark's cleanup
// (`login`): no logout, this tab's or another's, a retry included, is out while it runs (Codex r42
// on #437).
export const SIGN_IN_WAIT_MS = 15000;
let signInWaitMs = SIGN_IN_WAIT_MS;

export function setSignInWaitForTests(ms: number | null): void {
  signInWaitMs = ms ?? SIGN_IN_WAIT_MS;
}

// NOTE: fazer-ai/projects#1548. A sign-out the server has not recorded goes before any sign-in, whose cookie
// replaces the only one that names that session: signed in over it, the session could never be ended, and
// any other copy of its cookie would go on being extended. Rejects when it still is not recorded. A
// sign-in that leaves the page (the OpenID provider's, fazer-ai/projects#1566) calls this before leaving.
export async function settlePendingLogout(): Promise<void> {
  // NOTE: this tab's own logout settles before the lock is asked for, never while holding it: one
  // queued behind this sign-in would wait for it forever (Codex r43 on #437).
  await localLogoutSettled();
  if (logoutPending() && !(await sendLogout(true)))
    throw new Error("The pending sign-out was not recorded");
}

export async function signInExclusive<T>(
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  await settlePendingLogout();
  // NOTE: and the sign-in is cut past `SIGN_IN_WAIT_MS`, so one that hangs does not hold every tab's
  // logout and sign-in behind it (Codex r44 on #437).
  return underLogoutLock(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), signInWaitMs);
    try {
      return await run(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  });
}

function underLogoutLock<T>(run: () => Promise<T>): Promise<T> {
  const manager = logoutLocks();
  if (!manager) return run();
  let ran = false;
  return (
    manager.request(LOGOUT_LOCK, { signal: lockWait() }, () => {
      ran = true;
      return run();
    }) as Promise<T>
  ).catch((error: unknown) => {
    // NOTE: the lock not had in time: the run goes without it (Codex r67 on #437).
    const timedOut =
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    if (ran || !timedOut) throw error;
    return run();
  });
}

export function resetLogoutForTests(): void {
  logoutInFlight?.abort();
  logoutInFlight = null;
}

// NOTE: `first` is what still needs the session, already bounded: the request that ends it waits for that.
async function sendLogout(
  onlyIfPending = false,
  first?: Promise<void>,
): Promise<boolean> {
  // NOTE: one at a time, so no answer is left unwatched: a retry while one is out waits for it, and
  // one out past `LOGOUT_WAIT_MS` is cut and settled before the next goes (Codex r39 on #437).
  for (;;) {
    const current = logoutInFlight;
    if (!current) break;
    // NOTE: a person's logout does not stand on a retry, which may find nothing pending and send none.
    if (current.retry && !onlyIfPending) {
      await current.done;
      continue;
    }
    if (Date.now() - current.startedAt < LOGOUT_WAIT_MS) return current.done;
    current.abort();
    await current.done;
  }
  const controller = new AbortController();
  // NOTE: a person's logout is kept pending before it waits for the lock, so a tab closed while it
  // waits still boots signed out (Codex r43 on #437).
  const attempt = newLogoutAttempt();
  if (!onlyIfPending) markLogoutPending(true, attempt);
  // NOTE: a retry of a pending logout checks the mark again once it has the lock: a sign-in that ran
  // first cleared it, and the retry then has nothing to send (Codex r42 on #437).
  const done = underLogoutLock(() =>
    onlyIfPending && !logoutPending()
      ? Promise.resolve(true)
      : postLogout(controller, attempt, first),
  ).finally(() => {
    if (logoutInFlight?.done === done) logoutInFlight = null;
  });
  logoutInFlight = {
    done,
    abort: () => controller.abort(),
    startedAt: Date.now(),
    retry: onlyIfPending,
  };
  return done;
}

function newLogoutAttempt(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function postLogout(
  controller: AbortController,
  attempt: string,
  first?: Promise<void>,
): Promise<boolean> {
  // NOTE: cut past `LOGOUT_WAIT_MS`, so the lock it holds is never held longer (Codex r41 on #437).
  const timer = setTimeout(() => controller.abort(), LOGOUT_WAIT_MS);
  const { signal } = controller;
  // NOTE: kept before the request goes, so a tab closed while it hangs still boots signed out
  // (Codex r31 on #437).
  markLogoutPending(true, attempt);
  const settle = (pending: boolean) => {
    if (readLogoutMark() !== attempt) return;
    if (pending) markLogoutPending(true, attempt);
    else markLogoutPending(false);
  };
  try {
    await first;
    const response = await api.api.auth.logout.post(undefined, {
      fetch: { signal },
    });
    const { error } = response;
    const status = (error as { status?: unknown; value?: unknown } | null)
      ?.status;
    const answered = !error || status === 401;
    settle(!answered);
    // NOTE: once it ran, under the lock: a sign-in another tab finished while this waited cached
    // its answers, which go with the session this cleared (Codex r48 on #437).
    if (answered) await clearOfflineData();
    return answered;
  } catch {
    settle(true);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// NOTE: fazer-ai/projects#1548. Whether this browser holds a session now, asked past the offline copy. Null
// is no answer: no network, a refusal for now, a server restarting.
async function signedInOnServer(): Promise<boolean | null> {
  try {
    const response = await fetch("/api/auth/me", {
      cache: "no-store",
      headers: document.hidden ? { [PAGE_HIDDEN_HEADER]: "1" } : {},
      signal: AbortSignal.timeout(LOGOUT_WAIT_MS),
    });
    if (!response.ok) return null;
    const answer = (await response.json()) as { user?: unknown } | null;
    return Boolean(answer?.user);
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [providers, setProviders] = useState<AuthProviders>({});
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupTokenRequired, setSetupTokenRequired] = useState(false);
  const [signupEnabled, setSignupEnabled] = useState(false);
  const [organizationCreation, setOrganizationCreation] = useState(false);
  const [passwordSignupEnabled, setPasswordSignupEnabled] = useState(false);
  const [passwordResetEnabled, setPasswordResetEnabled] = useState(false);
  const [passwordLoginEnabled, setPasswordLoginEnabled] = useState(true);
  const [accountVerification, setAccountVerification] = useState<
    "email" | "admin"
  >("email");
  const [codeSignInEnabled, setCodeSignInEnabled] = useState(false);
  const [codeSignupEnabled, setCodeSignupEnabled] = useState(false);
  const [bugReportsEnabled, setBugReportsEnabled] = useState(false);
  const [forges, setForges] = useState<ForgeDirectory>(NO_FORGES);
  // NOTE: on until the server says otherwise, so the connect card never warns by default.
  const [mcpClientRegistration, setMcpClientRegistration] = useState(true);
  const [pluginSlug, setPluginSlug] = useState("");
  const [signInMethods, setSignInMethods] = useState<SignInMethods | null>(
    null,
  );
  const [organizationRole, setOrganizationRole] =
    useState<OrganizationRole | null>(null);
  const [organization, setOrganization] =
    useState<ReferenceOrganization | null>(null);
  const [organizations, setOrganizations] = useState<MemberOrganization[]>([]);
  const [organizationNotFound, setOrganizationNotFound] = useState(false);
  const [organizationSuspended, setOrganizationSuspended] = useState(false);
  const [supportEmail, setSupportEmail] = useState<string | null>(null);
  const [organizationsLoad, setOrganizationsLoad] =
    useState<OrganizationsLoad>("loading");
  const [lastOrganizationId, setLastOrganizationId] = useState<string | null>(
    null,
  );
  // NOTE: fazer-ai/projects#887 (Codex r3 on #895). The page's organization is known suspended for this
  // session: a live refusal, the socket's close or a live /auth/me said so. Only a live /auth/me saying
  // otherwise lifts it, so a copy of /auth/me kept offline never reopens the workspace.
  const suspensionLatch = useRef(false);
  // NOTE: Codex r6 on #895. Counts the suspensions this tab learned outside /auth/me (a refusal, the
  // socket, another tab). A read of /auth/me started before one is older than it: its answer still
  // signs the person in and lists the organizations, but does not count as live for the suspension,
  // so it neither lifts the latch nor drops copies. Before this, the event discarded the whole answer,
  // and a storage signal landing during the boot read left a signed-in member on the sign-in screen.
  const suspensionEpoch = useRef(0);
  // NOTE: a suspension heard from another tab whose store drop waits for a live /auth/me (Codex r8).
  const pendingSuspensionDrop = useRef(false);
  // NOTE: Codex r33 on #895. Whether the drop owed comes from what this tab heard itself (a refusal, its
  // socket, its own live read), which the other tabs are told of, or only from another tab's signal,
  // which is not sent back: two tabs at the same organization would otherwise wake each other forever.
  const announceOwed = useRef(false);
  // NOTE: Codex r17 on #895. Every read of /auth/me is numbered when it is sent, and an answer older
  // than the last one applied does not count as live for the suspension, so it cannot lift a newer
  // read's suspension.
  // NOTE: fazer-ai/projects#1548. When the server last extended the session for this page.
  const sessionReadAt = useRef(0);
  const readSeq = useRef(0);
  const appliedSeq = useRef(0);
  const applyOrganizations = useCallback(
    (
      data: {
        organizations?: unknown;
        organizationNotFound?: unknown;
        organizationSuspended?: unknown;
        supportEmail?: unknown;
        lastOrganizationId?: unknown;
        organization?: unknown;
        user?: unknown;
      },
      liveAnswer: boolean,
      seq: number,
      sentAt: number,
    ) => {
      // NOTE: Codex r18 on #895. An answer older than the last one applied says nothing at all about
      // the organizations: neither a suspension nor its lifting, nor the switcher's marks.
      // NOTE: Codex r24 on #895. A saved copy too, once a newer live answer was applied.
      if (seq < appliedSeq.current) return;
      const live = liveAnswer;
      if (live) appliedSeq.current = seq;
      // NOTE: fazer-ai/projects#654 (Codex r4 on #1015). The member this answer is about, whose bug
      // report drafts a suspension drops: read from the answer itself, never from the shared offline
      // owner, which another tab's sign-in may have changed meanwhile.
      const answerUser = (data.user as { id?: unknown } | null | undefined)?.id;
      const draftOwner = typeof answerUser === "string" ? answerUser : null;
      // NOTE: an answer from before the list (a server mid-deploy, a copy kept before S6) names only
      // the session's organization: that one is the person's, rather than none (Codex r6 on #771).
      const list = Array.isArray(data.organizations)
        ? memberOrganizationsOf(data.organizations)
        : legacyOrganizationOf(data.organization);
      rememberOrganizations(list);
      setOrganizations(list);
      setOrganizationsLoad("loaded");
      // NOTE: fazer-ai/projects#887. The copies of the person's other suspended organizations go, so
      // none of them boots offline from before its suspension (Codex r1 on #895). Only on the server's
      // own answer: a copy of /auth/me kept offline may name a suspension lifted since, and must not
      // drop an organization's newer copy and its unsent writes (Codex r2 on #895).
      // NOTE: Codex r29 on #895. And each one it lists active is noted as seen active at this read's
      // sending, for every tab of the person: a suspension read sent before that drops nothing.
      // NOTE: Codex r31 on #895. Seen active only where the answer says `suspended: false` itself: a
      // replica from before #887 carries no field, which the list reads as active but proves nothing.
      const explicitlyActive = new Set(
        Array.isArray(data.organizations)
          ? data.organizations.flatMap((item: unknown) => {
              const entry = item as { id?: unknown; suspended?: unknown };
              return typeof entry?.id === "string" && entry.suspended === false
                ? [entry.id]
                : [];
            })
          : [],
      );
      if (live)
        for (const organization of list)
          if (!organization.suspended) {
            if (explicitlyActive.has(organization.id))
              noteOrganizationActive(organization.id, sentAt);
          } else if (!organizationSeenActiveAfter(organization.id, sentAt)) {
            void clearOtherOrganizationOfflineData(organization.id);
            clearOrganizationDraft(draftOwner, organization.id);
          }
      setOrganizationNotFound(data.organizationNotFound === true);
      // NOTE: fazer-ai/projects#654 (Codex r5 and r6 on #1015). A live answer that the page's
      // organization is not the person's (removed, whether this tab saw the refusal or only learns it
      // now) drops that person's bug report draft for the page's own organization, never for the
      // fallback the answer acts in, and never for another account that signed in meanwhile.
      if (live && data.organizationNotFound === true)
        clearOrganizationDraft(draftOwner, pageOrganizationId());
      const suspendedNow = data.organizationSuspended === true;
      // NOTE: an answer that does not carry the field (a replica from before #887, mid-deploy) says
      // nothing either way: a known suspension stays (Codex r4 on #895).
      if (live && typeof data.organizationSuspended === "boolean") {
        // NOTE: the page opened at an organization suspended since its copy was kept may learn it
        // only here, with no screen mounted to be refused later: its copy goes now (Codex r3 on #895).
        const page = pageOrganizationId();
        const seenActiveSince =
          page !== null && organizationSeenActiveAfter(page, sentAt);
        if (!suspendedNow && page !== null)
          noteOrganizationActive(page, sentAt);
        // NOTE: a drop owed (the first live suspension, or one a signal held for this read) that a
        // newer sighting holds back stays owed, so a later live confirmation (Check again, the next
        // focus) still drops the copy (Codex r30 on #895).
        const owed =
          suspendedNow &&
          (!suspensionLatch.current || pendingSuspensionDrop.current);
        // NOTE: Codex r31 on #895. The other tabs are told only with a drop this tab does, never of a
        // suspension a newer sighting supersedes.
        if (suspendedNow && !suspensionLatch.current)
          announceOwed.current = true;
        const announce = announceOwed.current;
        if (owed && !seenActiveSince) {
          // NOTE: Codex r33 on #895. Checked again after the drop's wait for the writes in flight, right
          // before the store goes: another tab may see the reactivation meanwhile.
          const stillOwed = () =>
            page === null || !organizationSeenActiveAfter(page, sentAt);
          void clearOrganizationOfflineData(stillOwed).then(() => {
            // NOTE: fazer-ai/projects#654 (Codex r3 on #1015). The bug report draft kept for this
            // organization (its screenshots included) goes with the rest of its offline data.
            if (stillOwed()) clearOrganizationDraft(draftOwner, page);
          });
          if (page !== null && announce) announceOrganizationSuspended(page);
          announceOwed.current = false;
        }
        if (!suspendedNow) announceOwed.current = false;
        pendingSuspensionDrop.current = owed && seenActiveSince;
        suspensionLatch.current = suspendedNow;
      }
      setOrganizationSuspended(suspendedNow || suspensionLatch.current);
      setSupportEmail(
        typeof data.supportEmail === "string" && data.supportEmail !== ""
          ? data.supportEmail
          : null,
      );
      setLastOrganizationId(
        typeof data.lastOrganizationId === "string"
          ? data.lastOrganizationId
          : null,
      );
    },
    [],
  );
  // NOTE: bumped by every sign-in, logout and full read of the session, so a read of the sign-in
  // methods started before one of them is not applied after it (Codex r2 on #642).
  const sessionGeneration = useRef(0);
  const [publicUrl, setPublicUrl] = useState("");
  const [legal, setLegal] = useState<LegalLinks>(NO_LEGAL_LINKS);
  const [loading, setLoading] = useState(true);
  // NOTE: the boot ran out of retries without a definitive answer: offline, or the server down.
  const [unreachable, setUnreachable] = useState(false);
  const [retrying, setRetrying] = useState(false);
  // NOTE: fazer-ai/projects#1635. When a refused session read may be asked again: nothing automatic asks
  // before it, since a refusal counts against the same limit.
  const readAgainAt = useRef(0);

  // NOTE: error events carry the signed-in user's id, and only that (docs/error-reporting.md). Before the
  // render and not in an effect, which a first screen that breaks never reaches.
  const acceptUser = useCallback((next: User | null) => {
    setErrorReportingUser(next?.id ?? null);
    setUser(next);
  }, []);
  // NOTE: a session that lapsed (a 401 from anywhere) ends the passkey offer's sign-in too
  // (fazer-ai/projects#633).
  const clearUser = useCallback(() => {
    resetPasskeyOffer();
    acceptUser(null);
  }, [acceptUser]);
  // NOTE: what the tab holds about the person signed in goes when that person changes: signing
  // out, a lapsed session, or another account.
  const signedInId = user?.id;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what the cleanup follows
  useEffect(() => clearNudgeHolds, [signedInId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what the cleanup follows
  useEffect(() => clearPostedComments, [signedInId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what the cleanup follows
  useEffect(() => clearConfirmedTasks, [signedInId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what the cleanup follows
  useEffect(() => clearTaskSnapshots, [signedInId]);
  // NOTE: the operator's new-version notice (fazer-ai/projects#739): an answer in flight for the last
  // person is dropped too, so it never comes back to the next one in the tab.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what the cleanup follows
  useEffect(() => resetUpdateStatus, [signedInId]);
  // NOTE: fazer-ai/projects#654. The dots of the bug reports are the person's, and the count of new
  // ones the operator's.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what the cleanup follows
  useEffect(
    () => () => {
      resetMyBugReportUpdates();
      resetAdminBugReportSummary();
      resetAdminPendingUsers();
    },
    [signedInId],
  );
  // NOTE: fazer-ai/projects#1047. `logout` below has the server forget this browser's push endpoint
  // in its first tick, so the endpoint is read ahead, whatever screen the person signs out from.
  useEffect(() => {
    if (signedInId) noteBrowserPushEndpoint();
  }, [signedInId]);

  // NOTE: Shared /me fetch used at boot and for explicit refreshes (e.g. after
  // a /setup 409, where the server flipped to "setup complete" but this client
  // still has the stale `setupRequired=true` and would otherwise loop through
  // SetupGate). Returns `true` when the server gave a definitive answer (a 200
  // that is the app's, or a 4xx), `false` on a transient failure (network error,
  // 5xx, or a page a proxy answered in the app's place) so the boot path can retry
  // instead of treating it as "logged out", and `"throttled"` on a 429.
  // NOTE: `report` hears what this one read learned of the page's organization (`recheck`), never
  // another read's: two of them can overlap (Codex r9 on #895).
  const fetchAuthState = useCallback(
    async (report?: (read: SuspensionRead) => void): Promise<BootAnswer> => {
      // NOTE: a logout that never reached the server leaves its session cookie valid: it is sent again
      // before the session is read, and until it lands this device stays signed out (Codex r22 on
      // #437).
      // NOTE: not a settled answer: the boot keeps retrying, as with no answer to /auth/me, so the
      // logout and then the session read run once the connection is back (Codex r24 on #437).
      if (logoutPending() && !(await sendLogout(true))) {
        acceptUser(null);
        return false;
      }
      // NOTE: a sign-in or a logout that lands while this read is in flight is newer than its answer,
      // which is then dropped: a poll started anonymous must not sign out the person who just signed
      // in (Codex r9 on #642).
      const generation = sessionGeneration.current;
      const epoch = suspensionEpoch.current;

      const seq = ++readSeq.current;
      const sentAt = Date.now();
      const inView = !document.hidden;
      try {
        const { data, error, response } = await api.api.auth.me.get();
        if (!error && !isAuthState(data)) return false;
        if (data && !error) {
          if (sessionGeneration.current !== generation) return true;
          // NOTE: fazer-ai/projects#1548. Only a read the server answered to a page in view extended the
          // session: one from the offline copy, or of a hidden page, leaves the next return to try again.
          if (inView && !response?.headers.get(OFFLINE_CACHED_HEADER))
            sessionReadAt.current = sentAt;
          report?.(
            !response?.headers.get(OFFLINE_CACHED_HEADER) &&
              data.user &&
              typeof data.organizationSuspended === "boolean"
              ? data.organizationSuspended
                ? "suspended"
                : "active"
              : "inconclusive",
          );
          // NOTE: `acceptUser(data.user ?? null)` (not the prior conditional
          // `if (data.user)`) so a refresh() that observes a logged-out server
          // state clears any stale signed-in client state. The boot path is
          // unaffected (user defaults to null), but refresh() relies on this.
          acceptUser(data.user ?? null);
          const next: AuthProviders = {};
          if (
            data.providers &&
            typeof data.providers === "object" &&
            "google" in data.providers &&
            data.providers.google &&
            typeof data.providers.google === "object" &&
            "clientId" in data.providers.google &&
            typeof data.providers.google.clientId === "string"
          ) {
            next.google = {
              clientId: data.providers.google.clientId,
              flow:
                "flow" in data.providers.google &&
                data.providers.google.flow === "code"
                  ? "code"
                  : "id_token",
            };
          }
          setProviders(next);
          if (typeof data.setupRequired === "boolean")
            setSetupRequired(data.setupRequired);
          if (typeof data.setupTokenRequired === "boolean")
            setSetupTokenRequired(data.setupTokenRequired);
          setSignupEnabled(data.signupEnabled === true);
          setOrganizationCreation(data.organizationCreation === true);
          setPasswordSignupEnabled(data.passwordSignupEnabled === true);
          setPasswordResetEnabled(data.passwordResetEnabled === true);
          setPasswordLoginEnabled(data.passwordLoginEnabled !== false);
          setAccountVerification(
            data.accountVerification === "admin" ? "admin" : "email",
          );
          setCodeSignInEnabled(data.codeSignInEnabled === true);
          setCodeSignupEnabled(data.codeSignupEnabled === true);
          setBugReportsEnabled(data.bugReportsEnabled === true);
          setForges(forgeDirectoryOf(data.forges));
          setForges(forgeDirectoryOf(data.forges));
          setMcpClientRegistration(data.mcpClientRegistration !== false);
          if (typeof data.pluginSlug === "string")
            setPluginSlug(data.pluginSlug);
          sessionGeneration.current += 1;
          setSignInMethods(data.signInMethods ?? null);
          setOrganizationRole(organizationRoleOf(data.organization));
          setOrganization(organizationOf(data.organization));
          applyOrganizations(
            data,
            !response?.headers.get(OFFLINE_CACHED_HEADER) &&
              suspensionEpoch.current === epoch,
            seq,
            sentAt,
          );
          if (typeof data.publicUrl === "string") setPublicUrl(data.publicUrl);
          setLegal(legalLinksOf(data.legal));
          void startErrorReporting(data.errorReporting ?? null);
          return true;
        }
        // NOTE: Eden types `error` as `null` for /me (the route declares no
        // non-2xx responses), but the framework still surfaces a real error
        // object on a 5xx or network failure at runtime, hence the cast. A 4xx is
        // a definitive client-side answer (stop); 5xx/unknown is transient.
        const status = (error as { status?: number } | null)?.status ?? 0;
        if (status === 429) {
          readAgainAt.current = Date.now() + retryAfterMs(response?.headers);
          return "throttled";
        }
        return status >= 400 && status < 500;
      } catch (error) {
        // NOTE: Network/transient failure (server mid-restart during
        // `bun dev --hot`, or a blip during 24/7 operation), not a "logged out"
        // signal. Report it as non-definitive so the boot path retries.
        console.warn("Failed to load auth state (transient)", error);
        return false;
      }
    },
    [acceptUser, applyOrganizations],
  );

  const refresh = useCallback(async () => {
    await fetchAuthState();
  }, [fetchAuthState]);

  // NOTE: fazer-ai/projects#1548. The server extends the session on `/auth/me`, so an open page nobody
  // reloads reads it again: on the way back to it, and while it stays in view, once the last read is over
  // an hour old. A hidden page never does: a forgotten tab must not keep a session alive.
  useEffect(() => {
    if (!signedInId) return;
    let reading = false;
    const readWhenDue = async () => {
      if (document.hidden || reading) return;
      if (Date.now() - sessionReadAt.current < SESSION_READ_EVERY_MS) return;
      reading = true;
      await fetchAuthState();
      reading = false;
    };
    const timer = setInterval(readWhenDue, SESSION_READ_CHECK_MS);
    document.addEventListener("visibilitychange", readWhenDue);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", readWhenDue);
    };
  }, [signedInId, fetchAuthState]);

  const recheck = useCallback(async () => {
    let read: SuspensionRead = "inconclusive";
    await fetchAuthState((value) => {
      read = value;
    });
    return read;
  }, [fetchAuthState]);

  // NOTE: Codex r29 on #895. A suspension refusal that does not name its organization is read again
  // through the session, which says which of the person's organizations are suspended.
  useEffect(() => {
    const onUnnamed = () => void fetchAuthState();
    window.addEventListener("organization:suspension-unnamed", onUnnamed);
    return () =>
      window.removeEventListener("organization:suspension-unnamed", onUnnamed);
  }, [fetchAuthState]);

  const loadSignInMethods = useCallback(async () => {
    const generation = sessionGeneration.current;
    const epoch = suspensionEpoch.current;

    const seq = ++readSeq.current;
    const sentAt = Date.now();
    // NOTE: a failed read of this session's organizations is retried from here; one already known
    // stays known whatever this read does.
    const failed = () => {
      if (sessionGeneration.current === generation)
        setOrganizationsLoad((load) => (load === "loaded" ? load : "failed"));
      return false;
    };
    setOrganizationsLoad((load) => (load === "failed" ? "loading" : load));
    try {
      const { data, error, response } = await api.api.auth.me.get();
      if (error || !data || !isAuthState(data)) return failed();
      if (sessionGeneration.current === generation) {
        setSignInMethods(data.signInMethods ?? null);
        setOrganizationRole(organizationRoleOf(data.organization));
        setOrganization(organizationOf(data.organization));
        applyOrganizations(
          data,
          !response?.headers.get(OFFLINE_CACHED_HEADER) &&
            suspensionEpoch.current === epoch,
          seq,
          sentAt,
        );
        // NOTE: what the deploy offers can change with this sign-in: the first one ends setup, which
        // opens the password signup (Codex r14 on #642). The same answer carries it, so it is applied
        // with the methods, or signing out would show the pre-setup screens until a reload.
        if (typeof data.setupRequired === "boolean")
          setSetupRequired(data.setupRequired);
        setSignupEnabled(data.signupEnabled === true);
        setOrganizationCreation(data.organizationCreation === true);
        setPasswordSignupEnabled(data.passwordSignupEnabled === true);
        setPasswordResetEnabled(data.passwordResetEnabled === true);
        setPasswordLoginEnabled(data.passwordLoginEnabled !== false);
        setAccountVerification(
          data.accountVerification === "admin" ? "admin" : "email",
        );
        setCodeSignInEnabled(data.codeSignInEnabled === true);
        setCodeSignupEnabled(data.codeSignupEnabled === true);
        setBugReportsEnabled(data.bugReportsEnabled === true);
        setMcpClientRegistration(data.mcpClientRegistration !== false);
        if (typeof data.pluginSlug === "string") setPluginSlug(data.pluginSlug);
      }
      return true;
    } catch {
      return failed();
    }
  }, [applyOrganizations]);

  const updateSignInMethods = useCallback((fields: Partial<SignInMethods>) => {
    setSignInMethods((current) =>
      current ? { ...current, ...fields } : current,
    );
  }, []);

  const updateUser = useCallback((userId: string, fields: Partial<User>) => {
    setUser((current) => applyUserUpdate(current, userId, fields));
  }, []);

  useEffect(() => {
    let cancelled = false;

    // NOTE: The server is briefly unreachable during `bun dev --hot` reloads
    // and during transient network blips in production. The prior code treated
    // any failed /me at boot as "logged out", so a refresh landing in that
    // window sporadically redirected to /login (via ProtectedRoute) even though
    // the auth cookie was still valid. Retry network/5xx with a short backoff
    // (~4.5s worst case); only a 200 (session resolved, user or null) or a 4xx
    // ends the check. On the happy path the first attempt resolves instantly.
    const resolveAuth = async () => {
      const outcome = await resolveWithRetries({
        attempt: fetchAuthState,
        isCancelled: () => cancelled,
      });
      if (outcome === "cancelled") return;
      setUnreachable(outcome === "unreachable");
      setLoading(false);
    };

    void resolveAuth();
    return () => {
      cancelled = true;
    };
  }, [fetchAuthState]);

  const retryConnection = useCallback(async () => {
    setRetrying(true);
    const resolved = await fetchAuthState();
    setRetrying(false);
    if (resolved === true) setUnreachable(false);
  }, [fetchAuthState]);

  // NOTE: retries on its own, so the user does not have to: on a timer, and right away when the
  // browser reports the network back or the app returns to the foreground. The `online` event alone
  // is not enough, since an installed iOS app may never fire it (src/client/lib/connectivity.ts).
  // NOTE: fazer-ai/projects#1635. After a 429 none of them asks before the time it named; only the button does.
  useEffect(() => {
    if (!unreachable) return;
    const held = () => readAgainAt.current - Date.now();
    const retry = () => {
      if (held() <= 0) void retryConnection();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retry();
    };
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const wait = held();
      timer = setTimeout(
        // NOTE: the next one never waits for this read, which may hang on a dead connection.
        () => {
          retry();
          schedule();
        },
        wait > 0 ? Math.min(wait, MAX_TIMER_MS) : PROBE_INTERVAL_MS,
      );
    };
    schedule();
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [unreachable, retryConnection]);

  useEffect(() => {
    // NOTE: the socket refusing the session drops the offline copy too, as an HTTP 401 does in
    // `offlineCaching`, so a reload offline does not bring the session back (Codex r12 on #437).
    let cancelled = false;
    // NOTE: only the server's word drops the copy: without an answer it is asked again, since unsent
    // writes exist mostly while the connection is down. `owner` is whose copy the question was about.
    const settleOfflineCopy = async (owner: string | null) => {
      while (!cancelled) {
        const signedIn = await signedInOnServer();
        if (cancelled) return;
        if (signedIn) return void fetchAuthState();
        if (signedIn === false) {
          if (offlineUser() === owner) await clearOfflineData();
          return;
        }
        await new Promise((settle) => setTimeout(settle, PROBE_INTERVAL_MS));
      }
    };
    const onUnauthorized = (event: Event) => {
      // NOTE: fazer-ai/projects#1548. A sign-out closes the other tabs' sockets, and a suspended tab hears
      // it late, when the person may be signed in again: the copy, with its unsent writes, is then the
      // new session's, so it stays and this tab takes that session up.
      if ((event as CustomEvent<{ from?: string }>).detail?.from === "socket")
        void settleOfflineCopy(offlineUser());
      // NOTE: a read of /auth/me already in flight (the Admin reads one on each section entered) may
      // have been answered before the session lapsed, and applying it would sign the person back in:
      // it is dropped, as a logout drops one (Codex r19 on #996).
      sessionGeneration.current += 1;
      clearUser();
    };
    window.addEventListener("auth:unauthorized", onUnauthorized);
    return () => {
      cancelled = true;
      window.removeEventListener("auth:unauthorized", onUnauthorized);
    };
  }, [clearUser, fetchAuthState]);

  useEffect(() => {
    // NOTE: fazer-ai/projects#649. Removed from this page's organization: its offline copy goes, the
    // other organizations' copies and the session stay, and the page shows the not-found screen with
    // the organizations the person still has, with no reload that would reopen the socket and be
    // refused again (Codex r1 on #771).
    // NOTE: once per page: every refused request in flight and the socket announce the same loss
    // (Codex r9 on #771), and a page only leaves an organization by loading another address.
    let handled = false;
    const onOrganizationLost = () => {
      if (handled) return;
      handled = true;
      // NOTE: a read of /auth/me already in flight may have been answered before the removal, and
      // applying it would bring the organization back with nothing left to announce the loss again:
      // it is dropped, as a sign-in drops one (Codex r11 on #771).
      sessionGeneration.current += 1;
      const lost = pageOrganizationId();
      setOrganizations((list) => list.filter((o) => o.id !== lost));
      setOrganizationNotFound(true);
      void clearOrganizationOfflineData();
      // NOTE: and read again, so what the dropped read was bringing (the person's organizations,
      // right after a sign-in under a slug they are not in) still arrives, now answered after the
      // loss (Codex r13 on #771).
      void loadSignInMethods();
    };
    window.addEventListener("organization:lost", onOrganizationLost);
    return () =>
      window.removeEventListener("organization:lost", onOrganizationLost);
  }, [loadSignInMethods]);

  useEffect(() => {
    // NOTE: fazer-ai/projects#851. The page's slug names another organization by now (it left the
    // address and another took it). The server refuses every request this page sends from now on,
    // since each carries the organization it holds. Its slug leaves the directory, and the page opens
    // again at the address, where the server says whose it is now. Every organization's offline copy
    // stays: this one's queued writes go out from its new address.
    let handled = false;
    const onOrganizationMoved = () => {
      if (handled) return;
      handled = true;
      forgetPageOrganization();
      window.location.reload();
    };
    window.addEventListener("organization:moved", onOrganizationMoved);
    return () =>
      window.removeEventListener("organization:moved", onOrganizationMoved);
  }, []);

  useEffect(() => {
    // NOTE: fazer-ai/projects#887. The instance operator suspended the page's organization while it was
    // open: every request it sends is refused from now on. The page draws the suspension notice at
    // once and reads the session again, whose live answer drops the organization's offline copy (the
    // notice cannot hold a page that boots offline from it; nothing is deleted on the server).
    // NOTE: the answer names the organization it refused (the socket's close names none: it is the
    // page's). One of another organization (the consent screen asks in the one its link names) only
    // marks it in the switcher, and the page and its offline copy stay as they are (Codex r1 on #895).
    // NOTE: Codex r32 on #895, the family of r9, r12, r26 to r32. A suspension heard from anywhere but a
    // live /auth/me (a refusal, the socket's close, another tab's signal, the Admin list, the benefit's
    // answer) may be older than a reactivation that another tab already acted on, with writes queued
    // since. So none of them drops an offline copy: they stop this tab (the switcher's mark, and for the
    // page's organization the notice and the fence on its reads in flight) and read the session again,
    // and the live answer is what drops a copy, unless a read sent after it saw that organization active
    // (`applyOrganizations`).
    const handleSuspension = (event: Event, fromOtherTab = false) => {
      const named = (event as CustomEvent<{ organizationId?: string | null }>)
        .detail?.organizationId;
      const page = pageOrganizationId();
      const suspended = named ?? page;
      setOrganizations((list) =>
        list.map((o) => (o.id === suspended ? { ...o, suspended: true } : o)),
      );
      if (suspended !== page) {
        void loadSignInMethods();
        return;
      }
      if (!suspensionLatch.current) {
        suspensionLatch.current = true;
        suspensionEpoch.current += 1;
        setOrganizationSuspended(true);
      }
      pendingSuspensionDrop.current = true;
      if (!fromOtherTab) announceOwed.current = true;
      fenceOfflineWrites();
      void loadSignInMethods();
    };
    const onOrganizationSuspended = (event: Event) => handleSuspension(event);
    window.addEventListener("organization:suspended", onOrganizationSuspended);
    // NOTE: Codex r4 on #895. Another tab of the same person found this page's organization suspended
    // and dropped its copy: this tab handles it as its own refusal, so it stops writing to that store
    // before dropping it again and draws the notice.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== ORGANIZATION_SUSPENDED_SIGNAL || !event.newValue)
        return;
      let signal: { user?: unknown; orgId?: unknown };
      try {
        signal = JSON.parse(event.newValue) as typeof signal;
      } catch {
        return;
      }
      if (typeof signal.orgId !== "string" || signal.user !== offlineUser())
        return;
      // NOTE: Codex r21 on #895. Another organization's suspension marks it in the switcher, and does
      // nothing else here: its copy is that tab's to drop.
      if (signal.orgId !== pageOrganizationId()) {
        const other = signal.orgId;
        setOrganizations((list) =>
          list.map((o) => (o.id === other ? { ...o, suspended: true } : o)),
        );
        return;
      }
      handleSuspension(
        new CustomEvent("organization:suspended", {
          detail: { organizationId: signal.orgId },
        }),
        true,
      );
    };
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(
        "organization:suspended",
        onOrganizationSuspended,
      );
      window.removeEventListener("storage", onStorage);
    };
  }, [loadSignInMethods]);

  const login = (loggedInUser: User) => {
    markLogoutPending(false);
    sessionReadAt.current = Date.now();
    suspensionLatch.current = false;
    pendingSuspensionDrop.current = false;
    claimOfflineUser(loggedInUser.id);
    acceptUser(loggedInUser);
    // NOTE: A successful auth means at least one account exists, so first-run
    // setup is necessarily done. Clear the (boot-time) flag so SetupGate stops
    // redirecting to /setup, avoiding a redirect loop right after /setup.
    setSetupRequired(false);
    // NOTE: fazer-ai/projects#433 (Codex r1 on #437). A sign-in does not reread /auth/me, and that
    // answer is what an offline boot opens with; the store is named above, before the screens mount.
    // NOTE: fazer-ai/projects#632 (Codex r1 and r2 on #642). The same answer carries how this person
    // signs in (Settings → Security), which a sign-in does not: the last account's methods are
    // dropped at once and this one's applied when the answer lands, unless another sign-in or a
    // logout came first. A failed read leaves them unknown, and the Security page offers a retry.
    sessionGeneration.current += 1;
    setSignInMethods(null);
    setOrganizationRole(null);
    setOrganization(null);
    // NOTE: Codex r16 on #895. The last account's organizations and its suspension go with it: this
    // person's notice, if any, waits for this person's own list.
    setOrganizations([]);
    setOrganizationSuspended(false);
    setOrganizationNotFound(false);
    setOrganizationsLoad("loading");
    void loadSignInMethods();
    // NOTE: fazer-ai/projects#633. A new sign-in may be offered a passkey again, and work the last
    // one started stops speaking for this one.
    resetPasskeyOffer();
  };

  const logout = async () => {
    return signOut();
  };

  const signOut = async () => {
    // NOTE: whatever the server says, or with no server at all, and without waiting for it: before
    // the redirect, so the next person on this device never reads this one's data, and an offline
    // launch does not reopen the account from the copy (Codex r1 and r31 on #437).
    // NOTE: fazer-ai/projects#705. This browser's push subscription goes with the session, so the
    // next person on this device does not receive this one's pushes: the request that has the server
    // forget it leaves first, with the session's cookie, and the browser drops its own (Codex r1,
    // r10 and r11 on #758). The page signs out without waiting for either; only the request that ends
    // the session waits for the first, which the server refuses once the session ended (#1548).
    const sent = sendLogout(false, forgetBrowserPushOnServer());
    await Promise.all([
      clearOfflineData(),
      dropBrowserPushSubscriptionForLogout(),
    ]);
    acceptUser(null);
    sessionGeneration.current += 1;
    setSignInMethods(null);
    setOrganizationRole(null);
    setOrganization(null);
    resetPasskeyOffer();
    if (!(await sent)) console.error("Logout failed");
  };

  if (loading) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg-primary">
        <BrandLockup size="lg" />
        <Loader2 className="h-6 w-6 animate-spin text-text-secondary" />
      </div>
    );
  }

  // NOTE: rendered instead of the routes, which would otherwise treat "no answer" as "signed
  // out" and redirect to /login, losing the route the user opened.
  if (unreachable) {
    return (
      <ConnectionErrorScreen
        onRetry={() => void retryConnection()}
        retrying={retrying}
      />
    );
  }

  // NOTE: the routes, or what takes their place: a function, so a derived edition without the cover keeps a
  // valid body (review r3 on #1661).
  const routesOrCover = (routes: ReactNode) => {
    return routes;
  };
  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        providers,
        setupRequired,
        setupTokenRequired,
        signupEnabled,
        organizationCreation,
        passwordSignupEnabled,
        passwordResetEnabled,
        passwordLoginEnabled,
        accountVerification,
        codeSignInEnabled,
        codeSignupEnabled,
        bugReportsEnabled,
        forges,
        mcpClientRegistration,
        pluginSlug,
        signInMethods,
        organizationRole,
        organization,
        organizations,
        organizationNotFound,
        organizationSuspended,
        supportEmail,
        organizationsLoad,
        lastOrganizationId,
        loadSignInMethods,
        updateSignInMethods,
        publicUrl,
        legal,
        login,
        logout,
        refresh,
        recheck,
        updateUser,
      }}
    >
      <SessionOrganizationContext.Provider value={organization}>
        {routesOrCover(children)}
      </SessionOrganizationContext.Provider>
    </AuthContext.Provider>
  );
}

// NOTE: the session's organization for a component that may render with no AuthProvider above it
// (a markdown preview in a test, a public page): no provider is no organization, never a throw. A
// context of its own, so a test can name the organization without a session.
export const SessionOrganizationContext =
  createContext<ReferenceOrganization | null>(null);

export function useSessionOrganization(): ReferenceOrganization | null {
  return useContext(SessionOrganizationContext);
}

// NOTE: fazer-ai/projects#887. The person's organizations for a page that may render outside the
// provider (the Admin list in its tests): an empty list there.
export function useMemberOrganizations(): MemberOrganization[] {
  return useContext(AuthContext)?.organizations ?? NO_ORGANIZATIONS;
}
const NO_ORGANIZATIONS: MemberOrganization[] = [];

// NOTE: fazer-ai/projects#985. The person's role in the organization the page is in, for a page that may
// render outside the provider (the Admin's section links in their tests): undefined there, which is
// "not known", never "a member".
export function useOrganizationRole(): OrganizationRole | null | undefined {
  const context = useContext(AuthContext);
  return context ? context.organizationRole : undefined;
}

// NOTE: fazer-ai/projects#985. Reads the session again (the role in the organization among it) from a
// page that may render outside the provider, where it does nothing.
export function useAuthRefresh(): () => Promise<void> {
  return useContext(AuthContext)?.refresh ?? NO_REFRESH;
}
const NO_REFRESH = async () => {};

// NOTE: fazer-ai/projects#654. Whether the bug reports are on, for a layout that may render outside the
// provider (the Admin's and Settings' section links in their tests): off there.
export function useBugReportsEnabled(): boolean {
  return useContext(AuthContext)?.bugReportsEnabled ?? false;
}

// NOTE: fazer-ai/projects#1235. The forges whose file links open inside a task; none outside the
// provider, where a link stays a link. A context of its own besides the session's, like the
// organization's, so a test can name the forges without a session.
export const ForgeDirectoryContext = createContext<ForgeDirectory | null>(null);

export function useForgeDirectory(): ForgeDirectory {
  const own = useContext(ForgeDirectoryContext);
  const session = useContext(AuthContext)?.forges;
  return own ?? session ?? NO_FORGES;
}

const NO_FORGES: ForgeDirectory = { github: null, forgejo: [] };

function forgeDirectoryOf(raw: unknown): ForgeDirectory {
  if (!raw || typeof raw !== "object") return NO_FORGES;
  const value = raw as Partial<ForgeDirectory>;
  return {
    github:
      value.github && typeof value.github.origin === "string"
        ? { origin: value.github.origin }
        : null,
    forgejo: Array.isArray(value.forgejo) ? value.forgejo : [],
  };
}

// NOTE: fazer-ai/projects#1251. Whether the person signed in is an instance operator (`users.role`
// ADMIN), false outside the provider: the Inbox offers the operators' kinds only to them.
export function useInstanceOperator(): boolean {
  return useContext(AuthContext)?.user?.role === "ADMIN";
}

// NOTE: whether the person may change what the organization shares (a shared saved view), false
// outside the provider. The server decides; this only picks what the screen offers.
export function useOrganizationAdmin(): boolean {
  const role = useContext(AuthContext)?.organizationRole;
  return role === "owner" || role === "admin";
}

// NOTE: the signed-in id, or null outside the provider (a component that only uses it as a hint).
export function useSignedInId(): string | null {
  return useContext(AuthContext)?.user?.id ?? null;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
