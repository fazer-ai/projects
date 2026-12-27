import { randomBytes } from "node:crypto";
import { signActionToken, verifyActionToken } from "@/api/lib/action-token";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import {
  type ForgeDirectory,
  type ForgeFileRef,
  isMarkdownPath,
  parseForgeFileUrl,
  refCandidates,
} from "@/shared/forge-files";
import type { ForgeApp } from "./forges.settings";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). A person connects their own account on each forge
// the installation configured, and a file a task links to is read, when its card opens, with the
// account of whoever opens it. Nothing read is stored: an in-memory cache keyed by the person keeps
// the last answer and its ETag, so reading again asks the forge whether it changed.

const STATE_PURPOSE = "forge-oauth-state";
const STATE_TTL_SECONDS = 600;
const FORGE_TIMEOUT_MS = 10_000;

interface Credentials {
  accessToken: string;
  refreshToken?: string;
  // NOTE: epoch ms; absent for a token that does not expire (a GitHub OAuth app's).
  expiresAt?: number;
}

export class ForgeError extends Error {
  constructor(
    public code:
      | "unknownForge"
      | "badState"
      | "exchangeFailed"
      | "notConnected"
      | "unreachable",
    message?: string,
  ) {
    super(message ?? code);
  }
}

function apps(): ForgeApp[] {
  return config.forges.apps;
}

export function forgeApp(key: string): ForgeApp | null {
  return apps().find((a) => a.key === key) ?? null;
}

// NOTE: what `/auth/me` tells the client: the forges that are on, and the origin of each one's links.
export function forgeDirectory(): ForgeDirectory {
  const github = apps().find((a) => a.kind === "github");
  return {
    github: github ? { origin: github.webOrigin } : null,
    forgejo: apps()
      .filter((a) => a.kind === "forgejo")
      .map((a) => ({ key: a.key, origin: a.webOrigin, label: a.label })),
  };
}

function callbackUrl(app: ForgeApp): string {
  return `${config.publicUrl.replace(/\/+$/, "")}/api/forges/${encodeURIComponent(app.key)}/callback`;
}

// NOTE: only a path of this app, so the callback never sends the browser anywhere else.
export function safeReturnPath(raw: string | undefined | null): string {
  const fallback = "/settings/profile";
  if (!raw?.startsWith("/")) return fallback;
  const own = new URL(config.publicUrl).origin;
  let url: URL;
  try {
    url = new URL(raw.slice(0, 2000), own);
  } catch {
    return fallback;
  }
  // NOTE: decided on the resolved address, never on the text: `/.//host` and `/a/..//host` start with a
  // single slash and resolve to the path `//host`, which a browser follows to another site when it
  // comes back in `Location`. The same rule as the client's `resolveSafeRedirect`.
  if (url.origin !== own || url.pathname.startsWith("//")) return fallback;
  return `${url.pathname}${url.search}${url.hash}`;
}

export async function authorizeUrl(
  app: ForgeApp,
  userId: bigint,
  returnTo: string,
): Promise<string> {
  const person = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordUnproven: true },
  });
  const state = await signActionToken(
    STATE_PURPOSE,
    {
      sub: userId.toString(),
      forge: app.key,
      // NOTE: whether the account's password was still an invite's unproven one when the connection
      // started: the save refuses once that changed (Codex r3 on #1246).
      u: person?.passwordUnproven ? 1 : 0,
      r: safeReturnPath(returnTo),
      n: randomBytes(12).toString("base64url"),
    },
    STATE_TTL_SECONDS,
  );
  const params = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: callbackUrl(app),
    state,
  });
  if (app.kind === "github") {
    // NOTE: `repo` is the only GitHub OAuth scope that reads a private repository; GitHub has no
    // read-only one for OAuth apps. The token never leaves the server and is only used to read.
    params.set("scope", "repo");
    params.set("allow_signup", "false");
    return `${app.webOrigin}/login/oauth/authorize?${params}`;
  }
  params.set("response_type", "code");
  params.set("scope", "read:repository read:user");
  return `${app.webOrigin}/login/oauth/authorize?${params}`;
}

async function postForm(
  url: string,
  body: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(body).toString(),
      signal: AbortSignal.timeout(FORGE_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn(
      { host: new URL(url).host, error: String(error) },
      "Forge token endpoint unreachable",
    );
    return null;
  }
  if (!response.ok) {
    logger.warn(
      { host: new URL(url).host, status: response.status },
      "Forge token endpoint refused",
    );
    return null;
  }
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function credentialsOf(
  answer: Record<string, unknown> | null,
  now: number,
): Credentials | null {
  if (
    !answer ||
    typeof answer.access_token !== "string" ||
    !answer.access_token
  )
    return null;
  const out: Credentials = { accessToken: answer.access_token };
  if (typeof answer.refresh_token === "string" && answer.refresh_token)
    out.refreshToken = answer.refresh_token;
  if (typeof answer.expires_in === "number" && answer.expires_in > 0)
    out.expiresAt = now + answer.expires_in * 1000;
  return out;
}

function tokenUrl(app: ForgeApp): string {
  return `${app.webOrigin}/login/oauth/access_token`;
}

async function forgeGet(
  app: ForgeApp,
  path: string,
  token: string,
  etag?: string,
): Promise<Response | null> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `${app.kind === "github" ? "Bearer" : "token"} ${token}`,
  };
  if (app.kind === "github") headers["X-GitHub-Api-Version"] = "2022-11-28";
  if (etag) headers["If-None-Match"] = etag;
  try {
    // NOTE: `no-store`: the revalidation is ours (`If-None-Match`, per person). A fetch with an HTTP
    // cache of its own would hand one person's answer to another asking the same address.
    return await fetch(`${app.apiBase}${path}`, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(FORGE_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn(
      { forge: app.key, error: String(error) },
      "Forge API unreachable",
    );
    return null;
  }
}

// NOTE: where a callback that failed sends the person back: the page in a state this server signed for
// them and this forge, otherwise Profile. A failure has nothing else that names the page (and its
// organization) the connection started from.
export async function returnPathOfState(
  app: ForgeApp,
  userId: bigint,
  state: string | undefined,
  { now = Date.now() }: { now?: number } = {},
): Promise<string> {
  if (!state) return "/settings/profile";
  const claims = await verifyActionToken(STATE_PURPOSE, state, { now });
  if (!claims || claims.sub !== userId.toString() || claims.forge !== app.key)
    return "/settings/profile";
  return safeReturnPath(typeof claims.r === "string" ? claims.r : null);
}

export async function completeConnection(
  app: ForgeApp,
  userId: bigint,
  code: string,
  state: string,
  { now = Date.now() }: { now?: number } = {},
): Promise<{ returnTo: string }> {
  const claims = await verifyActionToken(STATE_PURPOSE, state, { now });
  if (!claims || claims.sub !== userId.toString() || claims.forge !== app.key) {
    throw new ForgeError("badState");
  }
  const body: Record<string, string> = {
    client_id: app.clientId,
    client_secret: app.clientSecret,
    code,
    redirect_uri: callbackUrl(app),
  };
  if (app.kind === "forgejo") body.grant_type = "authorization_code";
  const credentials = credentialsOf(await postForm(tokenUrl(app), body), now);
  if (!credentials) throw new ForgeError("exchangeFailed");
  const who = await forgeGet(app, "/user", credentials.accessToken);
  let login = "";
  if (who?.ok) {
    const data = (await who.json().catch(() => null)) as {
      login?: unknown;
    } | null;
    if (typeof data?.login === "string") login = data.login.slice(0, 255);
  }
  if (!login) throw new ForgeError("exchangeFailed");
  // NOTE: the exchange took a while; under the person's row lock (the one the owner's proof in
  // `dropUnprovenCredentials` and the account erasure take), the account has to be the one that
  // started the connection, or a connection those just deleted would come back (Codex r3 on #1246).
  const startedUnproven = claims.u === 1;
  const saved = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;
    const row = await tx.user.findUnique({
      where: { id: userId },
      select: { kind: true, deactivatedAt: true, passwordUnproven: true },
    });
    if (
      row?.kind !== "HUMAN" ||
      row.deactivatedAt ||
      row.passwordUnproven !== startedUnproven
    )
      return false;
    await tx.forgeConnection.upsert({
      where: { userId_forge: { userId, forge: app.key } },
      create: {
        userId,
        forge: app.key,
        accountLogin: login,
        credentials: encryptJson(credentials),
      },
      update: {
        accountLogin: login,
        credentials: encryptJson(credentials),
        invalidAt: null,
      },
    });
    return true;
  });
  if (!saved) throw new ForgeError("badState");
  forgetCachedFor(userId, app.key);
  return {
    returnTo: typeof claims.r === "string" ? claims.r : "/settings/profile",
  };
}

export async function listConnections(userId: bigint) {
  const rows = await prisma.forgeConnection.findMany({
    where: { userId },
    select: { forge: true, accountLogin: true, invalidAt: true },
  });
  return apps().map((app) => {
    const row = rows.find((r) => r.forge === app.key);
    return {
      forge: app.key,
      kind: app.kind,
      label: app.label,
      origin: app.webOrigin,
      connected: row !== undefined,
      login: row?.accountLogin ?? null,
      needsReconnect: row?.invalidAt != null,
    };
  });
}

export async function disconnect(userId: bigint, forge: string) {
  await prisma.forgeConnection.deleteMany({ where: { userId, forge } });
  forgetCachedFor(userId, forge);
}

// NOTE: the token to read with, refreshed when it expired and the forge issued a refresh token. A
// refused refresh, like a refused token, marks the connection invalid.
type UsableToken = { token: string } | "notConnected" | "reconnect";

// NOTE: one refresh at a time per connection. A Forgejo refresh token works once
// (INVALIDATE_REFRESH_TOKENS), so two cards that come into view together and both refresh would get
// one refusal and mark the connection invalid; the second waits for the first and reads its result.
const refreshing = new Map<string, Promise<UsableToken>>();

async function usableToken(
  app: ForgeApp,
  userId: bigint,
  now: number,
): Promise<UsableToken> {
  const key = `${userId}:${app.key}`;
  const running = refreshing.get(key);
  if (running) return running;
  const attempt = readOrRefreshToken(app, userId, now);
  refreshing.set(key, attempt);
  try {
    return await attempt;
  } finally {
    if (refreshing.get(key) === attempt) refreshing.delete(key);
  }
}

async function readOrRefreshToken(
  app: ForgeApp,
  userId: bigint,
  now: number,
): Promise<UsableToken> {
  const row = await prisma.forgeConnection.findUnique({
    where: { userId_forge: { userId, forge: app.key } },
  });
  if (!row) return "notConnected";
  if (row.invalidAt) return "reconnect";
  let credentials: Credentials;
  try {
    credentials = decryptJson<Credentials>(row.credentials);
  } catch {
    await markInvalid(row.id, now);
    return "reconnect";
  }
  if (
    credentials.expiresAt === undefined ||
    credentials.expiresAt > now + 30_000
  )
    return { token: credentials.accessToken };
  if (!credentials.refreshToken) {
    await markInvalid(row.id, now);
    return "reconnect";
  }
  const refreshed = credentialsOf(
    await postForm(tokenUrl(app), {
      client_id: app.clientId,
      client_secret: app.clientSecret,
      grant_type: "refresh_token",
      refresh_token: credentials.refreshToken,
    }),
    now,
  );
  if (!refreshed) {
    // NOTE: another process may have spent this refresh token first and stored its result: read
    // with that one instead of invalidating a connection that just renewed.
    const latest = await prisma.forgeConnection.findUnique({
      where: { id: row.id },
    });
    if (latest && !latest.invalidAt) {
      try {
        const stored = decryptJson<Credentials>(latest.credentials);
        if (
          stored.refreshToken !== credentials.refreshToken &&
          (stored.expiresAt === undefined || stored.expiresAt > now + 30_000)
        )
          return { token: stored.accessToken };
      } catch {}
    }
    await markInvalid(row.id, now);
    return "reconnect";
  }
  if (!refreshed.refreshToken)
    refreshed.refreshToken = credentials.refreshToken;
  // NOTE: the row may have gone while the refresh ran (a disconnect, the owner's proof, an erasure):
  // its tokens are not used, and nothing is written back (Codex r3 on #1246).
  const { count } = await prisma.forgeConnection.updateMany({
    where: { id: row.id },
    data: { credentials: encryptJson(refreshed) },
  });
  if (count === 0) return "reconnect";
  return { token: refreshed.accessToken };
}

async function markInvalid(id: bigint, now: number) {
  await prisma.forgeConnection.updateMany({
    where: { id, invalidAt: null },
    data: { invalidAt: new Date(now) },
  });
}

export type ForgeFileAnswer =
  | {
      status: "ok";
      forge: string;
      label: string;
      owner: string;
      repo: string;
      ref: string;
      path: string;
      markdown: boolean;
      content: string;
      webUrl: string;
    }
  | {
      status:
        | "notConnected"
        | "noAccess"
        | "reconnect"
        | "binary"
        | "tooLarge"
        | "notAFile"
        | "unreachable";
      forge: string;
      label: string;
      webUrl: string;
    }
  | { status: "unsupported" };

interface CacheEntry {
  etag: string;
  answer: Extract<ForgeFileAnswer, { status: "ok" }>;
  candidate: { ref: string; path: string };
}

// NOTE: per person, per address. Bounded, oldest out first. Only an answer the person could read is
// kept, and only for that person.
const CACHE_MAX = 500;
const cache = new Map<string, CacheEntry>();

function cacheKey(userId: bigint, url: string) {
  return `${userId}\u0000${url}`;
}

function remember(key: string, entry: CacheEntry) {
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function forgetCachedFor(userId: bigint, forge: string) {
  const prefix = `${userId}\u0000`;
  for (const [key, entry] of cache) {
    if (key.startsWith(prefix) && entry.answer.forge === forge)
      cache.delete(key);
  }
}

export function clearForgeFileCache() {
  cache.clear();
}

function contentsPath(
  ref: ForgeFileRef,
  candidate: { ref: string; path: string },
) {
  const path = candidate.path.split("/").map(encodeURIComponent).join("/");
  return `/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/contents/${path}?ref=${encodeURIComponent(candidate.ref)}`;
}

// NOTE: text the app shows: valid UTF-8 with no NUL. Anything else is a binary file.
function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function readForgeFile(
  userId: bigint,
  url: string,
  { now = Date.now() }: { now?: number } = {},
): Promise<ForgeFileAnswer> {
  const ref = parseForgeFileUrl(url, forgeDirectory());
  if (!ref) return { status: "unsupported" };
  const app = forgeApp(ref.forge);
  if (!app) return { status: "unsupported" };
  const base = { forge: app.key, label: app.label, webUrl: ref.url };
  const token = await usableToken(app, userId, now);
  if (token === "notConnected") return { status: "notConnected", ...base };
  if (token === "reconnect") return { status: "reconnect", ...base };

  const key = cacheKey(userId, ref.url);
  const cached = cache.get(key);
  const candidates = cached ? [cached.candidate] : refCandidates(ref);
  for (const candidate of candidates) {
    const response = await forgeGet(
      app,
      contentsPath(ref, candidate),
      token.token,
      cached?.etag,
    );
    if (!response) return { status: "unreachable", ...base };
    if (response.status === 304 && cached) {
      remember(key, cached);
      return cached.answer;
    }
    if (response.status === 401) {
      const row = await prisma.forgeConnection.findUnique({
        where: { userId_forge: { userId, forge: app.key } },
        select: { id: true },
      });
      if (row) await markInvalid(row.id, now);
      cache.delete(key);
      return { status: "reconnect", ...base };
    }
    if (response.status === 404 || response.status === 403) continue;
    if (!response.ok) {
      logger.warn(
        { forge: app.key, status: response.status },
        "Forge answered a file read with an unexpected status",
      );
      return { status: "unreachable", ...base };
    }
    const data = (await response.json().catch(() => null)) as {
      type?: unknown;
      size?: unknown;
      encoding?: unknown;
      content?: unknown;
    } | null;
    if (!data || Array.isArray(data) || data.type !== "file") {
      return { status: "notAFile", ...base };
    }
    if (typeof data.size === "number" && data.size > config.forges.maxBytes) {
      cache.delete(key);
      return { status: "tooLarge", ...base };
    }
    if (data.encoding !== "base64" || typeof data.content !== "string") {
      // NOTE: GitHub leaves `content` out above 1 MB; past our own cap anyway.
      return { status: "tooLarge", ...base };
    }
    const bytes = Buffer.from(data.content, "base64");
    if (bytes.byteLength > config.forges.maxBytes) {
      return { status: "tooLarge", ...base };
    }
    const text = textOf(bytes);
    if (text === null) {
      cache.delete(key);
      return { status: "binary", ...base };
    }
    const answer = {
      status: "ok" as const,
      ...base,
      owner: ref.owner,
      repo: ref.repo,
      ref: candidate.ref,
      path: candidate.path,
      markdown: isMarkdownPath(candidate.path),
      content: text,
    };
    const etag = response.headers.get("etag");
    if (etag) remember(key, { etag, answer, candidate });
    else cache.delete(key);
    return answer;
  }
  cache.delete(key);
  // NOTE: a cached split that is now a 404 may be a branch renamed: try every split once more.
  if (cached) return readForgeFile(userId, url, { now });
  // NOTE: a 404 and a 403 read the same to the person: a forge answers 404 for a private repository
  // the account cannot see, so the two cannot be told apart anyway.
  return { status: "noAccess", ...base };
}
