// NOTE: one Bun version, read from `packageManager` (fazer-ai/projects#1641). `oven-sh/setup-bun` reads that field,
// `bun run` puts the `bun` devDependency's shim first on PATH, `@types/bun` types that runtime, and the
// Dockerfile is what production runs. A floating `oven/bun:1-alpine` let the image run a Bun the CI
// never tested; any one of these drifting is the same bug.

import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const WORKFLOWS = [".github/workflows", ".forgejo/workflows"];

const pkg = (await Bun.file(join(ROOT, "package.json")).json()) as {
  packageManager?: string;
  devDependencies?: Record<string, string>;
};
const pinned = pkg.packageManager?.match(/^bun@(\d+\.\d+\.\d+)$/)?.[1];
const majorMinor = (version: string | undefined) =>
  version
    ?.match(/(\d+)\.(\d+)\./)
    ?.slice(1, 3)
    .join(".");

describe("the Bun version", () => {
  test("packageManager names an exact Bun version", () => {
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("the bun devDependency is the same version", () => {
    expect(pkg.devDependencies?.bun).toBe(pinned);
  });

  test("@types/bun is on the same major.minor", () => {
    expect(majorMinor(pkg.devDependencies?.["@types/bun"])).toBe(
      majorMinor(pinned),
    );
  });

  test("every oven/bun image in the Dockerfile is that version", async () => {
    const dockerfile = await Bun.file(join(ROOT, "Dockerfile")).text();
    const tags = [
      ...dockerfile.matchAll(/^FROM\s+oven\/bun(?::(\S+))?/gim),
    ].map((match) => match[1] ?? "latest");
    expect(tags.length).toBeGreaterThan(0);
    expect(tags).toEqual(tags.map(() => `${pinned}-alpine`));
  });

  // NOTE: with no `bun-version` the action reads `packageManager`; a literal would be a second pin.
  test("every setup-bun step reads the pin instead of naming a version", async () => {
    const offenders: string[] = [];
    const files = WORKFLOWS.flatMap((dir) => [
      ...new Bun.Glob(`${dir}/*.{yml,yaml}`).scanSync({ cwd: ROOT, dot: true }),
    ]);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const workflow = Bun.YAML.parse(
        await Bun.file(join(ROOT, file)).text(),
      ) as {
        jobs: Record<
          string,
          { steps?: { uses?: string; with?: Record<string, string> }[] }
        >;
      };
      for (const [id, job] of Object.entries(workflow.jobs))
        for (const step of job.steps ?? [])
          if (step.uses?.startsWith("oven-sh/setup-bun")) {
            const version = step.with?.["bun-version"];
            const versionFile = step.with?.["bun-version-file"];
            if (
              version !== undefined ||
              (versionFile && versionFile !== "package.json")
            )
              offenders.push(`${file} ${id}: ${version ?? versionFile}`);
          }
    }
    expect(offenders).toEqual([]);
  });
});
