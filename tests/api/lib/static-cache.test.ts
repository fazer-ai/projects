import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";

import {
  applyStaticCacheControl,
  cacheControlFor,
  isStaticAssetPath,
  productionIndexHandler,
} from "@/api/lib/static-cache";

import { PERSON_ROUTE_PATHS, PERSON_SCOPES } from "@/client/lib/personPage";
import { HANDLE_RE } from "@/shared/handles";

const IMMUTABLE = "public, max-age=31536000, immutable";
const DAY = "public, max-age=86400";

describe("cacheControlFor", () => {
  test.each([
    ["/", "no-cache"],
    ["/index.html", "no-cache"],
    // NOTE: fazer-ai/projects#1163. Every hashed build file is under /assets/build/, and only there.
    ["/assets/build/index-7e0bwj53.js", IMMUTABLE],
    ["/assets/build/index-nc9hezq1.css", IMMUTABLE],
    ["/assets/build/favicon-dark-kqzj48tr.png", IMMUTABLE],
    ["/index-7e0bwj53.js", DAY],
    ["/assets/logo.png", DAY],
    ["/assets/fonts/inter.woff2", DAY],
    ["/assets/fonts/inter-variable.woff2", DAY],
    ["/assets/fonts/jetbrains-mono-variable.woff2", DAY],
    ["/settings/profile", undefined],
    ["/users/jane.doe", undefined],
    ["/api/health", undefined],
    // NOTE: fixed names that change content between deploys, see docs/pwa.md.
    ["/sw.js", "no-cache"],
    ["/manifest.webmanifest", "no-cache"],
    // NOTE: the highlighter's worker as development builds it (fazer-ai/projects#304).
    ["/highlight-worker.js", "no-cache"],
    ["/assets/build/highlight-worker-6wdq7mzk.js", IMMUTABLE],
    ["/assets/pwa/icon-512.png", DAY],
  ])("%s → %s", (path, expected) => {
    expect(cacheControlFor(path)).toBe(expected);
  });

  // NOTE: the hashed shape alone is not enough: a deep route may end in a long dashed slug.
  test("a hashed-looking segment without an asset extension is not an asset", () => {
    expect(cacheControlFor("/posts/hello-abcdefgh1234.draft")).toBeUndefined();
  });
});

describe("what the application answers itself is never a file", () => {
  const PATHS = [
    "/api/v1/people/ana.js",
    "/api/v1/people/ana-abcdefgh.js",
    "/api/v1/people/ana-abcdefgh.js/tasks/counts",
    "/api/mcp/oauth/thing.json",
    "/api/index.html",
    "/API/v1/people/ana.js",
    "/api",
    "/.well-known/oauth-authorization-server.json",
  ];
  test.each(PATHS)(
    "%s has no static policy and is not an asset path",
    (path) => {
      expect(isStaticAssetPath(path)).toBe(false);
      expect(cacheControlFor(path)).toBeUndefined();
    },
  );

  test("a path that only starts like them still is", () => {
    expect(isStaticAssetPath("/apiary.js")).toBe(true);
    expect(isStaticAssetPath("/assets/api/logo.png")).toBe(true);
    expect(cacheControlFor("/api-abcdefgh.js")).toBe(DAY);
  });
});

describe("isStaticAssetPath", () => {
  test("names a file only by a known asset extension on the last segment", () => {
    expect(isStaticAssetPath("/index-deadbeef1234.js")).toBe(true);
    expect(isStaticAssetPath("/assets/does-not-exist.png")).toBe(true);
    expect(isStaticAssetPath("/robots.txt")).toBe(true);
    expect(isStaticAssetPath("/users/jane.doe")).toBe(false);
    expect(isStaticAssetPath("/v1.2/settings")).toBe(false);
    expect(isStaticAssetPath("/settings/profile")).toBe(false);
  });
});

// NOTE: fazer-ai/projects#248 (Codex r6 on #252). A handle may hold a dot and end like a file
// (`HANDLE_RE`), so a person's page can sit under a URL the extension list alone reads as a file.
describe("a person's page under a handle that ends like a file", () => {
  const HANDLES = ["ana.js", "bia.json", "caio.png", "d.css"];

  test("the handles are ones the app accepts", () => {
    for (const handle of HANDLES) expect(HANDLE_RE.test(handle)).toBe(true);
  });

  test("every route of the person's page is an SPA route, with or without a trailing slash", () => {
    for (const handle of HANDLES) {
      for (const scope of PERSON_SCOPES) {
        const path = PERSON_ROUTE_PATHS[scope].replace(":handle", handle);
        expect([path, isStaticAssetPath(path)]).toEqual([path, false]);
        expect(isStaticAssetPath(`${path}/`)).toBe(false);
        expect(cacheControlFor(path)).toBeUndefined();
        // NOTE: fazer-ai/projects#649: and under its organization's slug.
        expect(isStaticAssetPath(`/acme${path}`)).toBe(false);
        // NOTE: Codex r7 on #771. As the server sees a slug typed encoded.
        expect(isStaticAssetPath(`/acm%65${path}`)).toBe(false);
      }
    }
  });

  // NOTE: React Router matches paths case-insensitively by default, so `/PESSOAS/ana.js` opens the
  // same page on the client and has to get the shell on a refresh too (Codex round 8 on #252).
  test("the route is matched as the router matches it, whatever the case", () => {
    for (const path of ["/PESSOAS/ana.js", "/Pessoas/ana.js/Todas"]) {
      expect([path, isStaticAssetPath(path)]).toEqual([path, false]);
    }
  });

  test("nothing else under or beside it stops being a file", () => {
    for (const path of [
      "/pessoas/ana/avatar.png",
      "/pessoas/ana.js/todas/extra.js",
      "/pessoas/ana.js/outra.js",
      "/pessoas.js",
      "/x/pessoas/ana.js",
    ]) {
      expect([path, isStaticAssetPath(path)]).toEqual([path, true]);
    }
  });
});

describe("applyStaticCacheControl", () => {
  // NOTE: mirrors staticPlugin, which answers with its own Response and its own cache-control.
  const pluginLike = () =>
    new Response("body", { headers: { "Cache-Control": DAY } });

  const app = new Elysia()
    .onAfterHandle(applyStaticCacheControl)
    .get("/assets/build/index-7e0bwj53.js", pluginLike)
    .get("/assets/logo.png", pluginLike)
    .get(
      "/assets/build/index-a1b2c3d4e5.js",
      () => new Response(null, { status: 304 }),
    )
    .get("/index-abcdefgh1234.js", ({ set }) => {
      set.status = 404;
      return "Not Found";
    })
    .get("/gone-abcdefgh1234.js", () => new Response("gone", { status: 410 }))
    .get("/", () => "shell")
    .get("/api/thing", () => ({ ok: true }))
    .get("/api/v1/people/:handle", ({ params }) => ({ handle: params.handle }))
    .get("/api/v1/secret/:name", ({ set }) => {
      set.headers["cache-control"] = "no-store";
      return { ok: true };
    })
    .get("/.well-known/:name", () => ({ ok: true }));

  const get = (path: string) =>
    app.handle(new Request(`http://localhost${path}`));

  test("overrides the plugin's own header so a hashed bundle becomes immutable", async () => {
    const res = await get("/assets/build/index-7e0bwj53.js");
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
  });

  test("keeps a day for an unhashed file", async () => {
    const res = await get("/assets/logo.png");
    expect(res.headers.get("cache-control")).toBe(DAY);
  });

  test("stamps the document through set.headers", async () => {
    const res = await get("/");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  test("a 304 revalidating a file carries its policy", async () => {
    const res = await get("/assets/build/index-a1b2c3d4e5.js");
    expect(res.status).toBe(304);
    expect(res.headers.get("cache-control")).toBe(IMMUTABLE);
  });

  test("never gives a failed response the asset's policy", async () => {
    const viaSet = await get("/index-abcdefgh1234.js");
    expect(viaSet.status).toBe(404);
    expect(viaSet.headers.get("cache-control")).toBeNull();

    const viaResponse = await get("/gone-abcdefgh1234.js");
    expect(viaResponse.status).toBe(410);
    expect(viaResponse.headers.get("cache-control")).toBeNull();
  });

  test("leaves API responses alone", async () => {
    const res = await get("/api/thing");
    expect(res.headers.get("cache-control")).toBeNull();
  });

  // NOTE: Codex r11 on #252. An API path whose last segment is data that ends like a file (a
  // handle such as `ana.js`) is an API answer all the same: it never takes a file's policy.
  test.each([
    "/api/v1/people/ana.js",
    "/api/v1/people/ana-abcdefgh.js",
    "/api/v1/people/bia.json",
    "/api/v1/people/caio.html",
    "/.well-known/thing.json",
  ])(
    "%s is an answer of the application, never stamped as a file",
    async (path) => {
      const res = await get(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBeNull();
    },
  );

  test("an API route's own cache-control is what goes out", async () => {
    const res = await get("/api/v1/secret/key-abcdefgh.json");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});

describe("productionIndexHandler", async () => {
  const dir = await mkdtemp(join(tmpdir(), "static-cache-"));
  const documentPath = join(dir, "index.html");
  await Bun.write(documentPath, "<!doctype html><title>shell</title>");
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const app = new Elysia()
    .onAfterHandle(applyStaticCacheControl)
    .get("/*", productionIndexHandler(documentPath));
  const get = (path: string) =>
    app.handle(new Request(`http://localhost${path}`));

  test.each([
    "/settings/profile",
    "/settings/profile/",
    "/users/jane.doe",
    "/admin?tab=users",
    "/pessoas/ana.js",
    "/pessoas/ana.js/todas",
    "/pessoas/bia.json/proximos",
    "/pessoas/caio.png/concluidas/",
    "/acme/pessoas/ana.js",
  ])("%s gets the shell, revalidated on every load", async (path) => {
    const res = await get(path);
    expect(res.status).toBe(200);
    // NOTE: under happy-dom a Bun.file body reads back as "[object Blob]", so the document itself
    // is asserted by the production smoke (`bun smoke:prod`); here it is enough that it is not
    // the missing-file answer.
    expect(await res.text()).not.toBe("Not Found");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  test.each([
    "/index-deadbeef1234.js",
    "/nope.js",
    "/assets/does-not-exist.png",
    "/pessoas/ana/avatar.png",
    "/pessoas.js",
  ])(
    "a missing file %s is a 404 nothing may store, not the shell",
    async (path) => {
      const res = await get(path);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("Not Found");
      expect(res.headers.get("cache-control")).toBe("no-store");
    },
  );
});
