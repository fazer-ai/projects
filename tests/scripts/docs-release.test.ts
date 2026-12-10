import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOCS_DISPATCH_DEFAULTS,
  dispatchDocsSync,
  docsTarballName,
  packageDocs,
  productOf,
  releaseDocs,
  SITE_DIR,
} from "@/../scripts/lib/docs-release";

// NOTE: fullstack#634, step 3 of fullstack#514. A release carries the two specs and a tarball of docs/site/, and asks
// the docs site to sync them. The packaging runs on a throwaway project tree; the release side runs
// against a stand-in forge that keeps its releases in memory and answers the endpoints of Forgejo
// (`/api/v1`) or of GitHub, plus the docs repository's workflow dispatch.

const scratch = mkdtempSync(join(tmpdir(), "docs-release-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => {
  const dir = join(scratch, `${name}-${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const GUIDES: Record<string, string> = {
  "en/meta.json": '{"pages":["index","guides"]}',
  "en/index.mdx": "---\ntitle: Hi\neditions: [Free]\n---\nHello",
  "en/guides/meta.json": '{"pages":["mcp"]}',
  "en/guides/mcp.mdx": "---\ntitle: MCP\neditions: [Free]\n---\nMCP",
  "pt-BR/meta.json": '{"pages":["index","guides"]}',
  "pt-BR/index.mdx": "---\ntitle: Oi\neditions: [Free]\n---\nOlá",
  "pt-BR/guides/meta.json": '{"pages":["mcp"]}',
  "pt-BR/guides/mcp.mdx": "---\ntitle: MCP\neditions: [Free]\n---\nMCP pt",
};

async function project() {
  const root = fresh("project");
  await Bun.write(join(root, "package.json"), '{"name":"acme"}');
  await Bun.write(join(root, "openapi.json"), '{"info":{"title":"en"}}\n');
  await Bun.write(
    join(root, "openapi.pt-BR.json"),
    '{"info":{"title":"pt"}}\n',
  );
  for (const [path, body] of Object.entries(GUIDES))
    await Bun.write(join(root, SITE_DIR, path), body);
  return root;
}

async function tarFiles(path: string) {
  const files = await new Bun.Archive(await Bun.file(path).bytes()).files();
  const out: Record<string, string> = {};
  for (const [name, file] of files) out[name] = await file.text();
  return out;
}

describe("packageDocs", () => {
  test("writes the two specs as they are and a tarball of docs/site/ named and stamped with the version", async () => {
    const root = await project();
    const out = join(fresh("out"), "pkg");
    await packageDocs({ root, version: "v1.2.3", out });

    expect(readdirSync(out).sort()).toEqual(
      ["docs-site-v1.2.3.tar.gz", "openapi.json", "openapi.pt-BR.json"].sort(),
    );
    expect(docsTarballName("v1.2.3")).toBe("docs-site-v1.2.3.tar.gz");
    for (const spec of ["openapi.json", "openapi.pt-BR.json"])
      expect(await Bun.file(join(out, spec)).text()).toBe(
        await Bun.file(join(root, spec)).text(),
      );

    const files = await tarFiles(join(out, "docs-site-v1.2.3.tar.gz"));
    const guides = Object.fromEntries(
      Object.entries(files)
        .filter(([name]) => name !== "docs-site-v1.2.3/manifest.json")
        .map(([name, body]) => [name.replace("docs-site-v1.2.3/", ""), body]),
    );
    expect(guides).toEqual(GUIDES);
    expect(JSON.parse(files["docs-site-v1.2.3/manifest.json"] ?? "")).toEqual({
      product: "acme",
      version: "v1.2.3",
      locales: ["en", "pt-BR"],
    });
  });

  test("the manifest names DOCS_PRODUCT when it is set, the same product the dispatch sends", async () => {
    const root = await project();
    for (const [product, expected] of [
      ["other", "other"],
      ["  ", "acme"],
      [undefined, "acme"],
    ] as const) {
      const out = join(fresh("out"), "pkg");
      await packageDocs({ root, version: "v1.2.3", out, product });
      const files = await tarFiles(join(out, "docs-site-v1.2.3.tar.gz"));
      expect(
        JSON.parse(files["docs-site-v1.2.3/manifest.json"] ?? "").product,
      ).toBe(expected);
      expect(productOf(product, "acme")).toBe(expected);
    }
  });

  test("packages only the pages and meta.json files, never stray files under docs/site/", async () => {
    const root = await project();
    for (const stray of ["en/.DS_Store", "pt-BR/.env", "en/guides/draft.md"])
      await Bun.write(join(root, SITE_DIR, stray), "stray");
    const out = join(fresh("out"), "pkg");
    await packageDocs({ root, version: "v1.2.3", out });
    const names = Object.keys(
      await tarFiles(join(out, "docs-site-v1.2.3.tar.gz")),
    ).map((n) => n.replace("docs-site-v1.2.3/", ""));
    expect(names.sort()).toEqual(
      [...Object.keys(GUIDES), "manifest.json"].sort(),
    );
  });

  test("packages the images beside the guides, byte for byte", async () => {
    const root = await project();
    const png = new Uint8Array([137, 80, 78, 71, 0, 255]);
    await Bun.write(join(root, SITE_DIR, "pt-BR/guides/hub-pt.png"), png);
    await Bun.write(join(root, SITE_DIR, "en/guides/hub-en.webp"), "webp");
    const out = join(fresh("out"), "pkg");
    await packageDocs({ root, version: "v1.2.3", out });
    const files = await new Bun.Archive(
      await Bun.file(join(out, "docs-site-v1.2.3.tar.gz")).bytes(),
    ).files();
    const image = files.get("docs-site-v1.2.3/pt-BR/guides/hub-pt.png");
    expect(image && new Uint8Array(await image.arrayBuffer())).toEqual(png);
    expect(files.has("docs-site-v1.2.3/en/guides/hub-en.webp")).toBe(true);
  });

  test("refuses an output folder inside docs/site/, before creating it", async () => {
    const root = await project();
    const out = join(root, SITE_DIR, "dist");
    symlinkSync(join(root, SITE_DIR), join(root, "site-link"));
    for (const inside of [
      out,
      join(root, SITE_DIR, "..build"),
      join(root, "site-link", "dist"),
    ])
      await expect(
        packageDocs({ root, version: "v1.2.3", out: inside }),
      ).rejects.toThrow(/inside docs\/site/);
    await packageDocs({ root, version: "v1.2.3", out: join(root, "site-out") });
    expect(await Bun.file(join(out, "openapi.json")).exists()).toBe(false);
    expect(readdirSync(join(root, SITE_DIR)).sort()).toEqual(["en", "pt-BR"]);
  });

  test("a release without pt-BR or en guides is refused before anything is written", async () => {
    for (const [missing, asLink] of [
      ["pt-BR", false],
      ["en", false],
      ["en", true],
    ] as const) {
      const root = await project();
      rmSync(join(root, SITE_DIR, missing, "meta.json"));
      if (asLink)
        symlinkSync(
          join(root, "package.json"),
          join(root, SITE_DIR, missing, "meta.json"),
        );
      const out = join(fresh("out"), "pkg");
      await expect(
        packageDocs({ root, version: "v1.2.3", out }),
      ).rejects.toThrow(new RegExp(`${missing}/meta.json is missing`));
      expect(readdirSync(out)).toEqual([]);
    }
  });

  test("the manifest lists only the locales whose meta.json was packaged, and nothing outside them is archived", async () => {
    const root = await project();
    await Bun.write(join(root, SITE_DIR, ".cache", "x.bin"), "x");
    await Bun.write(join(root, SITE_DIR, ".cache", "draft.mdx"), "x");
    const out = join(fresh("out"), "pkg");
    await packageDocs({ root, version: "v1.2.3", out });
    const files = await tarFiles(join(out, "docs-site-v1.2.3.tar.gz"));
    expect(
      JSON.parse(files["docs-site-v1.2.3/manifest.json"] ?? "").locales,
    ).toEqual(["en", "pt-BR"]);
    expect(Object.keys(files).some((name) => name.includes(".cache"))).toBe(
      false,
    );
  });

  test("refuses a missing version, one that cannot name a file, and an output folder already in use", async () => {
    const root = await project();
    for (const version of ["", "   ", "v1/2", "../v1", "v1 2"]) {
      const out = join(fresh("out"), "pkg");
      await expect(packageDocs({ root, version, out })).rejects.toThrow(
        /version/,
      );
    }
    const used = fresh("used");
    await Bun.write(join(used, "stale.txt"), "x");
    await expect(
      packageDocs({ root, version: "v1.2.3", out: used }),
    ).rejects.toThrow(/not empty/);
    expect(readdirSync(used)).toEqual(["stale.txt"]);
  });

  test("refuses a project without one of the specs instead of shipping half the docs", async () => {
    const root = await project();
    rmSync(join(root, "openapi.pt-BR.json"));
    const out = join(fresh("out"), "pkg");
    await expect(packageDocs({ root, version: "v1.2.3", out })).rejects.toThrow(
      /openapi\.pt-BR\.json/,
    );
  });
});

type Asset = { id: number; name: string; body: string };
type Call = {
  method: string;
  url: string;
  auth: string | null;
  body?: unknown;
};

function forge(
  kind: "forgejo" | "github",
  {
    seed = [] as Omit<Asset, "id">[],
    dispatch = "ok" as "ok" | 500 | 401 | 302 | 200 | "down",
    failUpload = false as boolean | "redirect" | 200,
    deleteStatus = 204,
  } = {},
) {
  const api =
    kind === "forgejo" ? "https://forge.test/api/v1" : "https://api.gh.test";
  const assets: Asset[] = seed.map((a, i) => ({ id: i + 1, ...a }));
  let nextId = assets.length + 1;
  const calls: Call[] = [];
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const auth = new Headers(init?.headers).get("authorization");
    const call: Call = { method, url: url.toString(), auth };
    calls.push(call);
    if (url.hostname === "docs.test") {
      call.body = JSON.parse(String(init?.body));
      if (dispatch === "down") throw new TypeError("fetch failed");
      if (dispatch === 500) return new Response("boom", { status: 500 });
      if (dispatch === 302) {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: { location: "https://docs.test/user/login" },
        });
      }
      if (dispatch === 200) return new Response("<html>", { status: 200 });
      if (dispatch === 401)
        return new Response('{"message":"token is required"}', {
          status: 401,
        });
      return new Response(null, { status: 204 });
    }
    expect(auth).toBe("token job-token");
    const rel = "/repos/o/r/releases";
    const path =
      kind === "forgejo" ? url.pathname.replace("/api/v1", "") : url.pathname;
    if (method === "GET" && path === `${rel}/tags/v1.2.3`)
      return Response.json({
        id: 7,
        tag_name: "v1.2.3",
        ...(kind === "github"
          ? {
              upload_url:
                "https://uploads.gh.test/repos/o/r/releases/7/assets{?name,label}",
            }
          : {}),
      });
    if (method === "GET" && path === `${rel}/7/assets`)
      return Response.json(assets.map(({ id, name }) => ({ id, name })));
    const del =
      kind === "forgejo"
        ? path.match(/^\/repos\/o\/r\/releases\/7\/assets\/(\d+)$/)
        : path.match(/^\/repos\/o\/r\/releases\/assets\/(\d+)$/);
    if (method === "DELETE" && del) {
      const at = assets.findIndex((a) => a.id === Number(del[1]));
      if (at < 0) return new Response("gone", { status: 404 });
      if (deleteStatus !== 204)
        return new Response("<html>", { status: deleteStatus });
      assets.splice(at, 1);
      return new Response(null, { status: 204 });
    }
    const uploadHit =
      kind === "forgejo"
        ? method === "POST" && path === `${rel}/7/assets`
        : method === "POST" &&
          url.hostname === "uploads.gh.test" &&
          url.pathname === "/repos/o/r/releases/7/assets";
    if (uploadHit) {
      if (failUpload === "redirect") {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: { location: "https://forge.test/user/login" },
        });
      }
      if (failUpload === 200) return new Response("<html>", { status: 200 });
      if (failUpload) return new Response("nope", { status: 403 });
      const name = url.searchParams.get("name") ?? "";
      let body: string;
      if (kind === "forgejo") {
        const form = init?.body as FormData;
        const file = form.get("attachment") as File;
        body = await file.text();
      } else {
        expect(new Headers(init?.headers).get("content-type")).toBe(
          "application/octet-stream",
        );
        body = await new Response(init?.body).text();
      }
      if (kind === "github" && assets.some((a) => a.name === name))
        return new Response("already_exists", { status: 422 });
      assets.push({ id: nextId++, name, body });
      return Response.json({ id: nextId - 1, name }, { status: 201 });
    }
    return new Response(`unexpected ${method} ${url}`, { status: 599 });
  }) as typeof fetch;
  return { api, assets, calls, fetch: fakeFetch };
}

async function packaged() {
  const root = await project();
  const dir = join(fresh("out"), "pkg");
  await packageDocs({ root, version: "v1.2.3", out: dir });
  return dir;
}

function run(
  f: ReturnType<typeof forge>,
  dir: string,
  dispatchToken: string | undefined,
) {
  const lines: string[] = [];
  const result = releaseDocs({
    api: f.api,
    repo: "o/r",
    token: "job-token",
    tag: "v1.2.3",
    serverUrl: "https://forge.test",
    dir,
    product: "acme",
    dispatch: {
      token: dispatchToken,
      api: "https://docs.test/api/v1",
    },
    fetch: f.fetch,
    log: (line) => lines.push(line),
  });
  return { result, lines };
}

const NAMES = ["docs-site-v1.2.3.tar.gz", "openapi.json", "openapi.pt-BR.json"];

describe("releaseDocs", () => {
  for (const kind of ["forgejo", "github"] as const)
    test(`on ${kind}, attaches the three files with their bytes, then dispatches the sync once`, async () => {
      const dir = await packaged();
      const f = forge(kind);
      const { result } = run(f, dir, "docs-token");
      expect(await result).toEqual({
        attached: NAMES,
        dispatch: "dispatched",
      });
      expect(f.assets.map((a) => a.name).sort()).toEqual(NAMES);
      for (const a of f.assets)
        if (a.name.endsWith(".json"))
          expect(a.body).toBe(await Bun.file(join(dir, a.name)).text());
      const tar = f.assets.find((a) => a.name.endsWith(".tar.gz"));
      expect(tar?.body.length).toBe(
        (await Bun.file(join(dir, "docs-site-v1.2.3.tar.gz")).text()).length,
      );

      const dispatches = f.calls.filter((c) => c.url.includes("docs.test"));
      expect(dispatches).toHaveLength(1);
      expect(f.calls.at(-1)).toBe(dispatches[0] as Call);
      expect(dispatches[0]).toEqual({
        method: "POST",
        url: `https://docs.test/api/v1/repos/${DOCS_DISPATCH_DEFAULTS.repo}/actions/workflows/${DOCS_DISPATCH_DEFAULTS.workflow}/dispatches`,
        auth: "token docs-token",
        body: {
          ref: DOCS_DISPATCH_DEFAULTS.ref,
          inputs: {
            product: "acme",
            version: "v1.2.3",
            assets_url: "https://forge.test/o/r/releases/download/v1.2.3",
          },
        },
      });
    });

  for (const kind of ["forgejo", "github"] as const)
    test(`on ${kind}, a release edited again gets its assets replaced, not doubled`, async () => {
      const dir = await packaged();
      const f = forge(kind, {
        seed: [
          ...NAMES.map((name) => ({ name, body: "old" })),
          { name: "unrelated.zip", body: "keep" },
        ],
      });
      await run(f, dir, "docs-token").result;
      expect(f.assets.map((a) => a.name).sort()).toEqual(
        [...NAMES, "unrelated.zip"].sort(),
      );
      expect(f.assets.filter((a) => a.body === "old")).toEqual([]);
      expect(f.assets.find((a) => a.name === "unrelated.zip")?.body).toBe(
        "keep",
      );
    });

  for (const dispatch of [500, 401, 302, 200, "down"] as const)
    test(`a dispatch that fails (${dispatch}) is an error annotation, after the assets are attached`, async () => {
      const dir = await packaged();
      const f = forge("forgejo", { dispatch });
      const { result, lines } = run(f, dir, "docs-token");
      expect((await result).dispatch).toBe("failed");
      expect(f.assets.map((a) => a.name).sort()).toEqual(NAMES);
      const warning = lines.find((l) => l.startsWith("::error"));
      expect(warning).toMatch(/docs sync/);
      expect(lines.join("\n")).not.toContain("docs-token");
    });

  test("without the dispatch token the sync is skipped with an error annotation, and the assets still go up", async () => {
    for (const token of [undefined, ""]) {
      const dir = await packaged();
      const f = forge("forgejo");
      const { result, lines } = run(f, dir, token);
      expect((await result).dispatch).toBe("skipped");
      expect(f.calls.filter((c) => c.url.includes("docs.test"))).toEqual([]);
      expect(f.assets.map((a) => a.name).sort()).toEqual(NAMES);
      expect(lines.find((l) => l.startsWith("::error"))).toMatch(
        /DOCS_DISPATCH_TOKEN/,
      );
    }
  });

  test("without an API root for the docs site the sync is skipped with an error annotation, and nothing is sent", async () => {
    const f = forge("forgejo");
    const lines: string[] = [];
    const result = await dispatchDocsSync(
      {
        api: f.api,
        repo: "o/r",
        token: "job-token",
        tag: "v1.2.3",
        serverUrl: "https://forge.test",
        dir: "unused",
        product: "acme",
        dispatch: { token: "docs-token", api: "" },
        fetch: f.fetch,
        log: (line) => lines.push(line),
      },
      { ...DOCS_DISPATCH_DEFAULTS, api: "" },
    );
    expect(result).toBe("skipped");
    expect(f.calls).toEqual([]);
    expect(lines.find((l) => l.startsWith("::error"))).toMatch(/DOCS_API_URL/);
  });

  test("an upload the forge refuses fails the step, and nothing is dispatched for assets that are not there", async () => {
    const dir = await packaged();
    const f = forge("forgejo", { failUpload: true });
    await expect(run(f, dir, "docs-token").result).rejects.toThrow(/403/);
    expect(f.calls.filter((c) => c.url.includes("docs.test"))).toEqual([]);
  });

  for (const deleteStatus of [200, 202] as const)
    test(`a deletion answered ${deleteStatus} instead of 204 stops the step before the replacement and the dispatch`, async () => {
      const dir = await packaged();
      const f = forge("forgejo", {
        seed: [{ name: "openapi.json", body: "old" }],
        deleteStatus,
      });
      await expect(run(f, dir, "docs-token").result).rejects.toThrow(
        new RegExp(`DELETE .* answered ${deleteStatus}`),
      );
      expect(f.assets.filter((a) => a.name === "openapi.json")).toHaveLength(1);
      expect(f.calls.filter((c) => c.url.includes("docs.test"))).toEqual([]);
    });

  for (const failUpload of ["redirect", 200] as const)
    test(`an upload answered with anything but 201 (${failUpload}) fails the step, and nothing is dispatched`, async () => {
      const dir = await packaged();
      const f = forge("forgejo", { failUpload });
      await expect(run(f, dir, "docs-token").result).rejects.toThrow(
        failUpload === "redirect" ? /302/ : /200/,
      );
      expect(f.calls.filter((c) => c.url.includes("docs.test"))).toEqual([]);
      expect(f.assets).toEqual([]);
    });

  test("a package folder missing one of the three files is refused before any upload", async () => {
    const dir = await packaged();
    rmSync(join(dir, "openapi.pt-BR.json"));
    const f = forge("forgejo");
    await expect(run(f, dir, "docs-token").result).rejects.toThrow(
      /openapi\.pt-BR\.json/,
    );
    expect(f.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});
