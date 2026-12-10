import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectDependencyNotices } from "@/../scripts/lib/dependency-notices";

// NOTE: a project root on disk, so the reader runs against the layout `bun install` leaves:
// package.json at the root and one package.json per installed package under node_modules.
let root = "";

function project(
  manifest: Record<string, unknown>,
  installed: Record<string, Record<string, unknown>>,
): string {
  root = mkdtempSync(join(tmpdir(), "dependency-notices-"));
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  for (const [name, pkg] of Object.entries(installed)) {
    const dir = join(root, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  }
  return root;
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("collectDependencyNotices", () => {
  test("lists the direct production dependencies with the installed version, never dev or transitive ones", () => {
    const dir = project(
      {
        dependencies: { zod: "^4.0.0", "@scope/ui": "~1.2.0" },
        devDependencies: { typescript: "^6.0.0" },
      },
      {
        zod: { name: "zod", version: "4.6.7", license: "MIT" },
        "@scope/ui": {
          name: "@scope/ui",
          version: "1.2.9",
          license: "Apache-2.0",
        },
        typescript: {
          name: "typescript",
          version: "6.0.1",
          license: "Apache-2.0",
        },
        "only-transitive": {
          name: "only-transitive",
          version: "1.0.0",
          license: "ISC",
        },
      },
    );
    expect(collectDependencyNotices(dir)).toEqual([
      { name: "@scope/ui", version: "1.2.9", license: "Apache-2.0" },
      { name: "zod", version: "4.6.7", license: "MIT" },
    ]);
  });

  test("reads the legacy license shapes and leaves an undeclared one empty", () => {
    const dir = project(
      { dependencies: { a: "*", b: "*", c: "*" } },
      {
        a: { version: "1.0.0", license: { type: "BSD-3-Clause" } },
        b: {
          version: "2.0.0",
          licenses: [{ type: "MIT" }, { type: "Apache-2.0" }],
        },
        c: { version: "3.0.0" },
      },
    );
    expect(collectDependencyNotices(dir)).toEqual([
      { name: "a", version: "1.0.0", license: "BSD-3-Clause" },
      { name: "b", version: "2.0.0", license: "MIT OR Apache-2.0" },
      { name: "c", version: "3.0.0", license: "" },
    ]);
  });

  test("fails naming the package when a dependency is not installed", () => {
    const dir = project({ dependencies: { missing: "^1.0.0" } }, {});
    expect(() => collectDependencyNotices(dir)).toThrow(/missing/);
  });
});
