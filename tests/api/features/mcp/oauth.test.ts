import { describe, expect, test } from "bun:test";
import { validateRedirectUris } from "@/api/features/mcp/oauth/clients";
import {
  authServerMetadata,
  originOf,
  protectedResourceMetadata,
  resourceNamed,
} from "@/api/features/mcp/oauth/metadata";
import {
  consentedScopes,
  coveredByApproval,
  grantableScopes,
  parseScopeParam,
} from "@/api/features/mcp/oauth/scopes";
import {
  effectiveScopes,
  isAccessTokenShape,
} from "@/api/features/mcp/oauth/tokens";
import { parseOriginList } from "@/api/lib/origins";
import config from "@/config";

// NOTE: fazer-ai/projects#190. The pure rules of the MCP server's OAuth; the grant itself (codes,
// rotation, revocation, the agent) is in integration-tests/mcp-oauth.test.ts.

describe("validateRedirectUris", () => {
  test.each([
    ["https", ["https://app.example/callback"]],
    ["http on localhost", ["http://localhost:33418/callback"]],
    ["http on 127.0.0.1", ["http://127.0.0.1:7777/cb"]],
    ["http on [::1]", ["http://[::1]:7777/cb"]],
  ])("accepts %s", (_label, uris) => {
    expect(validateRedirectUris(uris)).toBeNull();
  });

  test.each([
    ["none", []],
    ["http off loopback", ["http://evil.example/cb"]],
    ["a wildcard", ["https://*.example/cb"]],
    ["a fragment", ["https://app.example/cb#x"]],
    ["not a URL", ["not a url"]],
    ["another scheme", ["myapp://callback"]],
  ])("refuses %s", (_label, uris) => {
    expect(validateRedirectUris(uris)).not.toBeNull();
  });
});

describe("scopes", () => {
  // NOTE: the role is the person's in the grant's organization (fazer-ai/projects#646).
  test("an empty request asks for everything the person's role in the organization allows", () => {
    expect(grantableScopes([], "member")).toEqual(["read", "write"]);
    expect(grantableScopes([], null)).toEqual(["read", "write"]);
    expect(grantableScopes([], "admin")).toEqual(["read", "write", "admin"]);
    expect(grantableScopes([], "owner")).toEqual(["read", "write", "admin"]);
  });

  test("admin is never granted to a member, whatever the client asks", () => {
    expect(grantableScopes(["read", "admin"], "member")).toEqual(["read"]);
    expect(grantableScopes(["admin"], "owner")).toEqual(["admin"]);
  });

  test("unknown scopes are dropped, and the parameter splits on any whitespace", () => {
    expect(parseScopeParam(" read\twrite  mcp:read ")).toEqual([
      "read",
      "write",
      "mcp:read",
    ]);
    expect(grantableScopes(["mcp:read"], "owner")).toEqual([]);
  });

  test("a grant keeps admin only while the owner is an owner or admin of its organization", () => {
    expect(effectiveScopes(["read", "write", "admin"], "admin")).toEqual([
      "read",
      "write",
      "admin",
    ]);
    expect(effectiveScopes(["read", "write", "admin"], null)).toEqual([
      "read",
      "write",
    ]);
    expect(effectiveScopes(["read", "write", "admin"], "member")).toEqual([
      "read",
      "write",
    ]);
  });
});

// NOTE: fazer-ai/projects#192. `admin` is granted only when the person ticks it, and a remembered
// answer covers a request that sent no scope without asking again.
describe("opt-in scopes", () => {
  test("approving keeps what is not opt-in and only the ticked opt-in scopes the request carried", () => {
    expect(consentedScopes(["read", "write", "admin"], [])).toEqual([
      "read",
      "write",
    ]);
    expect(consentedScopes(["read", "write", "admin"], ["admin"])).toEqual([
      "read",
      "write",
      "admin",
    ]);
    expect(consentedScopes(["read"], ["admin", "write"])).toEqual(["read"]);
  });

  test("an implicit request is covered without the opt-in scopes and gets the approved ones; an explicit one needs all", () => {
    const all: ("read" | "write" | "admin")[] = ["read", "write", "admin"];
    expect(coveredByApproval(["read", "write"], all, true)).toEqual([
      "read",
      "write",
    ]);
    expect(coveredByApproval(["read", "write", "admin"], all, true)).toEqual(
      all,
    );
    expect(coveredByApproval(["read", "write"], all, false)).toBeNull();
    expect(coveredByApproval(["read"], all, true)).toBeNull();
    expect(coveredByApproval(["read", "write"], ["read"], false)).toEqual([
      "read",
    ]);
  });
});

describe("token shape", () => {
  test("an OAuth access token is told apart from an API key before any lookup", () => {
    expect(isAccessTokenShape(`fzpat_${"a".repeat(43)}`)).toBe(true);
    expect(isAccessTokenShape(`fzp_${"a".repeat(43)}`)).toBe(false);
    expect(isAccessTokenShape(`fzprt_${"a".repeat(43)}`)).toBe(false);
  });
});

describe("metadata", () => {
  const base = config.publicUrl.replace(/\/$/, "");

  test("the authorization server names its endpoints under the MCP path and the three scopes", () => {
    const meta = authServerMetadata();
    expect(meta.issuer).toBe(base);
    expect(meta.authorization_endpoint).toBe(`${base}/api/mcp/oauth/authorize`);
    expect(meta.token_endpoint).toBe(`${base}/api/mcp/oauth/token`);
    expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(meta.scopes_supported).toEqual(["read", "write", "admin"]);
    expect(meta).not.toHaveProperty(
      "authorization_response_iss_parameter_supported",
    );
  });

  test("two protected resources, the MCP endpoint (the default) and the REST API, and nothing else (#455)", () => {
    expect(protectedResourceMetadata().resource).toBe(`${base}/api/mcp`);
    expect(protectedResourceMetadata("REST").resource).toBe(`${base}/api/v1`);
    expect(resourceNamed(undefined)).toBe("MCP");
    expect(resourceNamed(`${base}/api/mcp/`)).toBe("MCP");
    expect(resourceNamed(`${base}/api/v1`)).toBe("REST");
    expect(resourceNamed(`${base}/api/v1/`)).toBe("REST");
    for (const other of [
      `${base}/api/v2`,
      `${base}/api`,
      `${base}/api/v1/tasks`,
      "https://elsewhere.example/api/mcp",
      "https://elsewhere.example/api/v1",
    ])
      expect(`${other}: ${resourceNamed(other)}`).toBe(`${other}: null`);
  });
});

// NOTE: fazer-ai/projects#847. Which origin a request is answered as: the one of the configured
// origins whose host is the request's `Host`, else the canonical.
describe("originOf", () => {
  const withOrigins = (fn: () => void) => {
    const saved = [config.publicUrl, config.publicUrlAliases] as const;
    config.publicUrl = "https://a.test";
    config.publicUrlAliases = ["https://b.test"];
    try {
      fn();
    } finally {
      [config.publicUrl, config.publicUrlAliases] = saved;
    }
  };
  const at = (url: string, headers: Record<string, string> = {}) =>
    new BunRequest(url, { headers });

  test("reads the Host header, in any case, and answers with the configured scheme", () => {
    withOrigins(() => {
      expect(originOf(at("http://internal:3000/x", { host: "B.test" }))).toBe(
        "https://b.test",
      );
      expect(originOf(at("http://b.test/x"))).toBe("https://b.test");
    });
  });

  test("never follows X-Forwarded-Host, and a host outside the list is the canonical", () => {
    withOrigins(() => {
      expect(
        originOf(
          at("http://a.test/x", {
            host: "a.test",
            "x-forwarded-host": "b.test",
          }),
        ),
      ).toBe("https://a.test");
      expect(originOf(at("http://c.test/x", { host: "c.test" }))).toBe(
        "https://a.test",
      );
      // NOTE: the same host on another port is another origin.
      expect(
        originOf(at("http://b.test:8443/x", { host: "b.test:8443" })),
      ).toBe("https://a.test");
      expect(originOf(undefined)).toBe("https://a.test");
    });
  });

  test("PUBLIC_URL_ALIASES takes bare origins only, refused by the variable's name", () => {
    expect(
      parseOriginList(
        " https://b.test/ , https://b.test,http://c.test:8080",
        "PUBLIC_URL_ALIASES",
        "https://x.test",
      ),
    ).toEqual(["https://b.test", "http://c.test:8080"]);
    for (const bad of ["https://b.test/api", "https://*.b.test", "b.test"]) {
      expect(() =>
        parseOriginList(bad, "PUBLIC_URL_ALIASES", "https://x.test"),
      ).toThrow(/^PUBLIC_URL_ALIASES: /);
    }
  });
});
