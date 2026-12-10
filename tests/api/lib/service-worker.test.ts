import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import {
  PASSTHROUGH_SERVICE_WORKER,
  serviceWorkerHandler,
} from "@/api/lib/service-worker";
import { applyStaticCacheControl } from "@/api/lib/static-cache";

const dir = await mkdtemp(join(tmpdir(), "sw-test-"));
const builtWorker = join(dir, "sw.js");
await Bun.write(builtWorker, "/* built worker */");
afterAll(() => rm(dir, { recursive: true, force: true }));

// NOTE: mounted with the app's real cache hook, because that hook is what would otherwise stamp
// /sw.js with a day of max-age for being a .js file.
function serve(opts: Parameters<typeof serviceWorkerHandler>[0]) {
  const app = new Elysia()
    .onAfterHandle(applyStaticCacheControl)
    .get("/sw.js", serviceWorkerHandler(opts));
  return app.handle(new Request("http://localhost/sw.js"));
}

describe("/sw.js", () => {
  // NOTE: called directly rather than through app.handle: the unit suite runs under happy-dom,
  // whose Blob replaces the global one, so Elysia serializes a BunFile as "[object Blob]" here
  // (every static file does, not just this one). The production smoke reads the real body.
  test("serves the built worker when enabled", async () => {
    const set = { headers: {} as Record<string, string | number> };
    const body = serviceWorkerHandler({
      enabled: true,
      workerPath: builtWorker,
    })({ set });
    expect(typeof body).not.toBe("string");
    expect(await (body as Blob).text()).toBe("/* built worker */");
  });

  // NOTE: the kill switch. Replacing the script is the only way to retire a worker browsers
  // already installed, and it must not take a new build.
  test("serves the passthrough worker when disabled", async () => {
    const response = await serve({ enabled: false, workerPath: builtWorker });
    expect(await response.text()).toBe(PASSTHROUGH_SERVICE_WORKER);
  });

  test("serves the passthrough worker in dev and when the build left none", async () => {
    for (const workerPath of [null, join(dir, "missing.js")]) {
      const response = await serve({ enabled: true, workerPath });
      expect(await response.text()).toBe(PASSTHROUGH_SERVICE_WORKER);
    }
  });

  // NOTE: a browser refuses a worker served as anything but JavaScript, and a cached copy
  // between it and the server is how a fixed worker never reaches anyone.
  test("is JavaScript and revalidated on every fetch, whichever worker it is", async () => {
    for (const enabled of [true, false]) {
      const response = await serve({ enabled, workerPath: builtWorker });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(response.headers.get("cache-control")).toBe("no-cache");
    }
  });

  // NOTE: no fetch listener at all, so it can never answer a request with something stale.
  test("the passthrough worker intercepts nothing and clears the caches", () => {
    expect(PASSTHROUGH_SERVICE_WORKER).not.toContain('"fetch"');
    expect(PASSTHROUGH_SERVICE_WORKER).toContain("caches.delete");
    expect(PASSTHROUGH_SERVICE_WORKER).toContain("skipWaiting");
    expect(PASSTHROUGH_SERVICE_WORKER).toContain("clients.claim");
  });

  test("the real app routes /sw.js and the manifest to their own handlers", async () => {
    const app = (await import("@/app")).default;
    const worker = await app.handle(new Request("http://localhost/sw.js"));
    expect(worker.status).toBe(200);
    expect(worker.headers.get("content-type")).toMatch(/^text\/javascript/);
    expect(await worker.text()).toBe(PASSTHROUGH_SERVICE_WORKER);

    const manifest = await app.handle(
      new Request("http://localhost/manifest.webmanifest"),
    );
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("cache-control")).toBe("no-cache");
  });
});
