import { jwt } from "@elysiajs/jwt";
import { Elysia } from "elysia";
import type { OrgRole, UserKind, UserRole } from "@/../generated/prisma/client";
import {
  recordPrincipalAccess,
  recordSessionAccess,
  recordSignIn,
} from "@/api/features/core/access-records/access-records";
import {
  bearerTokenOf,
  hasBearer,
  verifiedApiKeyFor,
} from "@/api/features/core/api-keys/api-keys.request";
import type { VerifiedApiKey } from "@/api/features/core/api-keys/api-keys.service";
import {
  PRINCIPAL_USER_SELECT,
  type PrincipalUser,
} from "@/api/features/core/principals/principals.service";
import {
  originOf,
  protectedResourceMetadataUrl,
} from "@/api/features/mcp/oauth/metadata";
import {
  isAccessTokenShape,
  verifyAccessToken,
} from "@/api/features/mcp/oauth/tokens";
import { track } from "@/api/lib/background";
import { ServiceUnavailableError } from "@/api/lib/errors";
import { translate } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { setOrganization } from "@/api/lib/org-context";
import { refuseSuspendedOrganization } from "@/api/lib/organization-suspension";
import {
  passwordFingerprint,
  sessionPasswordMatches,
} from "@/api/lib/password-fingerprint";
import prisma from "@/api/lib/prisma";
import { resolveSessionOrganization } from "@/api/lib/request-organization";
import {
  sessionClaimsOf,
  sessionClaimsOfRequest,
} from "@/api/lib/session-token";
import config from "@/config";
import {
  DEFAULT_ORGANIZATION_ID,
  isOrganizationAdmin,
} from "@/shared/organizations";
import { PAGE_HIDDEN_HEADER } from "@/shared/page-hidden";

// NOTE: Project-scoped cookie name. Browsers key cookies by host, NOT host+port,
// so two template-derived apps on the same host (e.g. different localhost ports in
// dev) would otherwise share one `auth_token` cookie and overwrite/reject each
// other's session (sporadic logouts). `bun setup` rewrites the `projects_` prefix to
// `<project>_` so every derived project gets a unique name automatically.
// Exported so tests can send a real session cookie without hardcoding a name
// that `bun setup` rewrites.
//
// fazer-ai/projects#693: the session cookie is `__Host-projects_session` whenever it is `Secure`
// (production). The prefix makes the browser refuse it unless it is `Secure`, has `Path=/` and no
// `Domain`, so no sibling `*.fazer.ai` application can set or overwrite the session. Over plain
// HTTP (development) the name has no prefix: a browser drops a `__Host-` cookie that is not
// `Secure`, and Safari refuses `Secure` on `http://localhost`.
export const COOKIE_BASE_NAME = "projects_session";
const HOST_COOKIE_NAME = `__Host-${COOKIE_BASE_NAME}`;
// NOTE: the name before #693. In the release that introduces the new name, this one is still the
// session: it is the only name the previous release reads, so a rolling update or a rollback keeps
// sign-in and sign-out consistent across both versions. The new name is written beside it with the
// same token, and the next release (fazer-ai/projects#721) switches the reader to the new name.
export const LEGACY_COOKIE_NAME = "projects_auth_token";

// NOTE: fazer-ai/projects#1548 (docs/auth.md, "How long a session lasts"). A session ends
// SESSION_IDLE_S after its last extension and never past SESSION_MAX_S from the sign-in. Reading
// `/auth/me` extends it, only when that moves the end by at least SESSION_RENEW_AFTER_S.
const DAY_S = 24 * 60 * 60;
const SESSION_IDLE_S = 30 * DAY_S;
export const SESSION_MAX_S = 180 * DAY_S;
const SESSION_RENEW_AFTER_S = DAY_S;

const nowInSeconds = () => Math.floor(Date.now() / 1000);

function sessionExpiry(startedAt: number): number {
  return Math.min(nowInSeconds() + SESSION_IDLE_S, startedAt + SESSION_MAX_S);
}

// NOTE: fazer-ai/projects#1548. When the record of an ended session may go: an extended copy of its
// cookie can expire later than the one that signed out, but none past SESSION_IDLE_S from now. The day
// covers an extension signed while the sign-out was being recorded.
function endedSessionKeptUntil(): Date {
  return new Date((nowInSeconds() + SESSION_IDLE_S + DAY_S) * 1000);
}

// NOTE: read at call time, not at import, so the name and the `Secure` flag always come from the
// same `config.env` and can never disagree.
function secureSession(): boolean {
  return config.env === "production";
}

export function sessionCookieName(): string {
  return secureSession() ? HOST_COOKIE_NAME : COOKIE_BASE_NAME;
}

// NOTE: the name in this process's environment, for tests and the API document. Request handling
// calls `sessionCookieName()`.
export const COOKIE_NAME = sessionCookieName();

function sessionCookieAttributes() {
  return {
    httpOnly: true,
    secure: secureSession(),
    sameSite: "lax" as const,
    path: "/",
  };
}

type CookieValues = Record<string, { value?: unknown } | undefined>;

// NOTE: the session token a request carries, read from the legacy name during the transition
// release (see LEGACY_COOKIE_NAME): a sign-out through the previous release clears only that name,
// so a new-name cookie without it is a signed-out session, never one to resurrect. `mirrored` says
// whether the new name already holds the same token. Shared with the rate limiter
// (session-request.ts), so both sign in the same cookie.
export function sessionTokenOf(jar: CookieValues): {
  token: unknown;
  mirrored: boolean;
} {
  const legacy = jar[LEGACY_COOKIE_NAME]?.value;
  return {
    token: legacy || undefined,
    mirrored: Boolean(legacy) && jar[sessionCookieName()]?.value === legacy,
  };
}

type WritableCookie = {
  value?: unknown;
  set(config: Record<string, unknown>): unknown;
};

// NOTE: an explicit expiry with the attributes the cookie was set with. Elysia's `remove()` sends
// no `Path`, so the browser scopes the deletion to the request's directory and keeps the `Path=/`
// cookie, and a `__Host-` deletion without `Secure` and `Path=/` is refused outright.
function expireCookie(cookie: WritableCookie | undefined): void {
  if (!cookie || cookie.value === undefined) return;
  cookie.set({
    ...sessionCookieAttributes(),
    value: "",
    maxAge: 0,
    expires: new Date(0),
  });
}

// NOTE: The challenge every 401 under /api/v1 carries (RFC 7235 requires one on a 401). The realm
// is fixed: it names the app to a client, not a tenant.
// NOTE: The challenge of a 401 from /api/v1. Its RFC 9728 pointer names the REST API's protected
// resource document, which is what sends an OAuth client to sign in for this resource
// (fazer-ai/projects#455), the way the MCP transport's 401 points at its own.
export const BEARER_CHALLENGE = 'Bearer realm="projects"';

// NOTE: On the origin the request came on, when it is one of the OAuth's (fazer-ai/projects#847).
export function bearerChallenge(request?: Request): string {
  return `${BEARER_CHALLENGE}, resource_metadata="${protectedResourceMetadataUrl("REST", originOf(request))}"`;
}

export type Scope = "read" | "write" | "admin";
// NOTE: `MCP` is an API key presented to the MCP transport (`/api/mcp`): the same credential and
// the same verification as `API_KEY`, recorded apart so the feed says which door an agent used.
export type PrincipalVia = "WEB" | "API_KEY" | "MCP";

// NOTE: Who is calling and what they may do, regardless of HOW they authenticated. Every /api/v1
// handler reads this and nothing else, so a route serves the browser session and an agent's key
// with the same code.
export interface Principal {
  user: PrincipalUser;
  via: PrincipalVia;
  scopes: Scope[];
  // NOTE: The API key this request authenticated with, null for a browser session. Stamped on
  // every activity the request records (`actor_key_id`), so an admin key's actions name the key.
  keyId: bigint | null;
  // NOTE: fazer-ai/projects#190. The OAuth client an MCP request came through, when it carried an
  // OAuth access token instead of a key (`keyId` is then null). Stamped on every activity the
  // request records (`actor_oauth_client_id`), the same way `keyId` is.
  oauthClientId?: bigint | null;
  // NOTE: fazer-ai/projects#887, #1372. An API key minted for the instance operator's MCP tools
  // (`apiKeyPrincipal`), or an MCP OAuth token granted them on the consent screen
  // (`verifyAccessToken`), whose agent's owner is the instance operator now. Never set for a session.
  instanceOperator?: boolean;
  // NOTE: The organization the request acts in (docs/organizations.md, section 2.4). Every write
  // stamps it on the row's `org_id`, never a value from the body. A session's is the one the page
  // names (`resolveSessionOrganization`); a key and an OAuth token carry their own.
  orgId: bigint;
}

export interface JWTPayload {
  userId: string;
  email: string | null;
  role: UserRole;
  // NOTE: the password fingerprint the session was signed under (`passwordFingerprint`).
  pwd?: string;
  // NOTE: fazer-ai/projects#633. How and when the person proved who they are for this session.
  // Absent on a token minted without a method, which is never a recent sign-in.
  auth_method?: SignInMethod;
  auth_time?: number;
  // NOTE: fazer-ai/projects#1548. The session's id, which every extension keeps, and when it began.
  // Absent on a token from before them: see `sessionIdOf`, and its sign-in stands for the start.
  jti?: string;
  start?: number;
  iat?: number;
  exp?: number;
}

// NOTE: "password+code" is a password sign-in that also passed two-step verification; a plain
// "password" one did not, so it proves less once the account turns the second factor on.
// "email" is the code mailed to the address (EMAIL_CODE_LOGIN_ENABLED, fazer-ai/projects#1032), "email+code"
// the same plus the second step: it proves the mailbox, as a password proves the secret, and no more.
const SIGN_IN_METHODS = [
  "password",
  "password+code",
  "email",
  "email+code",
  "google",
  "passkey",
] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

// NOTE: the browser session with what it was signed under: the password fingerprint (what a
// change made from it is checked against again under a lock) and how and when it opened, or null
// when the token does not say. Read by the passkey screens' recent sign-in window.
export interface AuthSession {
  user: AuthUser;
  pwd: string | null;
  signIn: { method: SignInMethod; at: Date } | null;
  // NOTE: fazer-ai/projects#1548. The id a sign-out ends it by.
  sessionId: string;
}

export interface AuthUser {
  id: bigint;
  handle: string;
  kind: UserKind;
  email: string | null;
  name: string | null;
  role: UserRole;
  timezone: string;
  ownerId: bigint | null;
  googleId: string | null;
  googlePictureUrl: string | null;
  photoId: string | null;
}

const SCOPE_ORDER: readonly Scope[] = ["read", "write", "admin"];

// NOTE: A browser session is the whole person in the organization it acts in: read and write, plus
// admin for an owner or admin of that organization (fazer-ai/projects#646, docs/organizations.md
// section 6). `users.role = ADMIN` is the instance operator and adds nothing here: the operator's
// routes check it with `requireOperator`. There is no narrower session; a person who wants a
// narrower credential mints a key.
export function scopesForOrgRole(orgRole: OrgRole | null): Scope[] {
  return isOrganizationAdmin(orgRole)
    ? ["read", "write", "admin"]
    : ["read", "write"];
}

// NOTE: A key never grants more than the human behind it has. Every key belongs to an agent, and
// `ownerOrgRole` is the role of the agent's OWNER in the key's organization: `admin` on a key whose
// owner is not an owner or admin there is simply dropped, so demoting the person narrows every key of
// every one of their agents on the next call, without touching them. An `admin` key with no expiry
// is one the API refuses to mint and the migration capped, so should one exist anyway its `admin` is
// dropped too rather than trusted forever.
export function scopesForApiKey(
  keyScopes: readonly Scope[],
  ownerOrgRole: OrgRole | null,
  expiresAt: Date | null,
): Scope[] {
  const held = SCOPE_ORDER.filter((scope) => keyScopes.includes(scope));
  return isOrganizationAdmin(ownerOrgRole) && expiresAt !== null
    ? held
    : held.filter((s) => s !== "admin");
}

// NOTE: The one place a verified key becomes a principal, shared by the REST guard and the MCP
// transport so the two cannot disagree about what a key may do.
export function apiKeyPrincipal(
  verified: VerifiedApiKey,
  via: Exclude<PrincipalVia, "WEB">,
): Principal {
  return {
    user: toPrincipalUser(verified.user),
    via,
    scopes: scopesForApiKey(
      verified.key.scopes,
      verified.owner.orgRole,
      verified.key.expiresAt,
    ),
    keyId: verified.key.id,
    orgId: verified.key.orgId,
    // NOTE: fazer-ai/projects#887. A key minted for the operator's tools, while its agent's owner is
    // still the instance operator (re-read with the key on every call).
    instanceOperator:
      verified.key.instanceOperator && verified.owner.role === "ADMIN",
  };
}

function toPrincipalUser(user: PrincipalUser): PrincipalUser {
  return {
    id: user.id,
    handle: user.handle,
    name: user.name,
    email: user.email,
    kind: user.kind,
    role: user.role,
    timezone: user.timezone,
    ownerId: user.ownerId,
    googlePictureUrl: user.googlePictureUrl,
    photoId: user.photoId,
  };
}

// NOTE: fazer-ai/projects#648. What the request does once its principal is known runs in the
// principal's organization (src/api/lib/org-context.ts).
export function inItsOrganization<P extends Principal | Promise<Principal>>(
  principal: P,
): P {
  if (principal instanceof Promise)
    return principal.then((p) => inItsOrganization(p)) as P;
  const resolved = principal as Principal;
  setOrganization(resolved.orgId, resolved.user.id);
  return principal;
}

export const authPlugin = new Elysia({ name: "auth" })
  .use(
    jwt({
      name: "jwt",
      secret: config.jwtSecret,
    }),
  )
  .derive({ as: "global" }, ({ jwt, cookie, request, server }) => {
    // NOTE: fazer-ai/projects#693. For one release the session is written under both names, so a
    // replica of the previous release (rolling update, rollback) still recognizes a sign-in or an
    // extension made here. The release after this one stops writing the legacy one.
    const writeSessionCookies = (token: string, maxAge: number): void => {
      for (const name of [sessionCookieName(), LEGACY_COOKIE_NAME])
        cookie[name]?.set({
          ...sessionCookieAttributes(),
          value: token,
          maxAge,
        });
    };
    const readSession = async (): Promise<AuthSession | null> => {
      // NOTE: A malformed, forged or expired token, or one whose subject is not an id, is a genuine
      // "not authenticated" → null (the caller treats it as logged out), and so is any cookie sent
      // with a Bearer header: the Bearer wins on the cookie-only routes too, as in
      // `resolvePrincipal`. The rate limiter reads the request through the same function, so it
      // counts exactly the sessions this accepts.
      const { token, mirrored } = sessionTokenOf(cookie);
      // NOTE: fazer-ai/projects#693. A new-name cookie left without the legacy one was signed out
      // through the previous release (which clears only the legacy name): it is cleared, not used.
      if (!token) expireCookie(cookie[sessionCookieName()]);
      const claims = await sessionClaimsOfRequest(request, token);
      if (claims === null) return null;
      const { userId } = claims;

      // NOTE: A DB failure on this lookup is a TRANSIENT infrastructure problem
      // (the pool reconnecting during a `bun dev --hot` reload, a brief
      // outage), not proof the session is invalid. Throw 503 so the request is
      // retryable instead of returning a null user the client can't tell apart
      // from a real logout (which would bounce it to /login on every blip, and
      // close any WebSocket with the auth-lost code). The client retries /me at
      // boot; see AuthContext.
      let user:
        | (AuthUser & {
            deactivatedAt: Date | null;
            passwordHash: string | null;
            emailVerifiedAt: Date | null;
          })
        | null;
      try {
        user = await prisma.user.findUnique({
          // NOTE: fazer-ai/projects#1548. A session a sign-out ended reads as no user, through a
          // filter on the lookup this read already makes (a NOT EXISTS in the same query).
          where: {
            id: userId,
            endedSessions: { none: { jti: claims.sessionId } },
          },
          select: {
            ...PRINCIPAL_USER_SELECT,
            googleId: true,
            deactivatedAt: true,
            passwordHash: true,
            emailVerifiedAt: true,
          },
        });
      } catch (error) {
        logger.warn(
          { error },
          "Auth user lookup failed; treating as transient",
        );
        throw new ServiceUnavailableError();
      }
      // NOTE: Re-read on every request on purpose: a deactivation takes effect on the next call,
      // not when the cookie expires weeks later. An AGENT row can never hold a session (it has no
      // password and no Google identity), so a cookie naming one is treated as no session at all.
      if (!user || user.deactivatedAt || user.kind === "AGENT") return null;
      // NOTE: fazer-ai/projects#1032 (docs/auth.md, "Account verification"). A pending account signs in
      // nowhere: the login refuses it, and a session that names one (an image from before this release,
      // mid rollout) is no session either.
      if (user.emailVerifiedAt === null) return null;
      // NOTE: a token signed under another password is a revoked session (fazer-ai/projects#632): the
      // reason someone resets a password is usually that a session leaked.
      if (!sessionPasswordMatches(claims.pwd, user.passwordHash)) return null;
      // NOTE: fazer-ai/projects#693. The new name mirrors the legacy session with the same token,
      // so the release that switches the reader to it (#721) signs nobody out. The legacy cookie
      // stays: a replica of the previous release reads only that name.
      if (!mirrored) {
        cookie[sessionCookieName()]?.set({
          ...sessionCookieAttributes(),
          value: token,
          // NOTE: fazer-ai/projects#1548, the token's own end, never a new one.
          ...(claims.expiresAt === null
            ? {}
            : { maxAge: claims.expiresAt - nowInSeconds() }),
        });
      }
      // NOTE: fazer-ai/projects#648. A session acts in organization 1 until the slug routes (S6);
      // the cookie-shaped routes (`/auth/me`) read the person's membership in it.
      setOrganization(DEFAULT_ORGANIZATION_ID, user.id);
      // NOTE: fazer-ai/projects#820. The access record of the Marco Civil for every request a session
      // authenticates, the cookie-only routes (`/auth/me`, two-step, passkeys) and the browser's
      // `/api/v1` alike, once per session and IP in the hour, never awaited and never failing it.
      // NOTE: fazer-ai/projects#1548. Keyed by the session's id, so extending it is no new credential.
      track(recordSessionAccess(user.id, request, server, claims.sessionId));
      const {
        deactivatedAt: _ignored,
        passwordHash: _hash,
        emailVerifiedAt: _verified,
        ...authUser
      } = user;
      const method = SIGN_IN_METHODS.find((m) => m === claims.authMethod);
      return {
        user: authUser,
        pwd: typeof claims.pwd === "string" ? claims.pwd : null,
        signIn:
          method && typeof claims.authTime === "number"
            ? { method, at: new Date(claims.authTime * 1000) }
            : null,
        sessionId: claims.sessionId,
      };
    };
    const readSessionUser = async (): Promise<AuthUser | null> =>
      (await readSession())?.user ?? null;

    // NOTE: One resolution per request, shared by the `requireScope` guard and the handler.
    let principalPromise: Promise<Principal | null> | undefined;
    const resolvePrincipal = (): Promise<Principal | null> => {
      if (!principalPromise) {
        principalPromise = resolvePrincipalOnce();
      }
      return principalPromise;
    };
    // NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). Whatever the credential, an
    // organization the instance operator suspended is refused once the principal names it, before any
    // route runs: 403 `organization_suspended`. A credential that resolves to nobody stays the 401.
    const resolvePrincipalOnce = async (): Promise<Principal | null> => {
      const principal = await resolveCredential();
      // NOTE: fazer-ai/projects#820. The access record of the Marco Civil of a key or an OAuth grant,
      // once per credential and IP in the hour, never awaited and never failing the request; written
      // for an authenticated credential before the suspension refuses it, as for any other refusal
      // past authentication (Codex r1 on #895). A session's is written where the session is read
      // (`readSession`).
      if (principal && principal.via !== "WEB")
        track(recordPrincipalAccess(principal, request, server));
      if (principal) await refuseSuspendedOrganization(principal.orgId);
      return principal;
    };
    const resolveCredential = (): Promise<Principal | null> =>
      (async () => {
        // NOTE: A Bearer header wins outright. Falling back to the cookie when the token is bad
        // would let a stale token in an agent's config silently act as whoever is logged in.
        if (hasBearer(request)) {
          // NOTE: An OAuth access token minted for the REST resource (fazer-ai/projects#455); one
          // minted for the MCP server is refused here like an unknown token. The prefix picks the
          // resolver, so a key never costs an OAuth lookup and the other way around.
          const token = bearerTokenOf(request) ?? "";
          if (isAccessTokenShape(token)) {
            try {
              const principal = await verifyAccessToken(token, "REST");
              return principal ? inItsOrganization(principal) : null;
            } catch (error) {
              logger.warn(
                { error },
                "OAuth token lookup failed; treating as transient",
              );
              throw new ServiceUnavailableError();
            }
          }
          // NOTE: a lookup failure already arrives as ServiceUnavailableError (see
          // api-keys.request.ts), so it maps to 503 here exactly as the cookie path does.
          const verified = await verifiedApiKeyFor(request);
          if (!verified) return null;
          return inItsOrganization(apiKeyPrincipal(verified, "API_KEY"));
        }
        const user = await readSessionUser();
        if (!user) return null;
        // NOTE: fazer-ai/projects#649 (docs/organizations.md, section 2.4). The organization the
        // page names (`X-Organization`, or `org` on what the browser loads by itself), organization
        // 1 for a tab from before the slug routes; a person who is not in it is refused by
        // `RequestOrganizationError`. The role is re-read on every request, so a demotion or a
        // removal acts on the next call.
        const organization = await resolveSessionOrganization(request, user.id);
        setOrganization(organization.orgId, user.id);
        return {
          user: toPrincipalUser(user),
          via: "WEB",
          scopes: scopesForOrgRole(organization.role),
          keyId: null,
          orgId: organization.orgId,
        } satisfies Principal;
      })();

    return {
      // NOTE: `passwordHash` is the hash the session is bound to (fazer-ai/projects#632). A password
      // sign-in passes the hash it just verified, never a re-read: a login that checked the OLD
      // password, racing a reset, must not come out holding a session valid under the NEW one.
      // Left out (a Google sign-in, which proved Google and not a password), it is read from the
      // row, so the session follows whatever password the account has.
      // NOTE: `method` is what the person just proved (fazer-ai/projects#633). Left out, the
      // session is never a recent sign-in, which only ever costs a password prompt.
      async setAuthCookie(
        user: Pick<AuthUser, "id" | "email" | "role">,
        passwordHash?: string | null,
        method?: SignInMethod,
      ) {
        const hash =
          passwordHash !== undefined
            ? passwordHash
            : ((
                await prisma.user.findUnique({
                  where: { id: user.id },
                  select: { passwordHash: true },
                })
              )?.passwordHash ?? null);
        const jti = crypto.randomUUID();
        const start = nowInSeconds();
        const exp = sessionExpiry(start);
        const token = await jwt.sign({
          userId: user.id.toString(),
          email: user.email,
          role: user.role,
          pwd: passwordFingerprint(hash),
          ...(method ? { auth_method: method, auth_time: start } : {}),
          jti,
          start,
          exp,
        });

        writeSessionCookies(token, exp - start);
        // NOTE: fazer-ai/projects#820. Every sign-in is an access record of the Marco Civil.
        track(recordSignIn(user.id, request, server, jti));

        return token;
      },
      // NOTE: fazer-ai/projects#1548. The session, extended when it is due: the same session (id,
      // start, sign-in and password fingerprint), with a later end. Only `/auth/me` calls this, so no
      // other answer, a cached file or the socket's upgrade carries a session cookie. A failure to
      // extend never fails the read.
      async getRenewedAuthUser(): Promise<AuthUser | null> {
        const session = await readSession();
        if (!session) return null;
        // NOTE: a page nobody is looking at must not keep a session alive.
        if (request.headers.has(PAGE_HIDDEN_HEADER)) return session.user;
        const { token } = sessionTokenOf(cookie);
        try {
          const payload = (await jwt.verify(token as string)) as
            | JWTPayload
            | false;
          if (!payload || typeof payload.exp !== "number") return session.user;
          const start =
            payload.start ?? payload.auth_time ?? payload.iat ?? nowInSeconds();
          const exp = sessionExpiry(start);
          if (exp - payload.exp < SESSION_RENEW_AFTER_S) return session.user;
          const { iat: _iat, ...claims } = payload;
          const extended = await jwt.sign({
            ...claims,
            jti: session.sessionId,
            start,
            exp,
          });
          writeSessionCookies(extended, exp - nowInSeconds());
        } catch (error) {
          logger.warn({ error }, "Extending the session failed");
        }
        return session.user;
      },
      // NOTE: fazer-ai/projects#1548. Ends the session the cookie names, so no copy of it, extended or
      // not, signs in again; the person's other sessions are untouched. Null when the cookie names
      // none. A failure to record is a 503, so the caller keeps the cookie and the sign-out is sent
      // again (AuthContext keeps it pending) instead of reporting ended a session that is not.
      async endSession(): Promise<{
        userId: bigint;
        sessionId: string;
      } | null> {
        const claims = await sessionClaimsOf(sessionTokenOf(cookie).token);
        if (!claims) return null;
        const { userId, sessionId } = claims;
        try {
          await prisma.$transaction([
            prisma.endedSession.deleteMany({
              where: { expiresAt: { lte: new Date() } },
            }),
            prisma.endedSession.createMany({
              data: [
                { jti: sessionId, userId, expiresAt: endedSessionKeptUntil() },
              ],
              skipDuplicates: true,
            }),
          ]);
        } catch (error) {
          // NOTE: P2003 is the account gone meanwhile: no session left to end.
          if ((error as { code?: string }).code !== "P2003") {
            logger.warn({ error }, "Ending the session failed");
            throw new ServiceUnavailableError();
          }
        }
        return { userId, sessionId };
      },
      clearAuthCookie() {
        expireCookie(cookie[sessionCookieName()]);
        expireCookie(cookie[LEGACY_COOKIE_NAME]);
      },
      // NOTE: The browser session only. Kept for the /auth routes, which are cookie-shaped by
      // definition; everything under /api/v1 goes through `resolvePrincipal`.
      getAuthUser: readSessionUser,
      getAuthSession: readSession,
      resolvePrincipal,
      // NOTE: For handlers behind `requireScope`, which has already refused the request when there
      // is no principal; the throw is a programming error (a route forgot the guard), never a user
      // condition.
      async requirePrincipal(): Promise<Principal> {
        const principal = await resolvePrincipal();
        if (!principal) {
          throw new Error(
            "requirePrincipal() called on a route without requireScope",
          );
        }
        return principal;
      },
    };
  })
  .macro({
    requireAuth(enabled: boolean) {
      if (!enabled) return;

      return {
        async beforeHandle({ getAuthUser, set }) {
          const user = await getAuthUser();
          if (!user) {
            set.status = 401;
            return { error: translate("errors.unauthorized", "Unauthorized") };
          }
        },
      };
    },
    // NOTE: The instance operator (docs/organizations.md section 2.3): a browser session of a
    // `users.role = ADMIN`, never a key, whatever its scopes. It guards what belongs to the instance
    // (the Admin page, its users and stats, trusting an OAuth client, the job queue) and never grants
    // a view inside an organization; that is the `admin` scope, held by the organization's owners
    // and admins.
    requireOperator(enabled: boolean) {
      if (!enabled) return;

      return {
        async beforeHandle({ getAuthUser, resolvePrincipal, set }) {
          const user = await getAuthUser();
          if (!user) {
            // NOTE: a valid key is told why, like `requireSessionScope`: these routes are the web
            // app's, whatever the key's scopes. An unknown token, or none, is the plain 401.
            const principal = await resolvePrincipal();
            if (principal && principal.via !== "WEB") {
              set.status = 403;
              return {
                error: translate(
                  "errors.sessionRequired",
                  "This is managed from the web app, not with an API key",
                ),
              };
            }
            set.status = 401;
            return { error: translate("errors.unauthorized", "Unauthorized") };
          }
          if (user.role !== "ADMIN") {
            set.status = 403;
            return { error: translate("errors.forbidden", "Forbidden") };
          }
        },
      };
    },
    // NOTE: fazer-ai/projects#649. The person of a browser session, outside any organization: the
    // routes about the person's own memberships (`/me/organizations`, `/me/last-organization`), which
    // someone outside organization 1 reaches from a page with no slug, where the session names no
    // organization and `resolvePrincipal` would answer 409. A key is a 403, as on
    // `requireSessionScope`; nobody is the plain 401.
    requireSessionPerson(enabled: boolean) {
      if (!enabled) return;

      return {
        async beforeHandle({ getAuthUser, resolvePrincipal, set }) {
          if (await getAuthUser()) return;
          // NOTE: no cookie session here, so this resolves a key or a token, never an organization
          // of a session.
          const principal = await resolvePrincipal();
          if (principal && principal.via !== "WEB") {
            set.status = 403;
            return {
              error: translate(
                "errors.sessionRequired",
                "This is managed from the web app, not with an API key",
              ),
            };
          }
          set.status = 401;
          return { error: translate("errors.unauthorized", "Unauthorized") };
        },
      };
    },
    // NOTE: For the routes that manage agents and keys (fazer-ai/projects#80): the person, in the
    // browser, and nothing else. An agent's key cannot create agents or mint keys, whatever its
    // scopes, so a leaked key cannot multiply itself. Same 401 as `requireScope` when nobody is
    // authenticated; a Bearer caller is a 403 that says why.
    // NOTE: fazer-ai/projects#997. The refusals go out through `status(...)`, not `set.status` and a
    // plain object: the Eden treaty reads a macro's plain return as one more shape of the route's
    // SUCCESS, so `{ error }` sat in the 200 of every route behind this guard (the Admin's agents
    // list among them) instead of in its 401 and 403. Same status, body and header on the wire.
    // NOTE: fazer-ai/projects#1615. `keyRefusal` is what a route answers a key with instead, when it has
    // somewhere to send the person.
    requireSessionScope(
      rule:
        | Scope
        | {
            scope: Scope;
            keyRefusal: (
              principal: Principal,
            ) => Promise<{ error: string; code: string; url: string }>;
          },
    ) {
      const { scope, keyRefusal } =
        typeof rule === "string" ? { scope: rule, keyRefusal: null } : rule;
      return {
        async beforeHandle({ resolvePrincipal, set, request, status }) {
          const principal = await resolvePrincipal();
          if (!principal) {
            set.headers["www-authenticate"] = bearerChallenge(request);
            return status(401, {
              error: translate("errors.unauthorized", "Unauthorized"),
            });
          }
          if (principal.via !== "WEB")
            return status(
              403,
              keyRefusal
                ? await keyRefusal(principal)
                : {
                    error: translate(
                      "errors.sessionRequired",
                      "This is managed from the web app, not with an API key",
                    ),
                  },
            );
          if (!principal.scopes.includes(scope))
            return status(403, {
              error: translate("errors.forbidden", "Forbidden"),
            });
        },
      };
    },
    // NOTE: The guard for /api/v1: 401 (with the Bearer challenge) when nobody is authenticated,
    // 403 when the principal lacks the scope. The body of a Bearer refusal is the same whatever
    // failed (unknown token, revoked, expired, deactivated owner), so nothing leaks about which.
    // NOTE: `"any"` is for a route whose rule is not one scope but the resource's own, decided in its
    // service (the exports of fazer-ai/projects#677: the organization's takes `admin`, a personal one
    // `write`, whatever the HTTP verb); it still answers 401 with nobody authenticated.
    requireScope(scope: Scope | "any") {
      return {
        async beforeHandle({ resolvePrincipal, set, request }) {
          const principal = await resolvePrincipal();
          if (!principal) {
            set.status = 401;
            set.headers["www-authenticate"] = bearerChallenge(request);
            return { error: translate("errors.unauthorized", "Unauthorized") };
          }
          if (scope !== "any" && !principal.scopes.includes(scope)) {
            set.status = 403;
            return { error: translate("errors.forbidden", "Forbidden") };
          }
        },
      };
    },
  });
