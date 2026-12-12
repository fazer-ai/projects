import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import { cacheControlFor } from "@/api/lib/static-cache";
import { BUILD_ASSETS_DIR } from "@/shared/build-assets";

// NOTE: loaded through a path the type-checker does not follow. The worker is type-checked
// against @cloudflare/workers-types by its own tsconfig (the root one excludes workers/), and a
// static import would pull R2Bucket and ExportedHandler into the app's program, where they do not
// exist. What runs is the worker's real `fetch`.
const WORKER_PATH = "../../workers/cdn/src/index.ts";
const worker = (await import(WORKER_PATH)).default as {
  fetch(request: Request, env: unknown): Promise<Response>;
};

const KEY = `${BUILD_ASSETS_DIR}/index-7e0bwj53.js`;

// NOTE: a bucket answering like R2. Besides the build file it holds a stray copy of a verbatim
// file, which the worker must never serve: its name does not change with its content.
const STORED = new Set([KEY, "assets/logo.png", "index.html"]);
const env = {
  ASSETS: {
    get: async (key: string) =>
      STORED.has(key)
        ? {
            key,
            body: "bundle",
            size: 6,
            httpEtag: '"e"',
            httpMetadata: { contentType: "text/javascript;charset=utf-8" },
          }
        : null,
  },
};

// NOTE: the origin behind the worker: what `fetch(request)` reaches from a route worker.
const origin = spyOn(globalThis, "fetch").mockImplementation(
  (async (input: Request | string | URL) =>
    new Response(
      `origin:${new URL(String(input instanceof Request ? input.url : input)).pathname}`,
      {
        headers: { "x-from": "origin" },
      },
    )) as typeof fetch,
);
afterEach(() => origin.mockClear());
afterAll(() => origin.mockRestore());

const ask = (path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://app.example${path}`, init), env);

describe("CDN worker", () => {
  test("a build file in the bucket is answered from it, immutable", async () => {
    const res = await ask(`/${KEY}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("bundle");
    expect(res.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    expect(res.headers.get("content-type")).toMatch(/javascript/);
    expect(res.headers.get("x-assets-source")).toBe("bucket");
    expect(origin).not.toHaveBeenCalled();
  });

  test("a revalidation gets a 304, a HEAD no body", async () => {
    expect(
      (await ask(`/${KEY}`, { headers: { "If-None-Match": '"e"' } })).status,
    ).toBe(304);
    const head = await ask(`/${KEY}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  // NOTE: a release whose upload has not run yet, or did not run at all, must still work: the
  // worker can only make a file faster, never make it missing.
  test("a build file the bucket lacks is passed to the app", async () => {
    const res = await ask(`/${BUILD_ASSETS_DIR}/index-notthere.js`);
    expect(res.headers.get("x-from")).toBe("origin");
    expect(origin).toHaveBeenCalledTimes(1);
  });

  test("a bucket that errors is passed to the app", async () => {
    const failing = {
      ASSETS: {
        get: async () => {
          throw new Error("R2 unavailable");
        },
      },
    };
    const res = await worker.fetch(
      new Request(`https://app.example/${KEY}`),
      failing,
    );
    expect(res.headers.get("x-from")).toBe("origin");
  });

  test("a malformed escape is passed to the app, not thrown", async () => {
    const res = await ask(`/${BUILD_ASSETS_DIR}/bad%.js`);
    expect(res.headers.get("x-from")).toBe("origin");
  });

  test.each([
    ["/assets/logo.png"],
    ["/assets/fonts/inter-variable.woff2"],
    ["/index.html"],
    ["/sw.js"],
    [`/${BUILD_ASSETS_DIR}/../logo.png`],
  ])("%s, outside the build's files, goes to the app", async (path) => {
    const res = await ask(path);
    expect(res.headers.get("x-from")).toBe("origin");
  });

  test("a method other than GET or HEAD goes to the app", async () => {
    const res = await ask(`/${KEY}`, { method: "POST", body: "x" });
    expect(res.headers.get("x-from")).toBe("origin");
  });

  // NOTE: the worker and the app give a build file the same policy, so a browser sees no difference
  // between a file served by the edge and one served by the pod.
  test("the worker's policy is the app's for a build file", async () => {
    expect((await ask(`/${KEY}`)).headers.get("cache-control")).toBe(
      cacheControlFor(`/${KEY}`) ?? null,
    );
  });
});
