import { describe, expect, test } from "bun:test";

// The maintenance CLIs (`bun set-admin`, `bun mint-agent-key`) run on a production box with
// DATABASE_URL and nothing else. `@/config` throws at module-evaluation time in production when
// JWT_SECRET or ENCRYPTION_KEY is missing or still the default, and `@/api/lib/prisma` imports it,
// so a single import of an app service anywhere in a CLI's graph kills the command before it can
// reach the database. Both halves are asserted: the import graph (the invariant) and the behaviour
// (the consequence), because the graph check is the one that says WHERE the regression is and the
// spawn is the one that proves it matters.

const ROOT = new URL("../../", import.meta.url).pathname;
const CLIS = [
  "scripts/set-admin.ts",
  "scripts/mint-agent-key.ts",
  "scripts/export-access-records.ts",
];
const FORBIDDEN = ["src/config.ts", "src/api/lib/prisma.ts"];

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']/g;

async function resolveSpecifier(
  specifier: string,
  fromFile: string,
): Promise<string | null> {
  // NOTE: Only first-party code can pull in the config; a package cannot.
  let path: string;
  if (specifier.startsWith("@/../")) return null;
  if (specifier.startsWith("@/")) {
    path = `src/${specifier.slice(2)}`;
  } else if (specifier.startsWith(".")) {
    const dir = fromFile.split("/").slice(0, -1);
    const parts = specifier.split("/");
    for (const part of parts) {
      if (part === "." || part === "") continue;
      if (part === "..") dir.pop();
      else dir.push(part);
    }
    path = dir.join("/");
  } else {
    return null;
  }
  // NOTE: The generated Prisma client is not first-party code either, whichever spelling reaches it
  // (`@/../generated` above, or a relative path): it imports nothing of the app. Walking it read
  // about 2 MB of generated models and ran the import regex over them for every CLI, most of the
  // test's time, and on a loaded machine past Bun's 5s per test (fazer-ai/projects#96).
  if (path.startsWith("generated/")) return null;
  for (const candidate of [
    path,
    `${path}.ts`,
    `${path}.tsx`,
    `${path}/index.ts`,
  ]) {
    if (await Bun.file(`${ROOT}${candidate}`).exists()) return candidate;
  }
  return null;
}

async function importGraphOf(entry: string): Promise<Map<string, string[]>> {
  // NOTE: Records the path that reached each file, so a failure names the chain to fix rather than
  // just the forbidden module.
  const pathTo = new Map<string, string[]>([[entry, [entry]]]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    const source = await Bun.file(`${ROOT}${file}`).text();
    for (const match of source.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      const resolved = await resolveSpecifier(specifier, file);
      if (!resolved || pathTo.has(resolved)) continue;
      pathTo.set(resolved, [...(pathTo.get(file) as string[]), resolved]);
      queue.push(resolved);
    }
  }
  return pathTo;
}

describe("maintenance CLIs stay independent of the application", () => {
  test("neither CLI can reach @/config or the app's Prisma singleton", async () => {
    const violations: string[] = [];
    for (const cli of CLIS) {
      const graph = await importGraphOf(cli);
      // NOTE: a sanity check on the walker itself: a graph of one file means it resolved nothing
      // and would report clean for any script.
      expect(`${cli}: ${graph.size > 1}`).toBe(`${cli}: true`);
      for (const forbidden of FORBIDDEN) {
        const chain = graph.get(forbidden);
        if (chain) violations.push(chain.join(" -> "));
      }
    }
    expect(violations).toEqual([]);
  });

  // NOTE: the server's own attachment writes take the database and bucket clients as arguments, so a
  // command that brings its own can import them (docs/attachments.md); Codex r2 on #741, when the
  // model's serializer reached the singleton to read a task's number.
  test("the standalone attachment writes reach neither @/config nor the Prisma singleton", async () => {
    const entry = "src/api/features/attachments/attachments.server-write.ts";
    const graph = await importGraphOf(entry);
    expect(graph.size).toBeGreaterThan(1);
    const violations = FORBIDDEN.flatMap((forbidden) => {
      const chain = graph.get(forbidden);
      return chain ? [chain.join(" -> ")] : [];
    });
    expect(violations).toEqual([]);
  });

  test("every CLI starts in a production environment that has only DATABASE_URL", async () => {
    const outputs = await Promise.all(
      CLIS.map(async (cli) => {
        const child = Bun.spawn(["bun", cli], {
          cwd: ROOT,
          // NOTE: A deliberately minimal environment, and JWT_SECRET/ENCRYPTION_KEY are pinned to the
          // sentinel rather than unset: Bun auto-loads `.env`, so a developer's real secret there
          // would otherwise satisfy `@/config` and hide the regression this test exists for.
          env: {
            PATH: process.env.PATH as string,
            HOME: process.env.HOME as string,
            NODE_ENV: "production",
            DATABASE_URL: "postgres://unused:unused@127.0.0.1:1/unused",
            JWT_SECRET: "change-me-in-production",
            ENCRYPTION_KEY: "change-me-in-production",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return [cli, `${stdout}${stderr}`] as const;
      }),
    );
    for (const [cli, output] of outputs) {
      // NOTE: With no arguments each CLI prints its usage and exits 1. What must NOT happen is
      // dying on the app config before parsing anything.
      expect(`${cli}: ${output.includes("Usage:")}`).toBe(`${cli}: true`);
      for (const secret of ["JWT_SECRET", "ENCRYPTION_KEY"]) {
        expect(`${cli}: ${output.includes(secret)}`).toBe(`${cli}: false`);
      }
    }
  });
});
