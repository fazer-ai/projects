/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type AnswerStore,
  type CachedAnswer,
  organizationScope,
  setAnswerStoreForTests,
} from "@/client/lib/offlineCache";
import {
  appHref,
  appUrl,
  canonicalizePageAddress,
  forgetPageOrganization,
  knownOrganizationIds,
  organizationIdOfSlug,
  pageBasename,
  pageOrganizationId,
  pageOrganizationPin,
  pathInOrganization,
  rememberOrganizations,
  resetOrganizationDirectoryForTests,
  routerPathOf,
  setPageOrganizationSlugForTests,
  withOrganizationParam,
} from "@/client/lib/pageOrganization";

// NOTE: fazer-ai/projects#649. The page's organization comes from its address, goes with what the
// browser loads by itself, decides which links stay in the router, and picks whose offline copy the
// page reads.

beforeEach(() => {
  resetOrganizationDirectoryForTests();
  setPageOrganizationSlugForTests(null);
});
afterEach(() => {
  setPageOrganizationSlugForTests(null);
  resetOrganizationDirectoryForTests();
  setAnswerStoreForTests(null);
});

describe("page organization", () => {
  test("an address with no slug runs with no basename and is organization 1", () => {
    expect(pageBasename()).toBeUndefined();
    expect(pageOrganizationId()).toBe("1");
    expect(appHref("/t/12")).toBe("/t/12");
    expect(withOrganizationParam("/api/v1/me/photo")).toBe("/api/v1/me/photo");
  });

  test("inside an organization the slug prefixes app paths and names the organization on /api addresses", () => {
    setPageOrganizationSlugForTests("acme");
    expect(pageBasename()).toBe("/acme");
    expect(appHref("/t/12#c-3")).toBe("/acme/t/12#c-3");
    // NOTE: the verifier's s11 on #771. An address that leaves the router names the organization
    // it is given, the page's by default and none with null.
    expect(appUrl("/t/12")).toBe(`${window.location.origin}/acme/t/12`);
    expect(appUrl("/", "outra")).toBe(`${window.location.origin}/outra/`);
    expect(appHref("/login", null)).toBe("/login");
    expect(pathInOrganization("/acme/t/12")).toBe("/t/12");
    expect(pathInOrganization("/acme")).toBe("/");
    expect(pathInOrganization("/outra/t/12")).toBe("/outra/t/12");
    // NOTE: Codex r4 on #771. The slug as the address spells it, encoded or in capitals.
    expect(pathInOrganization("/acm%65/t/12")).toBe("/t/12");
    expect(routerPathOf("/acm%65/minhas?x=1")).toBe("/minhas?x=1");
    expect(routerPathOf("/ACME")).toBe("/");
    // NOTE: Codex r6 on #771. The organization's home with a query or a fragment keeps them.
    expect(routerPathOf("/acme?layout=kanban")).toBe("/?layout=kanban");
    expect(routerPathOf("/acme#topo")).toBe("/#topo");
    expect(withOrganizationParam("/api/v1/attachments/4/content")).toBe(
      "/api/v1/attachments/4/content?org=acme",
    );
    expect(withOrganizationParam("/api/v1/photos/9?size=64")).toBe(
      "/api/v1/photos/9?size=64&org=acme",
    );
    expect(withOrganizationParam("/api/v1/x?org=acme")).toBe(
      "/api/v1/x?org=acme",
    );
    expect(withOrganizationParam("https://lh3.googleusercontent.com/a")).toBe(
      "https://lh3.googleusercontent.com/a",
    );
  });

  // NOTE: Codex r2 on #771. The router matches its basename against the address as spelled, so an
  // encoded or uppercase slug is rewritten to the canonical one before it mounts, path, query and
  // fragment kept.
  test("the address is rewritten to the slug's canonical spelling, keeping the rest", () => {
    const happyDom = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    try {
      happyDom.setURL("http://localhost:3000/acm%65/minhas?x=1#c2");
      setPageOrganizationSlugForTests("acme");
      canonicalizePageAddress();
      expect(
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      ).toBe("/acme/minhas?x=1#c2");
      window.history.replaceState(null, "", "/ACME");
      canonicalizePageAddress();
      expect(window.location.pathname).toBe("/acme");
    } finally {
      happyDom.setURL("about:blank");
    }
  });

  test("a link stays in the router only inside the page's organization", () => {
    setPageOrganizationSlugForTests("acme");
    rememberOrganizations([
      { id: "1", slug: "org" },
      { id: "7", slug: "acme" },
    ]);
    expect(routerPathOf("/acme/t/12?x=1")).toBe("/t/12?x=1");
    expect(routerPathOf("/acme")).toBe("/");
    expect(routerPathOf("/outra/t/12")).toBeNull();
    // NOTE: an address from before the slugs was organization 1's.
    expect(routerPathOf("/t/12")).toBeNull();
    expect(routerPathOf("https://x.example/t/1")).toBeNull();
    setPageOrganizationSlugForTests("org");
    expect(routerPathOf("/t/12")).toBe("/t/12");
    // NOTE: fazer-ai/projects#650. An invite's page is a root route that no organization's router
    // has, so its link leaves the router even on organization 1's pages, however it is spelled.
    expect(routerPathOf(`/convite/${"a".repeat(43)}`)).toBeNull();
    expect(routerPathOf(`/%63onvite/${"a".repeat(43)}?x=1`)).toBeNull();
    setPageOrganizationSlugForTests(null);
    expect(routerPathOf("/t/12")).toBe("/t/12");
    expect(routerPathOf(`/convite/${"a".repeat(43)}`)).toBe(
      `/convite/${"a".repeat(43)}`,
    );
    expect(routerPathOf("/acme/t/12")).toBeNull();
  });

  test("the offline store is the person's in organization 1 and their own per other organization, and shut for one not known yet", async () => {
    const kept = new Map<string, Map<string, CachedAnswer>>();
    const inner: AnswerStore = {
      async get(user, key) {
        return kept.get(user)?.get(key);
      },
      async put(user, key, value) {
        const answers = kept.get(user) ?? new Map();
        answers.set(key, value);
        kept.set(user, answers);
      },
      async drop(user) {
        kept.delete(user);
      },
    };
    expect(organizationScope("5")).toBe("5");
    setPageOrganizationSlugForTests("acme");
    expect(organizationScope("5")).toBeNull();
    setAnswerStoreForTests(inner);
    const { readCachedJson } = await import("@/client/lib/offlineCache");
    expect(await readCachedJson("GET", "/api/v1/views/today")).toBeNull();
    rememberOrganizations([
      { id: "1", slug: "org" },
      { id: "7", slug: "acme" },
    ]);
    expect(organizationScope("5")).toBe("5~o7");
    setPageOrganizationSlugForTests("org");
    expect(organizationScope("5")).toBe("5");
    // NOTE: Codex r20 on #771. A slug that names what every object inherits is still unknown.
    for (const slug of [
      "constructor",
      "tostring",
      "valueof",
      "hasownproperty",
    ]) {
      setPageOrganizationSlugForTests(slug);
      expect(pageOrganizationId()).toBeNull();
    }
    setPageOrganizationSlugForTests("constructor");
    rememberOrganizations([{ id: "21", slug: "constructor" }]);
    expect(pageOrganizationId()).toBe("21");
  });

  test("dropping a person's store drops it in every organization the device knows", async () => {
    const dropped: string[] = [];
    rememberOrganizations([
      { id: "1", slug: "org" },
      { id: "7", slug: "acme" },
      { id: "9", slug: "beta" },
    ]);
    setAnswerStoreForTests({
      get: async () => undefined,
      put: async () => {},
      drop: async (user) => {
        dropped.push(user);
      },
    });
    // NOTE: another tab met organization 11 after this one read the directory.
    const kept = JSON.parse(localStorage.getItem("@app:organizations") ?? "{}");
    localStorage.setItem(
      "@app:organizations",
      JSON.stringify({ ...kept, nova: "11" }),
    );
    const { setOfflineUser } = await import("@/client/lib/offlineCache");
    await setOfflineUser("5");
    await setOfflineUser(null);
    expect(dropped.sort()).toEqual(["5", "5~o11", "5~o7", "5~o9"]);
  });

  test("the first visit to an organization this device never met keeps its /auth/me answer under it", async () => {
    const kept = new Map<string, Set<string>>();
    setAnswerStoreForTests({
      get: async () => undefined,
      put: async (user, key) => {
        const keys = kept.get(user) ?? new Set<string>();
        keys.add(key);
        kept.set(user, keys);
      },
      drop: async (user) => {
        kept.delete(user);
      },
    });
    setPageOrganizationSlugForTests("nova");
    const { offlineCaching, setOfflineUser } = await import(
      "@/client/lib/offlineCache"
    );
    const fetcher = offlineCaching(
      (async () =>
        new Response(
          JSON.stringify({
            user: { id: "5" },
            organization: { id: "12", slug: "nova" },
            organizations: [{ id: "12", slug: "nova" }],
          }),
          { headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    );
    await fetcher("http://localhost/api/auth/me");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pageOrganizationId()).toBe("12");
    expect(
      [...(kept.get("5~o12") ?? [])].some((k) => k.includes("/api/auth/me")),
    ).toBe(true);
    await setOfflineUser(null);
  });

  // NOTE: Codex r19 on #771. A page whose organization the device did not know opens its store only
  // once /auth/me names it; the write queue is told then, once, so it reads and replays that store.
  // NOTE: Codex r24 on #771. Another tab learns a slug after this one read the directory; what this
  // tab remembers next keeps it.
  test("remembering organizations keeps what another tab added meanwhile", () => {
    rememberOrganizations([{ id: "1", slug: "org" }]);
    const stored = JSON.parse(
      localStorage.getItem("@app:organizations") ?? "{}",
    );
    localStorage.setItem(
      "@app:organizations",
      JSON.stringify({ ...stored, nova: "11" }),
    );
    rememberOrganizations([{ id: "7", slug: "acme" }]);
    expect(
      JSON.parse(localStorage.getItem("@app:organizations") ?? "{}"),
    ).toEqual({ org: "1", nova: "11", acme: "7" });
    setPageOrganizationSlugForTests("nova");
    expect(pageOrganizationId()).toBe("11");
  });

  test("the page's organization becoming known is announced once", async () => {
    setAnswerStoreForTests({
      get: async () => undefined,
      put: async () => {},
      drop: async () => {},
    });
    setPageOrganizationSlugForTests("renomeada");
    const { offlineCaching, onPageOrganizationKnown, setOfflineUser } =
      await import("@/client/lib/offlineCache");
    let told = 0;
    const stop = onPageOrganizationKnown(() => {
      told += 1;
    });
    try {
      const fetcher = offlineCaching(
        (async () =>
          new Response(
            JSON.stringify({
              user: { id: "5" },
              organization: { id: "13", slug: "renomeada" },
              organizations: [{ id: "13", slug: "renomeada" }],
            }),
            { headers: { "content-type": "application/json" } },
          )) as unknown as typeof fetch,
      );
      expect(pageOrganizationId()).toBeNull();
      await fetcher("http://localhost/api/auth/me");
      expect(pageOrganizationId()).toBe("13");
      expect(told).toBe(1);
      await fetcher("http://localhost/api/auth/me");
      expect(told).toBe(1);
    } finally {
      stop();
      await setOfflineUser(null);
    }
  });

  test("losing one organization drops only its copy, and keeps the owner and the other organizations", async () => {
    const dropped: string[] = [];
    rememberOrganizations([
      { id: "1", slug: "org" },
      { id: "7", slug: "acme" },
    ]);
    const { offlineIdentity } = await import("@/client/lib/offlineQueue");
    let identityAtDrop = -1;
    setAnswerStoreForTests({
      get: async () => undefined,
      put: async () => {},
      drop: async (user) => {
        dropped.push(user);
        identityAtDrop = offlineIdentity();
      },
    });
    const { setOfflineUser, clearOrganizationOfflineData, offlineUser } =
      await import("@/client/lib/offlineCache");
    await setOfflineUser("5");
    setPageOrganizationSlugForTests("acme");
    const identityBefore = offlineIdentity();
    await clearOrganizationOfflineData();
    expect(dropped).toEqual(["5~o7"]);
    // NOTE: Codex r3 on #771. A replay in flight is invalidated before its organization's store goes,
    // and the queue reloads after.
    expect(identityAtDrop).toBeGreaterThan(identityBefore);
    expect(offlineIdentity()).toBeGreaterThan(identityAtDrop);
    expect(offlineUser()).toBe("5");
    // NOTE: Codex r33 on #895. A drop no longer owed once the writes in flight settle (another tab saw
    // the reactivation meanwhile) keeps the store.
    dropped.length = 0;
    let asked = 0;
    await clearOrganizationOfflineData(() => {
      asked += 1;
      return false;
    });
    expect(asked).toBe(1);
    expect(dropped).toEqual([]);
    await setOfflineUser(null);
  });
});

describe("organizationForLegacyPath", () => {
  const org1 = {
    id: "1",
    slug: "org",
    name: "Um",
    role: "member" as const,
    suspended: false,
  };
  const b = {
    id: "2",
    slug: "b",
    name: "B",
    role: "owner" as const,
    suspended: false,
  };
  test("a numbered address from before the slugs is organization 1's and nobody else's", async () => {
    const { organizationForLegacyPath } = await import(
      "@/client/components/OrganizationGate"
    );
    expect(organizationForLegacyPath("/t/12", [org1, b], "2")?.slug).toBe(
      "org",
    );
    expect(organizationForLegacyPath("/p/3/x", [b], "2")).toBeNull();
    // NOTE: Codex r3 on #771. Spelled as the router still matches it.
    expect(organizationForLegacyPath("/T/12", [org1, b], "2")?.slug).toBe(
      "org",
    );
    expect(organizationForLegacyPath("/%70/3", [b], "2")).toBeNull();
    expect(organizationForLegacyPath("/minhas", [org1, b], "2")?.slug).toBe(
      "b",
    );
    expect(organizationForLegacyPath("/", [org1, b], null)?.slug).toBe("org");
    expect(organizationForLegacyPath("/", [b], "9")?.slug).toBe("b");
    expect(organizationForLegacyPath("/", [], null)).toBeNull();
  });

  // NOTE: fazer-ai/projects#887 (Codex r1 on #895). The last organization may have been suspended since
  // it was remembered: an address with no number lands in an active one, the numbered ones stay
  // organization 1's, and with only suspended ones the old order holds.
  test("an address with no number prefers an active organization over a suspended last one", async () => {
    const { organizationForLegacyPath } = await import(
      "@/client/components/OrganizationGate"
    );
    const off = { ...b, suspended: true };
    const c = { ...b, id: "3", slug: "c" };
    expect(organizationForLegacyPath("/", [org1, off], "2")?.slug).toBe("org");
    expect(organizationForLegacyPath("/minhas", [off, c], "2")?.slug).toBe("c");
    expect(organizationForLegacyPath("/", [off], "2")?.slug).toBe("b");
    expect(organizationForLegacyPath("/t/12", [org1, off], "2")?.slug).toBe(
      "org",
    );
  });
});

// NOTE: fazer-ai/projects#851 (Codex r1 on #864). A slug an organization leaves is free for another at
// once, so a page holds the organization it first knew under its slug and names it with every request.
describe("the organization a page holds", () => {
  test("held once known, sent with the slug, and kept when the slug names another organization later", () => {
    expect(pageOrganizationPin()).toBeNull();
    setPageOrganizationSlugForTests("acme");
    expect(pageOrganizationPin()).toBe("acme:");
    rememberOrganizations([{ id: "7", slug: "acme" }]);
    expect(pageOrganizationPin()).toBe("acme:7");
    rememberOrganizations([{ id: "9", slug: "acme" }]);
    expect(pageOrganizationId()).toBe("7");
    expect(pageOrganizationPin()).toBe("acme:7");
  });

  // NOTE: Codex r10 on #864. A slug another organization took by now, learned on another page, leaves
  // the organization it named known to the device, so a logout still drops its offline copy.
  test("a slug that names another organization by now keeps the one it named for the logout", () => {
    rememberOrganizations([{ id: "7", slug: "acme" }]);
    rememberOrganizations([
      { id: "12", slug: "acme" },
      { id: "8", slug: "beta" },
    ]);
    expect(organizationIdOfSlug("acme")).toBe("12");
    expect(knownOrganizationIds().sort()).toEqual(["12", "7", "8"]);
    expect(
      JSON.parse(localStorage.getItem("@app:organizations-forgotten") ?? "[]"),
    ).toEqual(["7"]);
  });

  // NOTE: Codex r20 on #864. Another tab met the organization that took a slug this tab still maps
  // to the old one: the logout drops both, and remembering from here keeps the other tab's for it.
  test("a slug two tabs map to different organizations keeps both for the logout", () => {
    rememberOrganizations([{ id: "7", slug: "acme" }]);
    localStorage.setItem("@app:organizations", JSON.stringify({ acme: "9" }));
    expect(knownOrganizationIds().sort()).toEqual(["7", "9"]);
    rememberOrganizations([{ id: "8", slug: "beta" }]);
    expect(knownOrganizationIds().sort()).toEqual(["7", "8", "9"]);
    // NOTE: and the page that leaves the slug keeps both too.
    resetOrganizationDirectoryForTests();
    rememberOrganizations([{ id: "7", slug: "acme" }]);
    localStorage.setItem(
      "@app:organizations",
      JSON.stringify({ acme: "11", beta: "8" }),
    );
    setPageOrganizationSlugForTests("acme");
    forgetPageOrganization();
    expect(knownOrganizationIds()).toEqual(expect.arrayContaining(["7", "11"]));
  });

  test("a moved page forgets its slug, so the page opened again at it learns whose it is", () => {
    rememberOrganizations([
      { id: "7", slug: "acme" },
      { id: "8", slug: "beta" },
    ]);
    setPageOrganizationSlugForTests("acme");
    expect(pageOrganizationId()).toBe("7");
    forgetPageOrganization();
    expect(organizationIdOfSlug("acme")).toBeNull();
    expect(organizationIdOfSlug("beta")).toBe("8");
    expect(
      JSON.parse(localStorage.getItem("@app:organizations") ?? "{}"),
    ).toEqual({ beta: "8" });
    setPageOrganizationSlugForTests("acme");
    expect(pageOrganizationPin()).toBe("acme:");
    // NOTE: Codex r3 on #864. The organization stays known to the device, so a logout still drops
    // its offline copy.
    expect(knownOrganizationIds().sort()).toEqual(["7", "8"]);
  });
});

// NOTE: fazer-ai/projects#776. The installed app opens at an address with no slug. With no connection it
// reads the session from the copy of the organization the person was in last on this device, which it
// names as the last one, so the page goes there as it does online.
describe("an address with no slug opened with no connection", () => {
  const ME = "GET /api/auth/me ";
  const session = (id: string, last: string | null) => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      user: { id: "5" },
      organization: { id, slug: `org-${id}` },
      lastOrganizationId: last,
    }),
    savedAt: Date.now(),
  });
  let kept: Map<string, CachedAnswer>;

  async function opened(): Promise<{
    organization: { id: string };
    lastOrganizationId: string | null;
  } | null> {
    const { offlineCaching } = await import("@/client/lib/offlineCache");
    const fetcher = offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    return fetcher("http://localhost/api/auth/me").then(
      (response) => response.json(),
      () => null,
    );
  }

  beforeEach(async () => {
    const { setOfflineUser } = await import("@/client/lib/offlineCache");
    await setOfflineUser(null);
    localStorage.clear();
    kept = new Map();
    setAnswerStoreForTests({
      get: async (user, key) => (key === ME ? kept.get(user) : undefined),
      put: async () => {},
      drop: async (user) => {
        kept.delete(user);
      },
    });
    await setOfflineUser("5");
  });
  afterEach(async () => {
    const { setOfflineUser } = await import("@/client/lib/offlineCache");
    await setOfflineUser(null);
  });

  test("goes to the last organization used here, organization 1's copy or none beside it", async () => {
    const { rememberLastOrganization } = await import(
      "@/client/lib/offlineCache"
    );
    kept.set("5~o7", session("7", null));
    expect(await opened()).toBeNull();
    rememberLastOrganization("5", "7");
    expect(await opened()).toMatchObject({
      organization: { id: "7" },
      lastOrganizationId: "7",
    });
    kept.set("5", session("1", "1"));
    expect((await opened())?.organization.id).toBe("7");
    // NOTE: and organization 1's own, when it was the last one, whatever its copy says.
    kept.set("5", session("1", "7"));
    rememberLastOrganization("5", "1");
    expect(await opened()).toMatchObject({
      organization: { id: "1" },
      lastOrganizationId: "1",
    });
  });

  test("opens organization 1's copy as before when the last one has none left, or was someone else's", async () => {
    const { rememberLastOrganization } = await import(
      "@/client/lib/offlineCache"
    );
    kept.set("5", session("1", "1"));
    rememberLastOrganization("5", "7");
    expect((await opened())?.organization.id).toBe("1");
    kept.set("5~o7", {
      ...session("7", null),
      savedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
    });
    expect((await opened())?.organization.id).toBe("1");
    kept.set("5~o7", session("7", null));
    rememberLastOrganization("6", "7");
    expect((await opened())?.organization.id).toBe("1");
  });

  test("a page inside an organization reads its own copy, never the last one's", async () => {
    const { rememberLastOrganization } = await import(
      "@/client/lib/offlineCache"
    );
    rememberOrganizations([
      { id: "7", slug: "acme" },
      { id: "9", slug: "beta" },
    ]);
    kept.set("5~o7", session("7", null));
    kept.set("5~o9", session("9", null));
    rememberLastOrganization("5", "7");
    setPageOrganizationSlugForTests("beta");
    expect((await opened())?.organization.id).toBe("9");
  });

  test("signing out forgets it", async () => {
    const { clearOfflineData, rememberLastOrganization } = await import(
      "@/client/lib/offlineCache"
    );
    rememberLastOrganization("5", "7");
    expect(localStorage.getItem("@app:last-organization")).not.toBeNull();
    await clearOfflineData();
    expect(localStorage.getItem("@app:last-organization")).toBeNull();
  });
});
