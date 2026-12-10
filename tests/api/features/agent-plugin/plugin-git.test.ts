import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensurePluginRepo } from "@/api/features/agent-plugin/git-repo";
import {
  pluginGitRoutes,
  uploadPackLengthRefusal,
} from "@/api/features/agent-plugin/plugin-git.controller";

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The served repo: one deterministic commit, read
// only, and only the two requests of a clone answered.

const roots: string[] = [];
const freshRoot = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-git-test-"));
  roots.push(root);
  return root;
};
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

// NOTE: each test builds real git repos (a few spawns each), which a loaded machine stretches past
// bun's 5 s default; the budget is for spawns, not for a measurement.
const BUILD_TIMEOUT_MS = 60_000;

const INPUT = {
  slug: "projects-example-com",
  publicUrl: "https://projects.example.com",
};

async function git(args: string[], cwd?: string) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_WORK_TREE: undefined,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(err || out);
  return out.trim();
}

describe("ensurePluginRepo", () => {
  test(
    "a cache directory given relative to the app builds the repo",
    async () => {
      // NOTE: Codex r1 on #1058: git ran from the staging checkout and missed a relative bare path.
      const relative = path.relative(process.cwd(), await freshRoot());
      const repo = await ensurePluginRepo({ ...INPUT, cacheRoot: relative });
      expect(path.isAbsolute(repo.projectRoot)).toBe(true);
      expect(repo.head).toMatch(/^[0-9a-f]{40}$/);
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "the same plugin is the same commit, built anywhere",
    async () => {
      const a = await ensurePluginRepo({
        ...INPUT,
        cacheRoot: await freshRoot(),
      });
      const b = await ensurePluginRepo({
        ...INPUT,
        cacheRoot: await freshRoot(),
      });
      expect(a.head).toMatch(/^[0-9a-f]{40}$/);
      expect(b.head).toBe(a.head);
      const other = await ensurePluginRepo({
        slug: "projects-fazer-ai",
        publicUrl: "https://projects.fazer.ai",
        cacheRoot: await freshRoot(),
      });
      expect(other.head).not.toBe(a.head);
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "a clone holds both marketplaces and both plugins, committed in the past",
    async () => {
      const repo = await ensurePluginRepo({
        ...INPUT,
        cacheRoot: await freshRoot(),
      });
      const work = path.join(await freshRoot(), "clone");
      await git([
        "clone",
        "-q",
        path.join(repo.projectRoot, "plugins.git"),
        work,
      ]);
      const listed = (await git(["ls-files"], work)).split("\n").sort();
      expect(listed).toContain(".claude-plugin/marketplace.json");
      expect(listed).toContain(".agents/plugins/marketplace.json");
      expect(listed).toContain("plugins/claude-code/hooks/hooks.json");
      expect(listed).toContain("plugins/codex/.codex-plugin/plugin.json");
      const marketplace = JSON.parse(
        await readFile(
          path.join(work, ".claude-plugin/marketplace.json"),
          "utf8",
        ),
      );
      expect(marketplace.name).toBe("projects-example-com");
      const committed = Number(await git(["log", "-1", "--format=%ct"], work));
      expect(committed * 1000).toBeLessThan(Date.parse("2025-01-01T00:00:00Z"));
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "two builds racing the same miss share one",
    async () => {
      const cacheRoot = await freshRoot();
      const [a, b] = await Promise.all([
        ensurePluginRepo({ ...INPUT, cacheRoot }),
        ensurePluginRepo({ ...INPUT, cacheRoot }),
      ]);
      expect(a).toEqual(b);
    },
    BUILD_TIMEOUT_MS,
  );
});

describe("the git routes", () => {
  const call = (pathname: string, init?: RequestInit) =>
    pluginGitRoutes.handle(new Request(`http://localhost${pathname}`, init));

  test(
    "the ref advertisement of upload-pack is served, public",
    async () => {
      const response = await call(
        "/git/plugins.git/info/refs?service=git-upload-pack",
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(
        "application/x-git-upload-pack-advertisement",
      );
      expect(await response.text()).toContain("refs/heads/main");
    },
    BUILD_TIMEOUT_MS,
  );

  test(
    "a push is refused",
    async () => {
      expect(
        (await call("/git/plugins.git/info/refs?service=git-receive-pack"))
          .status,
      ).toBe(403);
      const push = await call("/git/plugins.git/git-receive-pack", {
        method: "POST",
        headers: { "Content-Length": "4" },
        body: "0000",
      });
      expect(push.status).toBe(403);
    },
    BUILD_TIMEOUT_MS,
  );

  test("anything else under the repo is a 404, the rest of /git the SPA's, and an upload-pack without a length a 411", async () => {
    // NOTE: an organization that took the slug `git` before #1034 keeps its pages.
    const orgPage = await call("/git/settings/agents");
    const spaPage = await call("/acme/settings/agents");
    expect(orgPage.status).toBe(spaPage.status);
    expect(await orgPage.text()).toBe(await spaPage.text());
    expect((await call("/git/plugins.git/objects/info/packs")).status).toBe(
      404,
    );
    expect((await call("/git/plugins.git/HEAD")).status).toBe(404);
    // NOTE: fazer-ai/projects#1059: the repository's own address, with or without the slash.
    expect((await call("/git/plugins.git")).status).toBe(404);
    expect((await call("/git/plugins.git/")).status).toBe(404);
    expect(
      (await call("/git/plugins.git", { method: "POST", body: "x" })).status,
    ).toBe(404);
    expect((await call("/git/plugins.git/info/refs")).status).toBe(403);
    const noLength = await call("/git/plugins.git/git-upload-pack", {
      method: "POST",
    });
    expect(noLength.status).toBe(411);
    expect(uploadPackLengthRefusal(String(2 * 1024 * 1024))?.status).toBe(413);
    expect(uploadPackLengthRefusal("12junk")?.status).toBe(400);
    expect(uploadPackLengthRefusal("1024")).toBeNull();
  });
});
