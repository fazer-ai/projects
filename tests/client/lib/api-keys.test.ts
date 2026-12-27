import { describe, expect, mock, test } from "bun:test";
import type { ApiKeyCreateInput } from "@/client/components/api-keys/ApiKeyCreateModal";
import {
  type ApiKeyCreatePost,
  mcpOAuthAddCommand,
  resolveMcpOrigin,
  submitApiKeyCreate,
} from "@/client/lib/api-keys";
import i18n from "@/client/lib/i18n";

const t = i18n.getFixedT("en");

// NOTE: review found the MCP command built from `window.location.origin` (the address THIS
// browser happened to reach the app by), instead of the server's own configured PUBLIC_URL: behind
// a reverse proxy, a different local port in dev, or any address that is not the canonical one,
// the pasted command carried a host that would not work the next time.
describe("resolveMcpOrigin", () => {
  test("prefers the server's publicUrl over the browser's own origin", () => {
    expect(resolveMcpOrigin("https://canonical.example.com")).toBe(
      "https://canonical.example.com",
    );
  });

  test("falls back to window.location.origin only when publicUrl has not arrived yet", () => {
    expect(resolveMcpOrigin(undefined)).toBe(window.location.origin);
    expect(resolveMcpOrigin("")).toBe(window.location.origin);
  });
});

// NOTE: fazer-ai/projects#190. Signing in needs no header and no variable, and `-s user` keeps the
// server visible from every directory, not only the one the command ran in.
describe("mcpOAuthAddCommand", () => {
  test("adds the server for every directory, with no header for the sign-in to replace", () => {
    expect(mcpOAuthAddCommand("https://projects.fazer.ai/")).toBe(
      "claude mcp add --transport http -s user projects https://projects.fazer.ai/api/mcp",
    );
    expect(mcpOAuthAddCommand("https://projects.fazer.ai")).not.toContain(
      "--header",
    );
  });
});

const INPUT: ApiKeyCreateInput = { name: "laptop", scopes: ["read", "write"] };

describe("submitApiKeyCreate", () => {
  // NOTE: the header is built HERE, not by the caller, which is exactly the class of bug review
  // found: the admin-for-agent screen built its own `post` call and never attached the header at
  // all, so a retry after a lost response minted a second live credential for the agent.
  test("forwards the Idempotency-Key header to `post`, unchanged", async () => {
    const post = mock<ApiKeyCreatePost>(async () => ({
      data: { id: "1", prefix: "fzp_abcdefghijkl", token: "fzp_secret" },
      error: null,
    }));

    const result = await submitApiKeyCreate(post, INPUT, "key-1", t, "failed");

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(INPUT, {
      headers: { "idempotency-key": "key-1" },
    });
    expect(result).toEqual({
      ok: true,
      key: { id: "1", prefix: "fzp_abcdefghijkl", token: "fzp_secret" },
    });
  });

  test("a 409 (Idempotency-Key still in flight) is reported as retryable", async () => {
    const post = mock<ApiKeyCreatePost>(async () => ({
      data: null,
      error: {
        status: 409,
        value: {
          error: "A request with this Idempotency-Key is still in progress",
        },
      },
    }));

    const result = await submitApiKeyCreate(post, INPUT, "key-1", t, "failed");

    expect(result).toEqual({
      ok: false,
      message: "A request with this Idempotency-Key is still in progress",
      retryable: true,
    });
  });

  // NOTE: the rate limiter fronts every /api path and answers 429 in its own onBeforeHandle, before
  // the request ever reaches the ledger; a retry that lost its first response could hit this on the
  // way back in, and it is exactly as "no decision was made" as a network failure.
  test("a 429 (rate limited before reaching the ledger) is reported as retryable", async () => {
    const post = mock<ApiKeyCreatePost>(async () => ({
      data: null,
      error: { status: 429, value: { error: "Rate limit exceeded" } },
    }));

    const result = await submitApiKeyCreate(post, INPUT, "key-1", t, "failed");

    expect(result).toEqual({
      ok: false,
      message: "failed",
      retryable: true,
    });
  });

  test("a 422 (Idempotency-Key reused for a different request) is final", async () => {
    const post = mock<ApiKeyCreatePost>(async () => ({
      data: null,
      error: { status: 422, value: { error: "reused" } },
    }));

    const result = await submitApiKeyCreate(post, INPUT, "key-1", t, "failed");

    expect(result).toEqual({ ok: false, message: "reused", retryable: false });
  });

  test("no error body at all falls back to the caller's message", async () => {
    const post = mock<ApiKeyCreatePost>(async () => ({
      data: null,
      error: null,
    }));

    const result = await submitApiKeyCreate(post, INPUT, "key-1", t, "failed");

    expect(result).toEqual({ ok: false, message: "failed", retryable: true });
  });
});
