import { describe, expect, test } from "bun:test";
import { setupPrismaMock } from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const { routeTemplate } = await import("@/api/lib/error-reporting");
const app = (await import("@/app")).default;

// NOTE: Codex r7 on #639. An error report is tagged with the route a request matched, never the
// path it carried: the OAuth consent path holds a token the app stores only as a hash.
describe("routeTemplate", () => {
  test("the consent token never reaches the tag, only the route's template", () => {
    const tag = routeTemplate(
      "/api/mcp/oauth/consent/TOKEN-2f9c1d",
      "GET",
      app.routes,
    );
    expect(tag).toBe("/api/mcp/oauth/consent/:req");
    expect(tag).not.toContain("TOKEN");
  });

  test("the route with more literal segments wins over a parameter in the same place", () => {
    const routes = [
      { method: "GET", path: "/api/v1/tasks/:id" },
      { method: "GET", path: "/api/v1/tasks/trash" },
    ];
    expect(routeTemplate("/api/v1/tasks/trash", "GET", routes)).toBe(
      "/api/v1/tasks/trash",
    );
    expect(routeTemplate("/api/v1/tasks/123", "GET", routes)).toBe(
      "/api/v1/tasks/:id",
    );
  });

  test("another method, a longer path or no route at all is `unmatched`, never the path", () => {
    const routes = [{ method: "GET", path: "/api/v1/tasks/:id" }];
    expect(routeTemplate("/api/v1/tasks/123", "POST", routes)).toBe(
      "unmatched",
    );
    expect(routeTemplate("/api/v1/tasks/123/secret", "GET", routes)).toBe(
      "unmatched",
    );
    expect(routeTemplate("/api/secret-token", "GET", [])).toBe("unmatched");
  });

  test("a trailing wildcard matches what is below it", () => {
    const routes = [{ method: "GET", path: "/api/files/*" }];
    expect(routeTemplate("/api/files/a/b/c", "GET", routes)).toBe(
      "/api/files/*",
    );
  });
});
