import { describe, expect, test } from "bun:test";
import { loggedStatus, loggedUrl } from "@/api/lib/logger";

// Regression: the request log used to read `set.status` directly. When a hook answers with a
// `Response` of its own (elysia-rate-limit's beforeHandle), `set.status` stays at 200 while the
// client receives 429, so the log went blind to rate limiting. Nothing about the response the
// client sees changes, which is why this needs its own test.
describe("loggedStatus", () => {
  test("prefers the status of a Response returned by a hook", () => {
    expect(
      loggedStatus(Response.json({ error: "x" }, { status: 429 }), 200),
    ).toBe(429);
  });

  test("falls back to set.status for an ordinary handler return", () => {
    expect(loggedStatus({ ok: true }, 201)).toBe(201);
    expect(loggedStatus(undefined, 404)).toBe(404);
    expect(loggedStatus("plain text", 500)).toBe(500);
  });
});

// NOTE: fazer-ai/projects#705, Codex r13 on #758. A Web Push endpoint is a capability URL: the access
// line keeps the route and drops its value.
describe("loggedUrl", () => {
  test("a push endpoint in the query leaves the access line redacted, the rest untouched", () => {
    const line = loggedUrl(
      "http://localhost/api/v1/me/push?endpoint=https%3A%2F%2Ffcm.googleapis.com%2Ffcm%2Fsend%2Fsecret&x=1",
    );
    expect(line).not.toContain("secret");
    expect(line).toContain("/api/v1/me/push?");
    expect(line).toContain("x=1");
    expect(loggedUrl("http://localhost/api/v1/tasks?q=a")).toBe(
      "http://localhost/api/v1/tasks?q=a",
    );
  });

  // NOTE: fazer-ai/projects#944, Codex r1 on #965.
  test("the operator's account lookup leaves no handle or address in the access line", () => {
    const line = loggedUrl(
      "http://localhost/api/admin/deletions/accounts?q=ana%40example.com",
    );
    expect(line).not.toContain("ana");
    expect(line).toContain("/api/admin/deletions/accounts?q=");
    expect(
      loggedUrl("http://localhost/api/admin/deletions/accounts/?q=%40ana"),
    ).not.toContain("ana");
  });
});
