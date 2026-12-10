import { describe, expect, test } from "bun:test";
import { generateURLVariations } from "workbox-precaching/utils/generateURLVariations.js";
import {
  isShellNavigation,
  NavigationTimeoutError,
  PRECACHE_ROUTE_OPTIONS,
  preloadedOrFetch,
  respondToNavigation,
} from "@/client/sw/navigation";

describe("isShellNavigation", () => {
  test.each([
    ["/", true],
    ["/settings/profile", true],
    ["/apiary", true],
    ["/api", false],
    ["/api/", false],
    ["/api/mcp/oauth/authorize", false],
    ["/.well-known/oauth-authorization-server", false],
    // NOTE: the document itself is a navigation the worker answers network first.
    ["/index.html", true],
    ["/users/jane.doe", true],
    ["/assets/logo.png", false],
    ["/index-ftrvqnks.js", false],
    // NOTE: a person's page under a handle that ends like a file (fazer-ai/projects#248).
    ["/pessoas/ana.js", true],
    ["/pessoas/ana.js/todas", true],
    ["/pessoas/ana/avatar.png", false],
    // NOTE: the API is the denylist's, whatever its last segment looks like.
    ["/api/v1/people/ana.js", false],
    ["/.well-known/thing.json", false],
  ])("%s → %s", (pathname, expected) => {
    expect(isShellNavigation(pathname)).toBe(expected);
  });
});

describe("respondToNavigation", () => {
  const shellResponse = new Response("shell");
  const shell = async () => shellResponse;

  test("answers from the network when it answers", async () => {
    const response = await respondToNavigation({
      network: async () => new Response("fresh"),
      shell,
    });
    expect(await response.text()).toBe("fresh");
  });

  // NOTE: the fallback is for an unreachable server, not for one that said no: an outage page
  // must reach the user instead of a shell that then fails every request with no explanation.
  test("passes a server error through instead of the shell", async () => {
    const response = await respondToNavigation({
      network: async () => new Response("down", { status: 503 }),
      shell,
    });
    expect(response.status).toBe(503);
  });

  test("falls back to the shell when the network fails", async () => {
    const response = await respondToNavigation({
      network: async () => {
        throw new TypeError("Failed to fetch");
      },
      shell,
    });
    expect(response).toBe(shellResponse);
  });

  test("falls back to the shell when the network hangs", async () => {
    const response = await respondToNavigation({
      network: () => new Promise<Response>(() => {}),
      shell,
      timeoutMs: 10,
    });
    expect(response).toBe(shellResponse);
  });

  test("rethrows when there is no shell to fall back to", async () => {
    await expect(
      respondToNavigation({
        network: () => new Promise<Response>(() => {}),
        shell: async () => undefined,
        timeoutMs: 10,
      }),
    ).rejects.toBeInstanceOf(NavigationTimeoutError);
  });
});

// NOTE: Workbox's own matcher, run against the options sw.ts passes. With its defaults a navigation
// to "/" resolves to the precached "/index.html" and is answered cache first, before the
// network-first route ever sees it: every installed user would open the previous deploy.
describe("PRECACHE_ROUTE_OPTIONS", () => {
  const variations = (url: string, options?: object) =>
    [...generateURLVariations(url, options)].map(
      (href) => new URL(href).pathname,
    );

  test("the defaults would map a navigation onto the precached document", () => {
    expect(variations("http://localhost/")).toContain("/index.html");
    expect(variations("http://localhost/settings")).toContain("/settings.html");
  });

  test("the options sw.ts passes map a navigation onto nothing but itself", () => {
    for (const path of ["/", "/settings", "/settings/profile/"]) {
      expect(
        new Set(variations(`http://localhost${path}`, PRECACHE_ROUTE_OPTIONS)),
      ).toEqual(new Set([path]));
    }
  });
});

// NOTE: navigation preload is on, so the browser has already sent this request once. Fetching it
// again sent every unrouted navigation twice, and an OAuth callback, its code exchanged a second
// time, came back revoked (fazer-ai/bunfire#545).
describe("preloadedOrFetch", () => {
  test("answers with the preloaded response and never asks the network again", async () => {
    const preloaded = new Response("preloaded");
    let fetches = 0;
    const response = await preloadedOrFetch(Promise.resolve(preloaded), () => {
      fetches++;
      return Promise.resolve(new Response("second request"));
    });
    expect(response).toBe(preloaded);
    expect(fetches).toBe(0);
  });

  test("fetches once when there is no preloaded response", async () => {
    let fetches = 0;
    const response = await preloadedOrFetch(Promise.resolve(undefined), () => {
      fetches++;
      return Promise.resolve(new Response("network"));
    });
    expect(await response.text()).toBe("network");
    expect(fetches).toBe(1);
  });

  test("fetches once when the preload itself failed", async () => {
    let fetches = 0;
    const response = await preloadedOrFetch(
      Promise.reject(new TypeError("Failed to fetch")),
      () => {
        fetches++;
        return Promise.resolve(new Response("network"));
      },
    );
    expect(await response.text()).toBe("network");
    expect(fetches).toBe(1);
  });
});
