import { describe, expect, test } from "bun:test";
import { keyRouteMatcher } from "@/api/lib/public-api-cors";

// NOTE: fazer-ai/projects#987. Which `/api/v1` routes answer CORS, read from each route's declared
// security. A table of our own, so the overlaps the real one does not happen to have are covered.
const session = { detail: { security: [{ sessionCookie: [] }] } };
const bearer = { detail: { security: [{ bearerToken: [] }] } };
const open = { detail: { security: [] } };

const isKeyRoute = keyRouteMatcher([
  { method: "GET", path: "/api/v1/things/:id" },
  { method: "GET", path: "/api/v1/things/mine", hooks: session },
  { method: "POST", path: "/api/v1/things/" },
  { method: "GET", path: "/api/v1/explicit", hooks: bearer },
  { method: "GET", path: "/api/v1/public", hooks: open },
  { method: "GET", path: "/api/auth/me" },
  { method: "OPTIONS", path: "/api/v1/*" },
]);

describe("keyRouteMatcher", () => {
  test("a route that declares nothing inherits cookie-or-Bearer and is a key route; one naming the Bearer is too", () => {
    expect(isKeyRoute("GET", "/api/v1/things/12")).toBe(true);
    expect(isKeyRoute("GET", "/api/v1/explicit")).toBe(true);
  });

  test("a session-only route, or a public one, is not", () => {
    expect(isKeyRoute("GET", "/api/v1/public")).toBe(false);
  });

  test("a path two templates answer is a key route only when both are", () => {
    expect(isKeyRoute("GET", "/api/v1/things/mine")).toBe(false);
  });

  test("the method decides, HEAD rides on GET, and a group index answers with or without its slash", () => {
    expect(isKeyRoute("POST", "/api/v1/things/12")).toBe(false);
    expect(isKeyRoute("HEAD", "/api/v1/things/12")).toBe(true);
    expect(isKeyRoute("POST", "/api/v1/things")).toBe(true);
    expect(isKeyRoute("POST", "/api/v1/things/")).toBe(true);
  });

  test("nothing outside /api/v1, nothing unrouted, and never the OPTIONS catch-all", () => {
    expect(isKeyRoute("GET", "/api/auth/me")).toBe(false);
    expect(isKeyRoute("GET", "/api/v1/nope/1/2")).toBe(false);
    expect(isKeyRoute("OPTIONS", "/api/v1/anything")).toBe(false);
  });
});
