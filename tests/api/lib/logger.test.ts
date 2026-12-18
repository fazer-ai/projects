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

// NOTE: fazer-ai/projects#705 (a Web Push endpoint is a capability URL), #944 (the account lookup's
// `q` names a person) and #1217 (every other value too): the access line keeps the route and the
// parameter names and drops every value.
describe("loggedUrl", () => {
  test("every query value leaves the access line, and each name stays once", () => {
    const line = loggedUrl(
      "http://localhost/api/v1/me/push?endpoint=https%3A%2F%2Ffcm.googleapis.com%2Ffcm%2Fsend%2Fsecret&x=1&x=2",
    );
    expect(line).toBe("http://localhost/api/v1/me/push?endpoint=…&x=…");
    expect(loggedUrl("http://localhost/api/v1/tasks?q=ana")).toBe(
      "http://localhost/api/v1/tasks?q=…",
    );
  });

  test("the operator's account lookup leaves no handle or address in the access line", () => {
    expect(
      loggedUrl("http://localhost/api/admin/deletions/accounts/?q=%40ana"),
    ).not.toContain("ana");
  });

  test("a URL without a query is logged as it came, and one the parser refuses up to its query", () => {
    expect(loggedUrl("http://localhost/api/v1/tasks")).toBe(
      "http://localhost/api/v1/tasks",
    );
    expect(loggedUrl("not a url?token=segredo")).toBe("not a url");
  });
});

// NOTE: fazer-ai/projects#1223, from fullstack-master#934. A request that failed the schema may carry
// the rejected value in a path parameter.
test("loggedUrl with a route logs the registered path, not the one sent", () => {
  expect(
    loggedUrl(
      "http://localhost/api/admin/organizations/rejected/suspension?page=2",
      "/api/admin/organizations/:id/suspension",
    ),
  ).toBe("http://localhost/api/admin/organizations/:id/suspension?page=…");
});
