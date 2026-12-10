import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEPENDENCY_NOTICES_FILE } from "@/../scripts/lib/dependency-notices";
import {
  loadDependencyNotices,
  resetDependencyNoticesCache,
} from "@/api/features/about/about.service";

let root = "";

function projectWith(
  built: unknown | null,
  installedVersion = "2.0.0",
): string {
  root = mkdtempSync(join(tmpdir(), "about-service-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ dependencies: { zod: "^2.0.0" } }),
  );
  mkdirSync(join(root, "node_modules", "zod"), { recursive: true });
  writeFileSync(
    join(root, "node_modules", "zod", "package.json"),
    JSON.stringify({ version: installedVersion, license: "MIT" }),
  );
  if (built !== null) {
    mkdirSync(join(root, "generated"), { recursive: true });
    writeFileSync(join(root, DEPENDENCY_NOTICES_FILE), JSON.stringify(built));
  }
  return root;
}

afterEach(() => {
  resetDependencyNoticesCache();
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("loadDependencyNotices", () => {
  test("production answers the list the build wrote, not what node_modules holds now", () => {
    const built = [{ name: "zod", version: "1.0.0", license: "MIT" }];
    const dir = projectWith(built, "9.9.9");
    expect(loadDependencyNotices(true, dir)).toEqual(built);
  });

  test("production without a build answers an empty list instead of failing", () => {
    const dir = projectWith(null);
    expect(loadDependencyNotices(true, dir)).toEqual([]);
  });

  test("outside production it reads node_modules on every call", () => {
    const dir = projectWith(null, "2.0.0");
    expect(loadDependencyNotices(false, dir)).toEqual([
      { name: "zod", version: "2.0.0", license: "MIT" },
    ]);
    writeFileSync(
      join(dir, "node_modules", "zod", "package.json"),
      JSON.stringify({ version: "2.1.0", license: "MIT" }),
    );
    expect(loadDependencyNotices(false, dir)[0]?.version).toBe("2.1.0");
  });
});
