import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { highlightWorkerHandler } from "@/api/lib/highlight-worker";
import { applyStaticCacheControl } from "@/api/lib/static-cache";

// NOTE: fazer-ai/projects#304. Mounted with the app's real cache hook, which would otherwise give a
// `.js` path a day of max-age.
function serve(dev: boolean) {
  const app = new Elysia()
    .onAfterHandle(applyStaticCacheControl)
    .get("/highlight-worker.js", highlightWorkerHandler({ dev }));
  return app.handle(new Request("http://localhost/highlight-worker.js"));
}

describe("/highlight-worker.js", () => {
  test("in development, the worker built from source: one classic script, revalidated", async () => {
    const response = await serve(true);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/javascript");
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const script = await response.text();
    expect(script).toContain("onmessage");
    expect(script).toContain("csharp");
    expect(script).not.toMatch(/^\s*(?:import|export)\s/m);
  });

  test("in production, a 404 nothing stores: the page loads the hashed build instead", async () => {
    const response = await serve(false);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
