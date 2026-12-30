import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

// NOTE: since Bun 1.5 a stubbed module is evaluated again together with everything an earlier test file had
// loaded on top of it (tests/utils/stub-module.ts), so a static import of app code in a file with
// `stubModule`, or with `setupPrismaMock`, which is two of them, can be a second copy of what the code under test uses. It only fails on the seeds that run
// another file of the same area first.
const ROOT = resolve(import.meta.dir, "..");
const FILES =
  "{tests,integration-tests,layout-tests,real-module-tests,real-i18n-tests}/**/*.test.{ts,tsx}";
const STATIC_IMPORT = /^import\s+(?!type\b)([^"]*?)\s+from\s+"([^"]+)";/gm;
const STUBS = /^(?:await )?(?:stubModule|setupPrismaMock)\(/m;
const APP_CODE = /^@\/(client|api|workers)\/(?!.*\.json$)/;

export function importedBeforeStubs(source: string): string[] {
  if (!STUBS.test(source)) return [];
  return [...source.matchAll(STATIC_IMPORT)].flatMap(([, names, path]) => {
    if (!names || !path || !APP_CODE.test(path)) return [];
    const braces = names.match(/^\{([\s\S]*)\}$/)?.[1];
    const onlyTypes = braces
      ?.split(",")
      .map((name) => name.trim())
      .filter(Boolean)
      .every((name) => name.startsWith("type "));
    return onlyTypes ? [] : [path];
  });
}

describe("app code is imported after the stubs", () => {
  test("no test file that stubs a module imports app code above it", async () => {
    const found: string[] = [];
    let read = 0;
    for await (const file of new Bun.Glob(FILES).scan(ROOT)) {
      read += 1;
      const source = await Bun.file(join(ROOT, file)).text();
      for (const path of importedBeforeStubs(source))
        found.push(`${file}: ${path}`);
    }
    expect(read).toBeGreaterThan(0);
    expect(found.sort()).toEqual([]);
  });

  test("a value is caught in any form of import, and a type is not", () => {
    const stub = 'await stubModule("@/client/lib/api", {});\n';
    const value = 'import { a, type B } from "@/client/lib/a";\n';
    expect(importedBeforeStubs(value + stub)).toEqual(["@/client/lib/a"]);
    expect(
      importedBeforeStubs(`import a from "@/api/lib/a";\n${stub}`),
    ).toEqual(["@/api/lib/a"]);
    expect(
      importedBeforeStubs(`import {\n  a,\n} from "@/client/lib/a";\n${stub}`),
    ).toEqual(["@/client/lib/a"]);
    expect(
      importedBeforeStubs(
        `import type { B } from "@/client/lib/a";\nimport { type C } from "@/client/lib/a";\nimport pt from "@/client/locales/pt-BR.json";\n${stub}`,
      ),
    ).toEqual([]);
    expect(importedBeforeStubs(value)).toEqual([]);
    for (const prisma of ["await setupPrismaMock();", "setupPrismaMock();"])
      expect(importedBeforeStubs(`${value}\n${prisma}\n`)).toEqual([
        "@/client/lib/a",
      ]);
  });
});
