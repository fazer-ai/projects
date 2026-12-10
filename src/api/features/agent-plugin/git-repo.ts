import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPluginFiles,
  type PluginFiles,
  pluginTreeKey,
} from "@/api/features/agent-plugin/plugin-files";
import config from "@/config";

// NOTE: fazer-ai/projects#1034 (docs/agent-plugin.md). The bare repo /git/plugins.git serves,
// synthesized on demand from the running build, the way the hub synthesizes its skills repo
// (fazer-ai/fazer-ai-hub, `src/api/features/skills-git/git-tree-builder.ts`, `git-exec.ts`). One
// commit on `main` holding the plugin files, with a fixed identity and a date derived from the tree,
// so the same plugin is the same commit on every replica and across restarts, and a release that
// does not touch the plugin does not move it.

export const PLUGIN_REPO_BASENAME = "plugins.git";
const DEFAULT_BRANCH = "main";
const COMMIT_NAME = "fazer.ai projects";
// NOTE: a reserved TLD, so the address is never a real mailbox.
const COMMIT_EMAIL = "plugin@projects.invalid";

// NOTE: git exports GIT_DIR and friends into the processes a hook spawns (a pre-commit hook running
// the tests), and they win over `-C`, so an inherited one would point our git at the real repo.
const INHERITED_GIT_ENV_VARS = [
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_WORK_TREE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

async function runGit(
  args: string[],
  env: Record<string, string> = {},
): Promise<string> {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    // NOTE: the machine's global git config (a signing key, a template dir) must not reach a commit
    // whose hash has to be the same everywhere.
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const key of INHERITED_GIT_ENV_VARS) delete merged[key];
  const proc = Bun.spawn(["git", ...args], {
    env: merged,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args[0]} exited ${exitCode}: ${stderr || stdout}`);
  }
  return stdout;
}

// NOTE: a date git accepts (it refuses dates before about 1973), derived from the tree key, in a
// five-year window from 2020 (always in the past): the same tree is the same date, so the same commit hash.
const DATE_BASE_EPOCH = 1_577_836_800;
const DATE_WINDOW_SECONDS = 5 * 365 * 24 * 3600;
export function commitDateOf(key: string): string {
  let offset = 0;
  for (const byte of Buffer.from(key.slice(0, 12), "hex")) {
    offset = (offset * 256 + byte) % DATE_WINDOW_SECONDS;
  }
  return `${DATE_BASE_EPOCH + offset} +0000`;
}

export interface PluginRepo {
  // NOTE: GIT_PROJECT_ROOT for git-http-backend: the bare repo is `<projectRoot>/plugins.git`.
  projectRoot: string;
  head: string;
  key: string;
}

async function synthesize(
  files: PluginFiles,
  key: string,
  cacheRoot: string,
): Promise<PluginRepo> {
  const projectRoot = path.join(cacheRoot, key);
  const barePath = path.join(projectRoot, PLUGIN_REPO_BASENAME);
  if (existsSync(path.join(barePath, "HEAD"))) {
    return { projectRoot, head: await readHead(barePath), key };
  }
  await mkdir(cacheRoot, { recursive: true });
  const work = await mkdtemp(path.join(cacheRoot, ".build-"));
  try {
    const stage = path.join(work, "stage");
    const bare = path.join(work, PLUGIN_REPO_BASENAME);
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(stage, relative);
      await mkdir(path.dirname(target), { recursive: true });
      await Bun.write(target, content);
    }
    const date = commitDateOf(key);
    const identity = {
      GIT_AUTHOR_NAME: COMMIT_NAME,
      GIT_AUTHOR_EMAIL: COMMIT_EMAIL,
      GIT_COMMITTER_NAME: COMMIT_NAME,
      GIT_COMMITTER_EMAIL: COMMIT_EMAIL,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    };
    await runGit(["init", "-q", "-b", DEFAULT_BRANCH, stage]);
    await runGit(["-C", stage, "add", "-A"]);
    await runGit(
      ["-C", stage, "commit", "-q", "--no-gpg-sign", "-m", `plugin ${key}`],
      identity,
    );
    await runGit(["init", "--bare", "-q", "-b", DEFAULT_BRANCH, bare]);
    await runGit(["-C", stage, "push", "-q", bare, DEFAULT_BRANCH]);
    await mkdir(projectRoot, { recursive: true });
    // NOTE: another request (or replica on a shared volume) may have finished first; keep its copy.
    if (!existsSync(path.join(barePath, "HEAD"))) {
      await rename(bare, barePath).catch((error) => {
        if (!existsSync(path.join(barePath, "HEAD"))) throw error;
      });
    }
    return { projectRoot, head: await readHead(barePath), key };
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

async function readHead(barePath: string): Promise<string> {
  return (
    await readFile(path.join(barePath, "refs", "heads", DEFAULT_BRANCH), "utf8")
  ).trim();
}

// NOTE: two clones racing the same cache miss would both build; the first does the work and the
// others await it.
const inFlight = new Map<string, Promise<PluginRepo>>();

export function pluginCacheRoot(): string {
  return (
    config.agentPlugin.gitCacheDir || path.join(tmpdir(), "projects-plugin-git")
  );
}

export async function ensurePluginRepo(
  input: { slug: string; publicUrl: string; cacheRoot?: string } = {
    slug: config.agentPlugin.slug,
    publicUrl: config.publicUrl,
  },
): Promise<PluginRepo> {
  const files = buildPluginFiles(input);
  const key = pluginTreeKey(files);
  // NOTE: absolute, since git runs with `-C` the staging checkout and would read a relative bare
  // path from there (Codex r1 on #1058).
  const cacheRoot = path.resolve(input.cacheRoot ?? pluginCacheRoot());
  const flightKey = `${cacheRoot}\0${key}`;
  const existing = inFlight.get(flightKey);
  if (existing) return existing;
  const promise = synthesize(files, key, cacheRoot);
  inFlight.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    inFlight.delete(flightKey);
  }
}
