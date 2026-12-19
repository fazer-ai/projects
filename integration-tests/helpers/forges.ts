import { createHash, randomBytes } from "node:crypto";
import type { ForgeApp } from "@/api/features/forges/forges.settings";
import { forgejoKey, GITHUB_FORGE } from "@/shared/forge-files";

// NOTE: fazer-ai/projects#1235. A forge on a local port, GitHub-shaped or Forgejo-shaped: the OAuth
// token endpoint (code and refresh grants), `/user` and the contents API, with files that each
// account may or may not read. `config.forges` points the app at it, so the whole flow runs without
// a real account or the network.

interface Account {
  login: string;
}

interface StoredFile {
  bytes: Uint8Array;
  // NOTE: the logins that may read it; null is anyone with a valid token (a public file).
  readers: Set<string> | null;
}

export interface FakeForge {
  app: ForgeApp;
  origin: string;
  issueCode: (login: string) => string;
  putFile: (
    owner: string,
    repo: string,
    ref: string,
    path: string,
    content: string | Uint8Array,
    readers?: string[] | null,
  ) => void;
  revokeAll: (login: string) => void;
  expireAccessTokens: () => void;
  refuseRefresh: (on: boolean) => void;
  // NOTE: contents reads per `owner/repo@ref:path`, and how many of them answered 304.
  reads: Map<string, number>;
  notModified: number;
  issuedTokens: string[];
  stop: () => void;
}

// NOTE: the suite's `fetch` is happy-dom's, which runs CORS like a browser: the fake answers the
// preflight and lets the app read every header it sends, the ETag included.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers":
    "authorization, content-type, accept, if-none-match, x-github-api-version",
  "access-control-expose-headers": "etag",
};

// NOTE: happy-dom replaces the global `Response`, which Bun.serve does not take (docs/testing.md).
function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new BunResponse(JSON.stringify(body), {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(init.headers as Record<string, string>),
    },
  });
}

export function startFakeForge(kind: "github" | "forgejo"): FakeForge {
  const codes = new Map<string, Account>();
  const access = new Map<string, { account: Account; expired: boolean }>();
  const refresh = new Map<string, Account>();
  const files = new Map<string, StoredFile>();
  const reads = new Map<string, number>();
  const issuedTokens: string[] = [];
  let refuse = false;
  const state = { notModified: 0 };
  const apiPrefix = kind === "github" ? "" : "/api/v1";

  const issue = (account: Account) => {
    const accessToken = `fake-access-${randomBytes(9).toString("hex")}`;
    access.set(accessToken, { account, expired: false });
    issuedTokens.push(accessToken);
    const answer: Record<string, unknown> = {
      access_token: accessToken,
      token_type: "bearer",
    };
    if (kind === "forgejo") {
      const refreshToken = `fake-refresh-${randomBytes(9).toString("hex")}`;
      refresh.set(refreshToken, account);
      issuedTokens.push(refreshToken);
      answer.refresh_token = refreshToken;
      answer.expires_in = 3600;
    }
    return answer;
  };

  const tokenOf = (request: Request) => {
    const header = request.headers.get("authorization") ?? "";
    const token = header.replace(/^(Bearer|token)\s+/i, "");
    const entry = access.get(token);
    return entry && !entry.expired ? entry.account : null;
  };

  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method === "OPTIONS")
        return new BunResponse(null, { status: 204, headers: CORS });
      if (url.pathname === "/login/oauth/access_token") {
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") === "refresh_token") {
          const account = refresh.get(form.get("refresh_token") ?? "");
          if (!account || refuse)
            return jsonResponse({ error: "invalid_grant" }, { status: 400 });
          refresh.delete(form.get("refresh_token") ?? "");
          return jsonResponse(issue(account));
        }
        const account = codes.get(form.get("code") ?? "");
        if (!account)
          return jsonResponse({ error: "bad_code" }, { status: 400 });
        codes.delete(form.get("code") ?? "");
        return jsonResponse(issue(account));
      }
      if (url.pathname === `${apiPrefix}/user`) {
        const account = tokenOf(request);
        if (!account)
          return new BunResponse("", { status: 401, headers: CORS });
        return jsonResponse({ login: account.login });
      }
      const match = new RegExp(
        `^${apiPrefix}/repos/([^/]+)/([^/]+)/contents/(.+)$`,
      ).exec(url.pathname);
      if (match) {
        const account = tokenOf(request);
        if (!account)
          return new BunResponse("", { status: 401, headers: CORS });
        const [, owner, repo, rawPath] = match;
        const path = decodeURIComponent(rawPath ?? "");
        const ref = url.searchParams.get("ref") ?? "";
        const key = `${owner}/${repo}@${ref}:${path}`;
        const file = files.get(key);
        if (!file) return new BunResponse("", { status: 404, headers: CORS });
        if (file.readers && !file.readers.has(account.login))
          return new BunResponse("", {
            status: kind === "github" ? 404 : 403,
            headers: CORS,
          });
        reads.set(key, (reads.get(key) ?? 0) + 1);
        const etag = `"${createHash("sha1").update(file.bytes).digest("hex")}"`;
        if (request.headers.get("if-none-match") === etag) {
          state.notModified++;
          return new BunResponse(null, {
            status: 304,
            headers: { ...CORS, etag },
          });
        }
        return jsonResponse(
          {
            type: "file",
            size: file.bytes.byteLength,
            encoding: "base64",
            content: Buffer.from(file.bytes).toString("base64"),
          },
          { headers: { etag } },
        );
      }
      return new BunResponse("", { status: 404, headers: CORS });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const app: ForgeApp =
    kind === "github"
      ? {
          key: GITHUB_FORGE,
          kind,
          label: "GitHub",
          webOrigin: origin,
          apiBase: origin,
          clientId: "gh-client",
          clientSecret: "gh-secret",
        }
      : {
          key: forgejoKey(`127.0.0.1:${server.port}`),
          kind,
          label: `Forgejo ${server.port}`,
          webOrigin: origin,
          apiBase: `${origin}/api/v1`,
          clientId: "fj-client",
          clientSecret: "fj-secret",
        };

  return {
    app,
    origin,
    issueCode: (login) => {
      const code = `code-${randomBytes(6).toString("hex")}`;
      codes.set(code, { login });
      return code;
    },
    putFile: (owner, repo, ref, path, content, readers = null) => {
      files.set(`${owner}/${repo}@${ref}:${path}`, {
        bytes:
          typeof content === "string"
            ? new TextEncoder().encode(content)
            : content,
        readers: readers ? new Set(readers) : null,
      });
    },
    revokeAll: (login) => {
      for (const [token, entry] of access) {
        if (entry.account.login === login) access.delete(token);
      }
      for (const [token, account] of refresh) {
        if (account.login === login) refresh.delete(token);
      }
    },
    expireAccessTokens: () => {
      for (const entry of access.values()) entry.expired = true;
    },
    refuseRefresh: (on) => {
      refuse = on;
    },
    reads,
    get notModified() {
      return state.notModified;
    },
    issuedTokens,
    stop: () => server.stop(true),
  };
}
