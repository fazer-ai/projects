import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OWN_INPUTS,
  type Reason,
  type RootName,
  type RootSelection,
  selectTests,
  TEST_ROOTS,
} from "@/../scripts/lib/test-selection";
import {
  BATCH_FILES,
  COMMIT_INDEX,
  commandsFor,
  envFor,
  filesToRun,
  readIndex,
  roots,
  testPath,
  withoutLocalBin,
} from "@/../scripts/test-staged";

// NOTE: fazer-ai/projects#280. The pre-commit hook runs the tests a staged change can reach instead
// of the whole suite. Every case below is one way a narrow selection could skip a test that the
// change breaks, or pass when it should fail.

const BUNFIG = `[test]
preload = ["./tests/happy-dom.ts", "./tests/setup.ts"]
root = "./tests"
`;

// NOTE: a small repository: two modules under a central one, a leaf under a page under a shell and
// behind a directory's index, a doc, a stylesheet, the preloads, a fence, a sweep through a helper,
// and one test per root.
function repo(
  extra: Record<string, string> = {},
): Map<string, string | undefined> {
  const files: Record<string, string> = {
    "bunfig.toml": BUNFIG,
    "package.json": "{}",
    "docs/guide.md": "# Guide",
    "docs/unread.md": "# Nobody reads this",
    "public/index.css": ":root {}",
    "prisma/schema.prisma": "model A { id Int @id }",
    "src/core.ts": "export const core = 1;",
    "src/api/a.ts": 'import { core } from "@/core";\nexport const a = core;',
    "src/api/b.ts": 'import { core } from "../core";\nexport const b = core;',
    "src/client/leaf.ts": "export const leaf = 1;",
    "src/client/page.tsx":
      'import { leaf } from "./leaf";\nexport const Page = () => leaf;',
    "src/client/shell.tsx":
      'import { Page } from "./page";\nexport const Shell = () => Page;',
    "src/client/widgets/index.ts": 'export { leaf } from "../leaf";',
    "src/client/guard.ts": "export const guard = 1;",
    "src/enums.ts": 'export { Kind } from "@/../generated/prisma/enums";',
    "tests/happy-dom.ts": "export {};",
    "tests/setup.ts": 'import { guard } from "@/client/guard";\nguard;',
    "tests/utils/walk.ts":
      'import { Glob } from "bun";\nexport const walk = () => [...new Glob("src/**/*.ts").scanSync(".")];',
    "tests/api/a.test.ts": 'import { a } from "@/api/a";\na;',
    "tests/api/b.test.ts": 'import { b } from "@/api/b";\nb;',
    "tests/client/page.test.tsx":
      'import { Page } from "@/client/page";\nPage;',
    "tests/client/shell.test.tsx":
      'import { Shell } from "@/client/shell";\nShell;',
    "tests/client/widgets.test.ts":
      'import { leaf } from "@/client/widgets";\nleaf;',
    "tests/client/stubbed.test.tsx":
      'await stubModule("@/client/leaf", { leaf: 2 });',
    "tests/docs.test.ts": 'const doc = await Bun.file("docs/guide.md").text();',
    "tests/css.test.ts":
      'import path from "node:path";\nconst css = await Bun.file(path.resolve(import.meta.dir, "../public/index.css")).text();',
    "tests/enums.test.ts": 'import { Kind } from "@/enums";\nKind;',
    "tests/source-fence.test.ts": "export {};",
    "tests/walks.test.ts":
      'import { walk } from "@/tests/utils/walk";\nwalk();',
    "tests/lists.test.ts":
      'import { readdir } from "node:fs/promises";\nawait readdir(process.env.DIR as string);',
    "docs/helper.md": "# Read by a helper",
    "tests/utils/doc.ts":
      'export const doc = () => Bun.file("docs/helper.md").text();',
    "tests/helper-doc.test.ts":
      'import { doc } from "./utils/doc";\nawait doc();',
    "tests/fixtures/sample.test.ts": "export {};",
    "real-module-tests/client/leaf.test.ts":
      'import { leaf } from "@/client/leaf";\nleaf;',
    "real-i18n-tests/client/page.test.tsx":
      'import { Page } from "@/client/page";\nPage;',
    "integration-tests/core.test.ts": 'import { core } from "@/core";\ncore;',
    "integration-tests/routes.test.ts":
      'import { Glob } from "bun";\nfor (const f of new Glob("src/client/**/*.tsx").scanSync(".")) await Bun.file(f).text();',
    "layout-tests/pages.test.ts":
      'import { Glob } from "bun";\nfor (const f of new Glob("src/client/**/*.tsx").scanSync(".")) await Bun.file(f).text();',
    ...extra,
  };
  return new Map(Object.entries(files));
}

const FENCES = [
  "tests/lists.test.ts",
  "tests/source-fence.test.ts",
  "tests/walks.test.ts",
];

function run(
  staged: (string | { deleted: string })[],
  files: Map<string, string | undefined> = repo(),
) {
  const { roots: selection, unresolved } = selectTests({
    files,
    staged: staged.map((entry) =>
      typeof entry === "string"
        ? { path: entry, deleted: false }
        : { path: entry.deleted, deleted: true },
    ),
  });
  const picked = new Map<string, Reason>();
  const whole = new Map<RootName, string>();
  for (const root of selection) {
    for (const [file, reason] of root.files) picked.set(file, reason);
    if (root.whole) whole.set(root.root.name, root.whole);
  }
  const beyondFences = [...picked.keys()]
    .filter((file) => !FENCES.includes(file))
    .sort();
  return { picked, whole, beyondFences, unresolved };
}

describe("selecting the tests of a commit", () => {
  test("a leaf selects the tests that import it, through any number of modules between them, and no other", () => {
    const { picked, whole, beyondFences } = run(["src/client/leaf.ts"]);
    // NOTE: routes.test.ts reads page.tsx as text, and a test that reads a module's source may walk
    // its imports too (cli-app-independence does), so a read is followed back like an import.
    expect(beyondFences).toEqual([
      "integration-tests/routes.test.ts",
      "layout-tests/pages.test.ts",
      "real-i18n-tests/client/page.test.tsx",
      "real-module-tests/client/leaf.test.ts",
      "tests/client/page.test.tsx",
      "tests/client/shell.test.tsx",
      "tests/client/stubbed.test.tsx",
      "tests/client/widgets.test.ts",
    ]);
    expect(picked.get("tests/client/page.test.tsx")).toBe("imports");
    expect(picked.get("tests/client/shell.test.tsx")).toBe("imports");
    expect(whole.size).toBe(0);
  });

  test("a computed import is followed through a template, a const and a loop over strings, to the module it names", () => {
    // NOTE: the shapes this repository uses: a query that forces a fresh module, a path the
    // type-checker must not follow, a loop over config files next to the test.
    const files = repo({
      "src/core.config.cjs": "module.exports = {};",
      "tests/fresh.test.ts": `const MODULE = "@/core";\nawait import(\`\${MODULE}?reload=\${Date.now()}\`);`,
      "tests/url.test.ts": `const url = \`@/core?v=\${Math.random()}\`;\nawait import(url);`,
      "tests/hidden.test.ts":
        'const WORKER = "../src/core.ts";\nawait import(WORKER);',
      "tests/configs.test.ts": `for (const config of ["core.config.cjs"]) await import(\`\${import.meta.dir}/../src/\${config}\`);`,
    });
    const { picked, unresolved } = run(["src/core.ts"], files);
    expect(unresolved).toEqual([]);
    expect(picked.get("tests/fresh.test.ts")).toBe("imports");
    expect(picked.get("tests/url.test.ts")).toBe("imports");
    expect(picked.get("tests/hidden.test.ts")).toBe("imports");
    expect(picked.has("tests/configs.test.ts")).toBe(false);
    expect(
      run(["src/core.config.cjs"], files).picked.get("tests/configs.test.ts"),
    ).toBe("imports");
  });

  test("a computed import whose value can change after it is written is reported, never read as its first value", () => {
    // NOTE: Codex r7 on #301: each of these was resolved to `./core` or `./a`, the module the runtime
    // does not load, so a change to the one it does load selected nothing and reported nothing. A
    // local function, a property, a spread, a `+`: anything but a string, a template and a const of
    // one is a value the selector does not follow.
    const files = repo({
      "src/core.extra.ts": "export const extra = 1;",
      "src/a.ts": "export const a = 1;",
      "src/b.ts": "export const b = 1;",
      "src/concat.ts": 'export const load = () => import("./core" + ".extra");',
      "src/spread.ts":
        'const paths = { value: "./a", ...{ value: "./b" } };\nexport const load = () => import(paths.value);',
      "src/assigned.ts":
        'const paths = { value: "./a" };\npaths.value = "./b";\nexport const load = () => import(paths.value);',
      "src/called.ts":
        'const target = () => "./core";\nexport const load = () => import(target());',
      "tests/concat.test.ts": 'import { load } from "@/concat";\nload;',
      "tests/spread.test.ts": 'import { load } from "@/spread";\nload;',
      "tests/assigned.test.ts": 'import { load } from "@/assigned";\nload;',
      "tests/called.test.ts": 'import { load } from "@/called";\nload;',
    });
    const extra = run(["src/core.extra.ts"], files);
    expect(extra.picked.get("tests/concat.test.ts")).toBe("unresolved");
    const b = run(["src/b.ts"], files);
    expect(b.picked.get("tests/spread.test.ts")).toBe("unresolved");
    expect(b.picked.get("tests/assigned.test.ts")).toBe("unresolved");
    expect(b.unresolved).toEqual([
      { file: "src/assigned.ts", specifier: "<computed path>" },
      { file: "src/called.ts", specifier: "<computed path>" },
      { file: "src/concat.ts", specifier: "<computed path>" },
      { file: "src/spread.ts", specifier: "<computed path>" },
    ]);
  });

  test("a read whose object or name changes after it is written runs on every commit", () => {
    // NOTE: the same class as Codex r7 on #301, on the read side: a later write, a spread and a `+=`
    // change the path the read takes, so the value written first is not the one read.
    const files = repo({
      "tests/spread-read.test.ts":
        'const paths = { doc: "docs/guide.md", ...{ doc: process.env.DOC as string } };\nawait Bun.file(paths.doc).text();',
      "tests/assigned-read.test.ts":
        'const paths = { doc: "docs/guide.md" };\npaths.doc = process.env.DOC as string;\nawait Bun.file(paths.doc).text();',
      "tests/appended-read.test.ts":
        'let doc = "docs/guide.md";\ndoc += process.env.EXT as string;\nawait Bun.file(doc).text();',
      "tests/pushed-read.test.ts":
        'const docs = ["docs/guide.md"];\ndocs.push(process.env.DOC as string);\nfor (const doc of docs) await Bun.file(doc).text();',
      "tests/later-key.test.ts":
        'const paths = { doc: process.env.DOC as string, doc: "docs/guide.md" };\nawait Bun.file(paths.doc).text();',
    });
    const { picked } = run(["docs/unread.md"], files);
    expect(picked.get("tests/spread-read.test.ts")).toBe("fence");
    expect(picked.get("tests/assigned-read.test.ts")).toBe("fence");
    expect(picked.get("tests/appended-read.test.ts")).toBe("fence");
    expect(picked.get("tests/pushed-read.test.ts")).toBe("fence");
    // NOTE: the last of two equal keys is the value.
    expect(picked.has("tests/later-key.test.ts")).toBe(false);
  });

  test("an alias that climbs out of src/ resolves to the file it names", () => {
    // NOTE: `@/../scripts/lib/tool` was read as `src/../scripts/lib/tool`, which matched nothing, so a
    // change to the module never selected its test (Codex r3 on #301).
    const files = repo({
      "scripts/lib/tool.ts": "export const tool = 1;",
      "tests/scripts/tool.test.ts":
        'import { tool } from "@/../scripts/lib/tool";\ntool;',
    });
    const { picked, unresolved } = run(["scripts/lib/tool.ts"], files);
    expect(picked.get("tests/scripts/tool.test.ts")).toBe("imports");
    expect(unresolved).toEqual([]);
  });

  test("a local import the selector cannot resolve is never dropped: every test that reaches it runs", () => {
    const files = repo({
      "tests/missing.test.ts": 'import { gone } from "@/client/gone";\ngone;',
      "src/client/broken.ts": 'export { x } from "./nowhere";',
      "tests/client/broken.test.ts": 'import { x } from "@/client/broken";\nx;',
      "tests/computed.test.ts": `const name = process.env.NAME as string;\nawait import(\`./cases/\${name}\`);`,
    });
    const { picked, unresolved } = run(["docs/unread.md"], files);
    expect(unresolved).toEqual([
      { file: "src/client/broken.ts", specifier: "./nowhere" },
      { file: "tests/computed.test.ts", specifier: "<computed path>" },
      { file: "tests/missing.test.ts", specifier: "@/client/gone" },
    ]);
    expect(picked.get("tests/missing.test.ts")).toBe("unresolved");
    expect(picked.get("tests/client/broken.test.ts")).toBe("unresolved");
    expect(picked.get("tests/computed.test.ts")).toBe("unresolved");
    expect(picked.has("tests/api/a.test.ts")).toBe(false);
  });

  test("a central module selects every test that reaches it, in every root, by any spelling", () => {
    const { beyondFences, whole } = run(["src/core.ts"]);
    expect(beyondFences).toEqual([
      "integration-tests/core.test.ts",
      "tests/api/a.test.ts",
      "tests/api/b.test.ts",
    ]);
    expect(whole.size).toBe(0);
  });

  test("the fences and sweeps run on every commit, a doc that nothing reads included", () => {
    const { picked, beyondFences, whole } = run(["docs/unread.md"]);
    expect(beyondFences).toEqual([]);
    expect(picked.get("tests/source-fence.test.ts")).toBe("fence");
    expect(picked.get("tests/walks.test.ts")).toBe("fence");
    expect(picked.get("tests/lists.test.ts")).toBe("fence");
    expect(whole.size).toBe(0);
  });

  test("an integration sweep runs when a staged path is under what it lists, not on every commit", () => {
    expect(
      run(["docs/unread.md"]).picked.has("integration-tests/routes.test.ts"),
    ).toBe(false);
    expect(
      run(["src/client/page.tsx"]).picked.get(
        "integration-tests/routes.test.ts",
      ),
    ).toBe("reads");
  });

  test("a layout sweep runs like an integration one: when a staged path is under what it lists", () => {
    expect(
      run(["docs/unread.md"]).picked.has("layout-tests/pages.test.ts"),
    ).toBe(false);
    expect(
      run(["src/client/page.tsx"]).picked.get("layout-tests/pages.test.ts"),
    ).toBe("reads");
  });

  test("a file read as text selects the test that reads it, by a root path or one relative to the test", () => {
    expect(run(["docs/guide.md"]).beyondFences).toEqual(["tests/docs.test.ts"]);
    expect(run(["docs/guide.md"]).picked.get("tests/docs.test.ts")).toBe(
      "reads",
    );
    expect(run(["public/index.css"]).beyondFences).toEqual([
      "tests/css.test.ts",
    ]);
  });

  test("a file a helper reads selects the tests that import the helper, as a read", () => {
    const { beyondFences, picked } = run(["docs/helper.md"]);
    expect(beyondFences).toEqual(["tests/helper-doc.test.ts"]);
    expect(picked.get("tests/helper-doc.test.ts")).toBe("reads");
  });

  test("a file read by its bare name selects the test that reads it", () => {
    const files = repo({
      "tests/fixtures/source/api.json": "{}",
      "tests/source.test.ts": `const DIR = process.env.FIXTURES as string;\nawait Bun.file(\`\${DIR}api.json\`).json();`,
    });
    const { beyondFences, picked } = run(
      ["tests/fixtures/source/api.json"],
      files,
    );
    expect(beyondFences).toEqual(["tests/source.test.ts"]);
    expect(picked.get("tests/source.test.ts")).toBe("reads");
  });

  test("a path relative to the test names the file next to it, not one of the same name elsewhere", () => {
    const files = repo({
      "tests/client/fixtures/row.json": "{}",
      "tests/api/fixtures/row.json": "{}",
      "tests/client/row.test.ts":
        'await Bun.file(new URL("./fixtures/row.json", import.meta.url).pathname).json();',
    });
    expect(
      run(["tests/client/fixtures/row.json"], files).picked.get(
        "tests/client/row.test.ts",
      ),
    ).toBe("reads");
    expect(
      run(["tests/api/fixtures/row.json"], files).picked.has(
        "tests/client/row.test.ts",
      ),
    ).toBe(false);
  });

  test("a file read by the end of its path, or under a directory the test names, selects the test", () => {
    const files = repo({
      "tests/fixtures/sets/one/data.json": "{}",
      "tests/fixtures/sets/two/data.json": "{}",
      "tests/suffix.test.ts": `const ROOT = process.env.ROOT as string;\nawait Bun.file(\`\${ROOT}sets/one/data.json\`).json();`,
      "tests/dir.test.ts": `import { join } from "node:path";\nawait Bun.file(join("tests/fixtures/sets/two", process.env.NAME as string)).json();`,
    });
    const one = run(["tests/fixtures/sets/one/data.json"], files);
    expect(one.beyondFences).toEqual(["tests/suffix.test.ts"]);
    expect(one.picked.get("tests/suffix.test.ts")).toBe("reads");
    const two = run(["tests/fixtures/sets/two/data.json"], files);
    expect(two.beyondFences).toEqual(["tests/dir.test.ts"]);
    expect(two.picked.get("tests/dir.test.ts")).toBe("reads");
  });

  test("a test that reads a path the selector cannot name runs on every commit", () => {
    const files = repo({
      "tests/opaque.test.ts":
        'import { where } from "./utils/where";\nawait Bun.file(where()).text();',
      "tests/utils/where.ts":
        "export const where = () => process.env.SOMEWHERE as string;",
    });
    expect(
      run(["docs/unread.md"], files).picked.get("tests/opaque.test.ts"),
    ).toBe("fence");
  });

  test("a reader imported under another name is a read", () => {
    const files = repo({
      "docs/named.md": "",
      "tests/renamed.test.ts":
        'import { readFileSync as read } from "node:fs";\nread(process.env.DOC as string, "utf8");',
      "tests/renamed-named.test.ts":
        'import { readFile as load } from "node:fs/promises";\nawait load("docs/named.md", "utf8");',
    });
    expect(
      run(["docs/unread.md"], files).picked.get("tests/renamed.test.ts"),
    ).toBe("fence");
    expect(
      run(["docs/unread.md"], files).picked.get("tests/renamed-named.test.ts"),
    ).toBeUndefined();
    expect(
      run(["docs/named.md"], files).picked.get("tests/renamed-named.test.ts"),
    ).toBe("reads");
  });

  test("one read the selector cannot follow makes the test run on every commit, whatever else it reads", () => {
    // NOTE: pwa-manifest.test.ts read the manifest and the stylesheet by name and each icon through
    // `pngSize(path)` with the path out of the manifest's JSON, so a commit touching only an icon
    // selected nothing (Codex r2 on #301).
    const files = repo({
      "public/manifest.webmanifest": "{}",
      "public/assets/pwa/icon-192.png": "",
      "tests/icons.test.ts": [
        'const manifest = await Bun.file("public/manifest.webmanifest").json();',
        'const css = await Bun.file("public/index.css").text();',
        "async function size(path: string) {",
        "  return (await Bun.file(path).bytes()).length;",
        "}",
        `for (const icon of manifest.icons) await size(\`public\${icon.src}\`);`,
      ].join("\n"),
    });
    expect(
      run(["public/assets/pwa/icon-192.png"], files).picked.get(
        "tests/icons.test.ts",
      ),
    ).toBe("fence");
    const deleted = new Map(files);
    deleted.delete("public/assets/pwa/icon-192.png");
    expect(
      run([{ deleted: "public/assets/pwa/icon-192.png" }], deleted).picked.get(
        "tests/icons.test.ts",
      ),
    ).toBe("fence");
  });

  test("a read is followed through its own scope, the calls of its function, a destructuring and a scratch directory", () => {
    const files = repo({
      // NOTE: the read's `file` is the loop over two names; the other loop's `file` is data and
      // reads nothing, so it must not make the read unfollowable.
      "tests/scoped.test.ts": [
        'for (const file of ["docs/guide.md", "public/index.css"]) await Bun.file(file).text();',
        "const results = [{ file: 1 }];",
        "for (const { file } of results) console.log(file);",
      ].join("\n"),
      "tests/called.test.ts": [
        "const read = (path: string) => Bun.file(path).text();",
        'await read("docs/guide.md");',
      ].join("\n"),
      "tests/scratch.test.ts": [
        'import { mkdtemp } from "node:fs/promises";',
        'import { join, tmpdir } from "node:path";',
        "let out: string;",
        'out = await mkdtemp(join(tmpdir(), "x-"));',
        'await Bun.file(join(out, "report.md")).text();',
      ].join("\n"),
      "tests/uncalled.test.ts":
        "export const read = (path: string) => Bun.file(path).text();",
      "tests/each.test.ts":
        'test.each(["docs/guide.md"])("%s", async (doc) => { await Bun.file(doc).text(); });',
      "tests/destructured.test.ts":
        'const [first] = ["docs/guide.md"];\nawait Bun.file(first).text();',
      "tests/picked.test.ts": `const docs = [{ label: "guide", dir: "docs" }];\nfor (const { dir } of docs) await Bun.file(\`\${dir}/guide.md\`).text();\nconst cases = { doc: "docs/guide.md", count: 1 };\nawait Bun.file(cases.doc).text();`,
      "tests/iife.test.ts": [
        'import { mkdtemp } from "node:fs/promises";',
        'import { join, tmpdir } from "node:path";',
        'const dir = await (async () => mkdtemp(join(tmpdir(), "x-")))();',
        'await Bun.file(join(dir, "report.json")).json();',
      ].join("\n"),
      "tests/returns.test.ts": [
        "function pick(flag: boolean) {",
        '  if (flag) return "docs/guide.md";',
        "  return process.env.ELSEWHERE as string;",
        "}",
        "await Bun.file(pick(true)).text();",
      ].join("\n"),
      // NOTE: one call names a file and the other passes data: the parameter is followed only when
      // every call names one.
      "tests/twice.test.ts": [
        'import { readFileSync } from "node:fs";',
        'const read = (path: string) => readFileSync(path, "utf8");',
        'read("docs/guide.md");',
        "read(process.env.ELSEWHERE as string);",
      ].join("\n"),
    });
    const { picked } = run(["docs/guide.md"], files);
    expect(picked.get("tests/scoped.test.ts")).toBe("reads");
    expect(picked.get("tests/called.test.ts")).toBe("reads");
    expect(picked.get("tests/each.test.ts")).toBe("reads");
    expect(picked.get("tests/destructured.test.ts")).toBe("reads");
    expect(picked.get("tests/twice.test.ts")).toBe("fence");
    expect(picked.get("tests/picked.test.ts")).toBe("reads");
    expect(picked.get("tests/returns.test.ts")).toBe("fence");
    expect(
      run(["docs/unread.md"], files).picked.has("tests/iife.test.ts"),
    ).toBe(false);
    expect(
      run(["docs/unread.md"], files).picked.has("tests/scratch.test.ts"),
    ).toBe(false);
    expect(
      run(["docs/unread.md"], files).picked.get("tests/uncalled.test.ts"),
    ).toBe("fence");
  });

  test("a path counts as followed only when every branch it can take is: a read, an import and a listing", () => {
    // NOTE: Codex r4 on #301: `import(flag ? "./a" : process.env.MODULE!)` was taken as resolved
    // because "./a" was, and the opaque branch dropped out of the selection and of the fence.
    const files = repo({
      "tests/branch-read.test.ts":
        'const flag = Math.random() > 0.5;\nawait Bun.file(flag ? "docs/guide.md" : (process.env.FILE as string)).text();',
      "tests/default-read.test.ts":
        'await Bun.file(process.env.FILE ?? "docs/guide.md").text();',
      "tests/named-branch.test.ts":
        'const flag = Math.random() > 0.5;\nconst doc = flag ? "docs/guide.md" : (process.env.FILE as string);\nawait Bun.file(doc).text();',
      "tests/branch-import.test.ts":
        'const flag = Math.random() > 0.5;\nawait import(flag ? "../src/core" : (process.env.MODULE as string));',
      "tests/both-branches.test.ts":
        'const flag = Math.random() > 0.5;\nawait Bun.file(flag ? "docs/guide.md" : "docs/unread.md").text();',
      "tests/array-branch.test.ts":
        'for (const doc of ["docs/guide.md", process.env.FILE as string]) await Bun.file(doc).text();',
      "tests/utils/pick.ts":
        "export const pick = (path: string) => path;\nexport class Where {\n  constructor(readonly path: string) {}\n}",
      "tests/unknown-call.test.ts":
        'import { pick } from "./utils/pick";\nawait Bun.file(pick("docs/guide.md")).text();',
      "tests/unknown-new.test.ts":
        'import { Where } from "./utils/pick";\nawait Bun.file(String(new Where("docs/guide.md"))).text();',
      "tests/plus.test.ts":
        'const root = process.env.ROOT as string;\nawait Bun.file(root + "docs/guide.md").text();',
      "integration-tests/scan-dir.test.ts": `import { Glob } from "bun";\nfor (const f of new Glob("**/*.tsx").scanSync("src/client")) await Bun.file(\`src/client/\${f}\`).text();`,
      "integration-tests/branch-listing.test.ts":
        'import { Glob } from "bun";\nconst flag = Math.random() > 0.5;\nfor (const f of new Glob(flag ? "src/client/**/*.tsx" : (process.env.P as string)).scanSync(".")) f;',
    });
    const { picked, unresolved } = run(["docs/unread.md"], files);
    expect(picked.get("tests/branch-read.test.ts")).toBe("fence");
    expect(picked.get("tests/default-read.test.ts")).toBe("fence");
    expect(picked.get("tests/named-branch.test.ts")).toBe("fence");
    expect(picked.get("tests/array-branch.test.ts")).toBe("fence");
    // NOTE: a call or a constructor the selector does not know may return anything.
    expect(picked.get("tests/unknown-call.test.ts")).toBe("fence");
    expect(picked.get("tests/unknown-new.test.ts")).toBe("fence");
    // NOTE: the pieces of one path: one naming a file names it.
    expect(picked.has("tests/plus.test.ts")).toBe(false);
    expect(run(["docs/guide.md"], files).picked.get("tests/plus.test.ts")).toBe(
      "reads",
    );
    expect(picked.get("tests/branch-import.test.ts")).toBe("unresolved");
    // NOTE: a Glob is judged with the directory its scan goes over.
    expect(picked.has("integration-tests/scan-dir.test.ts")).toBe(false);
    expect(
      run(["src/client/page.tsx"], files).picked.get(
        "integration-tests/scan-dir.test.ts",
      ),
    ).toBe("reads");
    expect(picked.get("integration-tests/branch-listing.test.ts")).toBe(
      "fence",
    );
    expect(unresolved).toEqual([
      { file: "tests/branch-import.test.ts", specifier: "<computed path>" },
    ]);
    // NOTE: with every branch naming a file, the test is selected by what it names, and only then.
    expect(picked.get("tests/both-branches.test.ts")).toBe("reads");
    expect(
      run(["src/client/leaf.ts"], files).picked.has(
        "tests/both-branches.test.ts",
      ),
    ).toBe(false);
  });

  test("prisma/ runs the whole of the unit, integration and layout roots", () => {
    const { whole } = run(["prisma/schema.prisma"]);
    expect(Object.fromEntries(whole)).toEqual({
      unit: "prisma/schema.prisma",
      integration: "prisma/schema.prisma",
      layout: "prisma/schema.prisma",
    });
    expect(
      run(["prisma/migrations/1_init/migration.sql"]).whole.get("integration"),
    ).toBe("prisma/migrations/1_init/migration.sql");
  });

  test("the generated Prisma client stands for the schema, so the code that reads its enums is selected in every root", () => {
    expect(
      run(["prisma/schema.prisma"]).picked.get("tests/enums.test.ts"),
    ).toBe("imports");
  });

  test("bunfig.toml, package.json, a preload and what a preload imports run every root whole", () => {
    for (const path of [
      "bunfig.toml",
      "package.json",
      "tests/setup.ts",
      "src/client/guard.ts",
    ]) {
      const { whole } = run([path]);
      expect([...whole.keys()].sort()).toEqual([
        "integration",
        "layout",
        "real-i18n",
        "real-modules",
        "unit",
      ]);
      expect(whole.get("unit")).toBe(path);
    }
  });

  // NOTE: a whole root is CI's; the hook keeps only the tests one edge away from a staged path. A
  // `direct` that took the transitive closure would put back the hundreds of files the change was
  // kept off the machine for; one that missed the edge would drop the test of the file itself.
  test("a whole root marks as direct the tests with an edge to a staged path and the ones whose helper reads one", () => {
    const files = repo({
      "tests/guard.test.ts": 'import { guard } from "@/client/guard";\nguard;',
      "biome-plugins/rule.grit": "rule",
      "integration-tests/helpers/rule.ts":
        'export const rule = () => Bun.file("biome-plugins/rule.grit").text();',
      "integration-tests/rule-fence.test.ts":
        'import { rule } from "./helpers/rule";\nawait rule();',
      "integration-tests/helpers/app.ts":
        'import { guard } from "@/client/guard";\nexport const app = guard;',
      "integration-tests/app.test.ts":
        'import { app } from "./helpers/app";\napp;',
      "src/client/uses-guard.ts":
        'import { guard } from "./guard";\nexport const uses = guard;',
      "tests/uses-guard.test.ts":
        'import { uses } from "@/client/uses-guard";\nuses;',
    });
    const { roots: selection } = selectTests({
      files,
      staged: [
        { path: "src/client/guard.ts", deleted: false },
        { path: "biome-plugins/rule.grit", deleted: false },
      ],
    });
    const unit = selection.find(({ root }) => root.name === "unit");
    expect(unit?.whole).toBe("src/client/guard.ts");
    expect(unit?.files.get("tests/uses-guard.test.ts")).toBe("imports");
    expect([...(unit?.direct ?? [])]).toEqual(["tests/guard.test.ts"]);
    // NOTE: a sweep that reads its rule through a helper is the test of that rule; a test that only
    // imports the app through a helper is not direct, or a shared helper would bring the root back.
    const integration = selection.find(
      ({ root }) => root.name === "integration",
    );
    expect(integration?.whole).toBe("src/client/guard.ts");
    expect(integration?.files.get("integration-tests/app.test.ts")).toBe(
      "imports",
    );
    expect([...(integration?.direct ?? [])]).toEqual([
      "integration-tests/rule-fence.test.ts",
    ]);
  });

  test("a preload added to bunfig.toml is a safety net from the staged bunfig on, with no list to update", () => {
    const files = repo({
      "bunfig.toml": BUNFIG.replace(
        '"./tests/setup.ts"',
        '"./tests/setup.ts", "./tests/extra.ts"',
      ),
      "tests/extra.ts": "export {};",
    });
    expect(run(["tests/extra.ts"], files).whole.get("unit")).toBe(
      "tests/extra.ts",
    );
    expect(run(["tests/extra.ts"]).whole.size).toBe(0);
  });

  test("a staged test runs itself", () => {
    const files = repo({ "tests/new.test.ts": "export {};" });
    expect(
      run(["tests/new.test.ts"], files).picked.get("tests/new.test.ts"),
    ).toBe("staged");
  });

  test("a deleted test runs nothing and breaks nothing, and a renamed one runs at its new path", () => {
    const deleted = repo();
    deleted.delete("tests/api/a.test.ts");
    expect(
      run([{ deleted: "tests/api/a.test.ts" }], deleted).beyondFences,
    ).toEqual([]);

    const renamed = repo({
      "tests/api/a2.test.ts": 'import { a } from "@/api/a";\na;',
    });
    renamed.delete("tests/api/a.test.ts");
    expect(
      run([{ deleted: "tests/api/a.test.ts" }, "tests/api/a2.test.ts"], renamed)
        .beyondFences,
    ).toEqual(["tests/api/a2.test.ts"]);
  });

  test("a deleted module selects the tests that still import it, which now fail", () => {
    const files = repo();
    files.delete("src/api/a.ts");
    expect(run([{ deleted: "src/api/a.ts" }], files).beyondFences).toEqual([
      "tests/api/a.test.ts",
    ]);
    // NOTE: as an import of the deleted file, not as an import the selector cannot resolve.
    expect(
      run([{ deleted: "src/api/a.ts" }], files).picked.get(
        "tests/api/a.test.ts",
      ),
    ).toBe("imports");
  });

  test("a test under fixtures/ is data, never a test to run", () => {
    expect(
      run(["tests/fixtures/sample.test.ts"]).picked.has(
        "tests/fixtures/sample.test.ts",
      ),
    ).toBe(false);
  });
});

// NOTE: Codex r6 on #301: whether a computed import is followed and what it adds to the graph were
// answered by two functions, and `import(target())` with `const target = () => "./core"` was taken
// as followed while adding no edge. One answer decides both now, for an import and for a read; these
// hold it to that over generated expressions: one judged followed reaches exactly the files it
// names, and one with a value out of sight is reported.
describe("generated path expressions", () => {
  // NOTE: a seeded generator, so a failure replays.
  const random = (() => {
    let state = 0x2801;
    return (n: number) => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return Math.floor(state / 65536) % n;
    };
  })();
  type Expected = Set<number> | "opaque";
  const union = (a: Expected, b: Expected): Expected =>
    a === "opaque" || b === "opaque" ? "opaque" : new Set([...a, ...b]);

  function expression(
    kind: "import" | "read",
    depth: number,
    declarations: string[],
  ): { code: string; expected: Expected } {
    const literal = () => {
      const i = random(4);
      return {
        code: kind === "import" ? `"../m${i}"` : `"docs/d${i}.md"`,
        expected: new Set([i]),
      };
    };
    if (depth === 0) {
      return random(5) === 0
        ? { code: "(process.env.ELSEWHERE as string)", expected: "opaque" }
        : literal();
    }
    const sub = () => expression(kind, depth - 1, declarations);
    // NOTE: a declaration's number is taken after its parts are generated, which declare their own.
    const next = () => declarations.length;
    // NOTE: a computed import follows only a string, a template and a const of one (Codex r7 on
    // #301); anything else is out of sight, whatever it holds.
    if (kind === "import")
      switch (random(5)) {
        case 0:
          return literal();
        case 1: {
          const a = sub();
          const id = next();
          declarations.push(`const v${id} = ${a.code};`);
          return { code: `v${id}`, expected: a.expected };
        }
        case 2: {
          // NOTE: a query after the module name loads the same module.
          const a = sub();
          return {
            code: `\`\${${a.code}}?v=\${Math.random()}\``,
            expected: a.expected,
          };
        }
        case 3:
          return {
            code: "(process.env.ELSEWHERE as string)",
            expected: "opaque",
          };
        default: {
          const [a, b] = [sub(), sub()];
          const id = next();
          declarations.push(`const f${id} = () => ${a.code};`);
          const shapes = [
            `(flag ? ${a.code} : ${b.code})`,
            `(${a.code} ?? ${b.code})`,
            `(${a.code} + ${b.code})`,
            `pick(${a.code})`,
            `{ value: ${a.code} }.value`,
            `f${id}()`,
          ];
          return {
            code: shapes[random(shapes.length)] as string,
            expected: "opaque",
          };
        }
      }
    switch (random(9)) {
      case 0:
        return literal();
      case 1:
        return {
          code: "(process.env.ELSEWHERE as string)",
          expected: "opaque",
        };
      case 2: {
        const [a, b] = [sub(), sub()];
        return {
          code: `(flag ? ${a.code} : ${b.code})`,
          expected: union(a.expected, b.expected),
        };
      }
      case 3: {
        const [a, b] = [sub(), sub()];
        return {
          code: `(${a.code} ?? ${b.code})`,
          expected: union(a.expected, b.expected),
        };
      }
      case 4: {
        const a = sub();
        const id = next();
        declarations.push(`const v${id} = ${a.code};`);
        return { code: `v${id}`, expected: a.expected };
      }
      case 5: {
        const a = sub();
        const id = next();
        declarations.push(`const f${id} = () => ${a.code};`);
        return { code: `f${id}()`, expected: a.expected };
      }
      case 6: {
        const [a, b] = [sub(), sub()];
        const id = next();
        declarations.push(
          `function g${id}(on: boolean) {\n  if (on) return ${a.code};\n  return ${b.code};\n}`,
        );
        return {
          code: `g${id}(flag)`,
          expected: union(a.expected, b.expected),
        };
      }
      case 7: {
        const a = sub();
        return { code: `pick(${a.code})`, expected: "opaque" };
      }
      default: {
        // NOTE: the pieces of one path: a piece out of sight does not hide the file another names.
        const a = sub();
        const i = random(4);
        return {
          code: `\`\${${a.code}}docs/d${i}.md\``,
          expected:
            a.expected === "opaque"
              ? new Set([i])
              : new Set([...a.expected, i]),
        };
      }
    }
  }

  const CASES = 150;
  const files = new Map<string, string | undefined>([
    ["src/pick.ts", "export const pick = (path: string) => path;"],
    ["tests/utils/pick.ts", "export const pick = (path: string) => path;"],
  ]);
  for (let i = 0; i < 4; i++) {
    files.set(`src/m${i}.ts`, `export const m${i} = ${i};`);
    files.set(`docs/d${i}.md`, `# ${i}`);
  }
  const imports: Expected[] = [];
  const reads: Expected[] = [];
  for (let n = 0; n < CASES; n++) {
    const declarations: string[] = [];
    const { code, expected } = expression("import", 3, declarations);
    imports.push(expected);
    files.set(
      `src/gen/i${n}.ts`,
      [
        'import { pick } from "../pick";',
        "const flag = Math.random() > 0.5;",
        ...declarations,
        `export const load = () => import(${code});`,
      ].join("\n"),
    );
    files.set(
      `tests/gen/i${n}.test.ts`,
      `import { load } from "@/gen/i${n}";\nload;`,
    );
  }
  for (let n = 0; n < CASES; n++) {
    const declarations: string[] = [];
    const { code, expected } = expression("read", 3, declarations);
    reads.push(expected);
    files.set(
      `tests/gen/r${n}.test.ts`,
      [
        'import { pick } from "../utils/pick";',
        "const flag = Math.random() > 0.5;",
        ...declarations,
        `await Bun.file(${code}).text();`,
      ].join("\n"),
    );
  }
  const select = (path?: string) =>
    selectTests({ files, staged: path ? [{ path, deleted: false }] : [] });
  const unit = (selection: ReturnType<typeof select>) =>
    selection.roots.find((root) => root.root.name === "unit")?.files ??
    new Map();

  test("the generator covers both outcomes", () => {
    for (const all of [imports, reads]) {
      expect(all.filter((e) => e === "opaque").length).toBeGreaterThan(
        CASES / 5,
      );
      expect(all.filter((e) => e !== "opaque").length).toBeGreaterThan(
        CASES / 5,
      );
    }
  });

  test("a computed import with a value out of sight is reported, and one followed adds exactly the modules it names", () => {
    const unresolvedFiles = new Set(select().unresolved.map((u) => u.file));
    const byModule = [0, 1, 2, 3].map((i) => unit(select(`src/m${i}.ts`)));
    imports.forEach((expected, n) => {
      const where = `src/gen/i${n}.ts: ${files.get(`src/gen/i${n}.ts`)}`;
      expect({
        where,
        reported: unresolvedFiles.has(`src/gen/i${n}.ts`),
      }).toEqual({
        where,
        reported: expected === "opaque",
      });
      if (expected === "opaque") return;
      byModule.forEach((picked, i) => {
        expect({
          where,
          module: i,
          reason: picked.get(`tests/gen/i${n}.test.ts`),
        }).toEqual({
          where,
          module: i,
          reason: expected.has(i) ? "imports" : undefined,
        });
      });
    });
  });

  test("a read with a value out of sight runs on every commit, and one followed is selected by every file it names", () => {
    const always = unit(select("docs/unrelated.md"));
    const byDoc = [0, 1, 2, 3].map((i) => unit(select(`docs/d${i}.md`)));
    reads.forEach((expected, n) => {
      const test = `tests/gen/r${n}.test.ts`;
      const where = `${test}: ${files.get(test)}`;
      expect({ where, fence: always.get(test) === "fence" }).toEqual({
        where,
        fence: expected === "opaque",
      });
      if (expected === "opaque") return;
      for (const i of expected)
        expect({ where, doc: i, reason: byDoc[i]?.get(test) }).toEqual({
          where,
          doc: i,
          reason: "reads",
        });
    });
  });
});

// NOTE: on this repository's own index: each module under scripts/ that a test imports through
// `@/../scripts/...` selects that test (Codex r3 on #301: none of them did).
describe("this repository's scripts and their tests", () => {
  test.each([
    ["scripts/lib/pwa-build.ts", "tests/scripts/pwa-build.test.ts"],
    [
      "scripts/lib/template-backlog.ts",
      "tests/scripts/template-backlog.test.ts",
    ],
    ["scripts/lib/openapi-normalize.ts", "tests/scripts/build-openapi.test.ts"],
    ["scripts/lib/test-selection.ts", "tests/scripts/test-staged.test.ts"],
  ])("%s selects %s", async (module, test) => {
    const files = await readIndex();
    const { roots } = selectTests({
      files,
      staged: [{ path: module, deleted: false }],
    });
    // NOTE: selected, whatever the reason: test-staged.test.ts also runs on every commit, since it
    // reads under scratch repositories a helper of its own returns.
    const unit = roots.find((root) => root.root.name === "unit");
    expect(unit?.files.has(test)).toBe(true);
  });

  // NOTE: fazer-ai/projects#669. An edition leaves some of these tests out (docs/editions.md), hence the
  // filter.
  test("a test with inputs of its own runs for each of them, and not on every commit", async () => {
    const files = await readIndex();
    const listed = [...OWN_INPUTS].filter(([path]) => files.has(path));
    expect(listed.length).toBeGreaterThan(0);
    const reasons = (staged: string[]) => {
      const { roots } = selectTests({
        files,
        staged: staged.map((path) => ({ path, deleted: false })),
      });
      const unit = roots.find((root) => root.root.name === "unit");
      return listed.map(([path]) => [path, unit?.files.get(path)]);
    };
    // NOTE: `src/app.ts` is behind every `index.ts`, the name one of them gives a scratch file.
    expect(reasons(["docs/auth.md", "src/app.ts"])).toEqual(
      listed.map(([path]) => [path, undefined]),
    );
    expect(reasons(["tests/utils/workflow-expression.ts"])).toEqual(
      listed.map(([path]) => [
        path,
        path.endsWith("/layout-nightly.test.ts") ? "imports" : undefined,
      ]),
    );
    const inputs = listed.map(
      ([, own]) => [...files.keys()].find((file) => own.test(file)) ?? "none",
    );
    expect(reasons(inputs)).toEqual(listed.map(([path]) => [path, "fence"]));
  });

  // NOTE: the guard names the running test file from what a preload writes, and its test imports neither the
  // preload nor `bunfig.toml`, so only the list can select it.
  test.each<[string, "fence" | undefined]>([
    ["scripts/test-memory-guard.ts", "fence"],
    ["bunfig.toml", "fence"],
    ["tests/test-progress.ts", "fence"],
    ["tests/utils/test-file-load.ts", "fence"],
    ["tests/happy-dom.ts", undefined],
  ])(
    "%s staged selects the memory guard's test as %p",
    async (path, reason) => {
      const files = await readIndex();
      expect(files.has(path)).toBe(true);
      const { roots } = selectTests({
        files,
        staged: [{ path, deleted: false }],
      });
      const unit = roots.find((root) => root.root.name === "unit");
      expect(unit?.files.get("tests/scripts/test-memory-guard.test.ts")).toBe(
        reason,
      );
    },
  );
});

// NOTE: each root runs the way `bun run test` runs it.
describe("how a root runs", () => {
  const selection = (
    name: RootName,
    files: string[],
    whole: string | null = null,
  ) =>
    ({
      root: TEST_ROOTS.find((root) => root.name === name),
      whole,
      files: new Map(files.map((file) => [file, "imports"])),
      direct: new Set(files),
    }) as RootSelection;

  // NOTE: the root reached whole runs here only what is cheap and direct; the rest of it is CI's.
  // Running every test file of the index (the old safety net) is what timed out UI tests on a loaded
  // machine; dropping the staged test or a fence would let a commit skip the test it touched.
  test("a whole root runs the staged tests, the direct ones, the fences and the unresolved, never the rest of the root", () => {
    const run = {
      root: TEST_ROOTS.find((root) => root.name === "unit"),
      whole: "package.json",
      files: new Map<string, Reason>([
        ["tests/staged.test.ts", "staged"],
        ["tests/direct.test.ts", "imports"],
        ["tests/far.test.ts", "imports"],
        ["tests/read.test.ts", "reads"],
        ["tests/x-fence.test.ts", "fence"],
        ["tests/lost.test.ts", "unresolved"],
      ]),
      direct: new Set(["tests/direct.test.ts", "tests/read.test.ts"]),
    } as RootSelection;
    expect(filesToRun(run)).toEqual([
      ["tests/direct.test.ts", "imports"],
      ["tests/lost.test.ts", "unresolved"],
      ["tests/read.test.ts", "reads"],
      ["tests/staged.test.ts", "staged"],
      ["tests/x-fence.test.ts", "fence"],
    ]);
  });

  test("under the memory guard, with paths Bun reads as paths, and 30 s a test in every root", () => {
    expect(
      commandsFor(selection("unit", ["tests/b.test.ts", "tests/a.test.ts"])),
    ).toEqual([
      [
        "bun",
        "scripts/test-memory-guard.ts",
        "bun",
        "test",
        "--timeout",
        "30000",
        "./tests/a.test.ts",
        "./tests/b.test.ts",
      ],
    ]);
    expect(
      commandsFor(selection("integration", ["integration-tests/a.test.ts"])),
    ).toEqual([
      [
        "bun",
        "scripts/test-memory-guard.ts",
        "bun",
        "test",
        "--timeout",
        "30000",
        "./integration-tests/a.test.ts",
      ],
    ]);
    expect(
      commandsFor(selection("layout", ["layout-tests/a.test.ts"]))[0]?.slice(4),
    ).toEqual(["--timeout", "30000", "./layout-tests/a.test.ts"]);
    // NOTE: a whole root names its selected files, never the directory: what Bun would discover
    // there is the whole root, untracked files included, which is exactly what the hook leaves to CI.
    expect(
      commandsFor(
        selection(
          "real-modules",
          ["real-module-tests/client/a.test.tsx"],
          "bunfig.toml",
        ),
      )[0]?.slice(4),
    ).toEqual(["--timeout", "30000", "./real-module-tests/client/a.test.tsx"]);
  });

  // NOTE: neighbours in the sorted list go to different processes, which spreads the heavy screens. Only
  // tests/ is split: the others are small, and integration-tests/ shares one database. No file, no command:
  // a `bun test` with no path discovers the whole unit root.
  test("tests/ past the batch size in several commands, neighbours apart, and no command for no file", () => {
    const files = Array.from(
      { length: BATCH_FILES + 1 },
      (_, i) => `${100 + i}.test.ts`,
    );
    const batches = commandsFor(
      selection(
        "unit",
        files.map((file) => `tests/${file}`),
      ),
    ).map((command) => command.slice(6));
    expect(batches).toHaveLength(2);
    expect(batches.flat().sort()).toEqual(
      files.map((file) => `./tests/${file}`),
    );
    expect(batches.map(([first]) => first)).toEqual([
      "./tests/100.test.ts",
      "./tests/101.test.ts",
    ]);
    expect(
      commandsFor(
        selection(
          "integration",
          files.map((file) => `integration-tests/${file}`),
        ),
      ),
    ).toHaveLength(1);
    expect(commandsFor(selection("unit", []))).toEqual([]);
  });

  // NOTE: husky puts node_modules/.bin first, and its `bun` would run the tests past the machine's
  // own `bun` (a queue that caps concurrent runs). Dropping more than the project's bin directories
  // would lose the developer's tools; taking a machine bun of another version would run the commit's
  // tests on a runtime `bun run test` does not use.
  test("without the project's node_modules/.bin on the PATH, and nothing else dropped", () => {
    expect(
      withoutLocalBin(
        "/repo/node_modules/.bin:/home/u/.local/bin:/repo/sub/node_modules/.bin/:/usr/bin:/opt/node_modules/.binx",
      ),
    ).toBe("/home/u/.local/bin:/usr/bin:/opt/node_modules/.binx");
  });

  test("the machine's bun only when it is the pinned version", () => {
    const hooked = "/repo/node_modules/.bin:/home/u/bin:/usr/bin";
    const which = (_bin: string, from: string) =>
      from.includes("/home/u/bin") ? "/home/u/bin/bun" : null;
    expect(testPath(hooked, "1.4.4", which, () => "1.4.4")).toBe(
      "/home/u/bin:/usr/bin",
    );
    expect(testPath(hooked, "1.4.4", which, () => "1.4.3")).toBe(hooked);
    expect(testPath(hooked, "1.4.4", which, () => null)).toBe(hooked);
    expect(
      testPath(
        hooked,
        "1.4.4",
        () => null,
        () => "1.4.4",
      ),
    ).toBe(hooked);
    expect(testPath("/usr/bin", "1.4.4", which, () => "1.4.4")).toBe(
      "/usr/bin",
    );
  });

  test("with TEST_DATABASE_URL blanked outside integration-tests/ and layout-tests/, and never the hook's GIT_* variables", () => {
    const env = {
      TEST_DATABASE_URL: "postgres://localhost/projects_test",
      GIT_DIR: "/repo/.git",
      GIT_INDEX_FILE: "/repo/.git/index.lock",
      PATH: "/bin",
    };
    expect(envFor(selection("unit", []), env)).toEqual({
      TEST_DATABASE_URL: "",
      PATH: "/bin",
      [COMMIT_INDEX]: "/repo/.git/index.lock",
    });
    expect(envFor(selection("real-i18n", []), env)).toEqual({
      TEST_DATABASE_URL: "",
      PATH: "/bin",
      [COMMIT_INDEX]: "/repo/.git/index.lock",
    });
    for (const name of ["integration", "layout"] as const)
      expect(envFor(selection(name, []), env)).toEqual({
        TEST_DATABASE_URL: "postgres://localhost/projects_test",
        PATH: "/bin",
        [COMMIT_INDEX]: "/repo/.git/index.lock",
      });
    // NOTE: outside a hook there is no index to hand on, and one inherited from an outer run is not
    // this repository's.
    expect(
      envFor(selection("unit", []), {
        PATH: "/bin",
        [COMMIT_INDEX]: "/elsewhere/.git/index",
      }),
    ).toEqual({ TEST_DATABASE_URL: "", PATH: "/bin" });
  });
});

// NOTE: the command the hook calls, against a real repository: what is staged drives the choice,
// and every way it can fail fails the commit.
describe("bun scripts/test-staged.ts", () => {
  // NOTE: a ceiling on a hang, not a budget: each test runs git and Bun processes, nested `bun test`
  // runs among them, and on a loaded machine those took past Bun's 5s default.
  const SPAWNS = 60_000;
  const SCRIPT = path.resolve(import.meta.dir, "../../scripts/test-staged.ts");
  const FENCE = path.resolve(import.meta.dir, "local-imports-fence.test.ts");
  const GUARD = path.resolve(
    import.meta.dir,
    "../../scripts/test-memory-guard.ts",
  );
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  // NOTE: run inside the hook, this process inherits the GIT_DIR and GIT_INDEX_FILE git hands it,
  // and a `git` here would act on the repository being committed to, not on the scratch one: on
  // 10/10, before this, the file wrote `user.email=test@example.com` into the shared repository
  // config and committed on the branch. The hook's own runner strips them too; this keeps the file
  // safe under any other runner. Every GIT_* goes, the global config points at a scratch directory
  // (and HOME too, for the git this file runs itself; Bun keeps the real one, since the machine's
  // `bun` shim resolves through it), the system config is off, and the identity rides on each
  // commit's `-c`, never on a config file.
  const home = mkdtempSync(path.join(tmpdir(), "test-staged-home-"));
  dirs.push(home);
  const scrubbed: Record<string, string | undefined> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
    ),
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const gitEnv = { ...scrubbed, HOME: home };

  const sh = (cwd: string, ...command: string[]) => {
    const proc = Bun.spawnSync(command, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: gitEnv,
    });
    if (proc.exitCode !== 0)
      throw new Error(`${command.join(" ")}: ${proc.stderr.toString()}`);
  };

  async function gitRepo(files: Record<string, string>) {
    const dir = mkdtempSync(path.join(tmpdir(), "test-staged-"));
    dirs.push(dir);
    sh(dir, "git", "init", "-q");
    for (const [file, text] of Object.entries(files))
      await Bun.write(path.join(dir, file), text);
    sh(dir, "git", "add", "-A");
    sh(
      dir,
      "git",
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=test",
      "commit",
      "-qm",
      "init",
    );
    return dir;
  }

  async function cli(
    cwd: string,
    args: string[] = [],
    env: Record<string, string> = {},
  ) {
    // NOTE: the runner by its path: a test may put another `bun` first on the PATH it passes.
    const proc = Bun.spawn([process.execPath, SCRIPT, ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...scrubbed, TEST_PROGRESS_FILE: "", ...env },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  }

  const listed = (stdout: string) =>
    stdout
      .split("\n")
      .filter((line) => line.includes("\t"))
      .map((line) => line.split("\t")[1])
      .sort();

  // NOTE: as in the template (fullstack#653), the layout root is out of the local run unless
  // PRECOMMIT_LAYOUT=1, from the shell or from the project's .env, which Bun loads for the script.
  test(
    "the layout root runs only with PRECOMMIT_LAYOUT=1, from the shell or the .env",
    async () => {
      const dir = await gitRepo({
        "src/one.ts": "export const one = 1;",
        "tests/one.test.ts": 'import { one } from "../src/one";\none;',
        "layout-tests/one.test.ts": 'import { one } from "../src/one";\none;',
      });
      await Bun.write(path.join(dir, "src/one.ts"), "export const one = 10;");
      sh(dir, "git", "add", "src/one.ts");

      const off = await cli(dir, ["--list"], { PRECOMMIT_LAYOUT: "" });
      expect(listed(off.stdout)).toEqual(["tests/one.test.ts"]);
      expect(off.stdout).toContain(
        "layout-tests/ left out: the nightly run on main and `bun check` run it, PRECOMMIT_LAYOUT=1 runs it here",
      );
      expect(
        listed((await cli(dir, ["--list"], { PRECOMMIT_LAYOUT: "0" })).stdout),
      ).toEqual(["tests/one.test.ts"]);
      expect(
        listed((await cli(dir, ["--list"], { PRECOMMIT_LAYOUT: "1" })).stdout),
      ).toEqual(["layout-tests/one.test.ts", "tests/one.test.ts"]);
      expect(
        listed(
          (
            await cli(dir, ["--list", "--without-database"], {
              PRECOMMIT_LAYOUT: "1",
            })
          ).stdout,
        ),
      ).toEqual(["tests/one.test.ts"]);

      await Bun.write(path.join(dir, ".env"), "PRECOMMIT_LAYOUT=1\n");
      const scrubbedLayout = { ...scrubbed };
      delete scrubbedLayout.PRECOMMIT_LAYOUT;
      const proc = Bun.spawn([process.execPath, SCRIPT, "--list"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...scrubbedLayout, TEST_PROGRESS_FILE: "" },
      });
      const fromEnvFile = await new Response(proc.stdout).text();
      await proc.exited;
      expect(listed(fromEnvFile)).toEqual([
        "layout-tests/one.test.ts",
        "tests/one.test.ts",
      ]);
    },
    SPAWNS,
  );

  test(
    "only what is staged selects: an unstaged edit and an untracked test do not",
    async () => {
      const dir = await gitRepo({
        "src/one.ts": "export const one = 1;",
        "src/two.ts": "export const two = 2;",
        "tests/one.test.ts": 'import { one } from "../src/one";\none;',
        "tests/two.test.ts": 'import { two } from "../src/two";\ntwo;',
      });
      await Bun.write(path.join(dir, "src/one.ts"), "export const one = 10;");
      await Bun.write(path.join(dir, "src/two.ts"), "export const two = 20;");
      await Bun.write(path.join(dir, "tests/three.test.ts"), "export {};");
      sh(dir, "git", "add", "src/one.ts");

      const { stdout, code } = await cli(dir, ["--list"]);
      expect(code).toBe(0);
      expect(listed(stdout)).toEqual(["tests/one.test.ts"]);
      expect(stdout).toContain("1 staged files, 1 test files to run");
      expect(stdout).toContain("tests/: 1 test files (1 import a staged file)");
    },
    SPAWNS,
  );

  test(
    "the graph is the staged one: an import added only in the working tree selects nothing",
    async () => {
      const dir = await gitRepo({
        "src/one.ts": "export const one = 1;",
        "src/two.ts": "export const two = 2;",
        "tests/two.test.ts": 'import { two } from "../src/two";\ntwo;',
      });
      await Bun.write(path.join(dir, "src/one.ts"), "export const one = 10;");
      sh(dir, "git", "add", "src/one.ts");
      await Bun.write(
        path.join(dir, "tests/two.test.ts"),
        'import { two } from "../src/two";\nimport { one } from "../src/one";\ntwo + one;',
      );
      expect(listed((await cli(dir, ["--list"])).stdout)).toEqual([]);

      sh(dir, "git", "add", "tests/two.test.ts");
      expect(listed((await cli(dir, ["--list"])).stdout)).toEqual([
        "tests/two.test.ts",
      ]);
    },
    SPAWNS,
  );

  test(
    "a module deleted from the index selects the tests that still import it",
    async () => {
      const dir = await gitRepo({
        "src/one.ts": "export const one = 1;",
        "src/two.ts": "export const two = 2;",
        "tests/one.test.ts": 'import { one } from "../src/one";\none;',
        "tests/two.test.ts": 'import { two } from "../src/two";\ntwo;',
      });
      sh(dir, "git", "rm", "-q", "src/two.ts");
      const { stdout } = await cli(dir, ["--list"]);
      expect(listed(stdout)).toEqual(["tests/two.test.ts"]);
      expect(stdout).toContain("imports\ttests/two.test.ts");
      expect(stdout).not.toContain("unresolved import");
    },
    SPAWNS,
  );

  test(
    "a change that reaches a whole root leaves it to CI, and what --list prints is what runs",
    async () => {
      const probe = (name: string) =>
        `import { test } from "bun:test";\nimport { appendFileSync } from "node:fs";\ntest("${name}", () => appendFileSync("ran.txt", "tests/${name}.test.ts\\n"));`;
      const dir = await gitRepo({
        "package.json": "{}",
        "scripts/test-memory-guard.ts": await Bun.file(GUARD).text(),
        "tests/a.test.ts": probe("a"),
        "tests/b.test.ts": probe("b"),
        "tests/c.test.ts": probe("c"),
      });
      await Bun.write(path.join(dir, "package.json"), '{ "private": true }');
      await Bun.write(
        path.join(dir, "tests/b.test.ts"),
        `${probe("b")}\n// changed`,
      );
      sh(dir, "git", "add", "package.json", "tests/b.test.ts");
      await Bun.write(
        path.join(dir, "tests/untracked.test.ts"),
        probe("untracked"),
      );

      const listing = await cli(dir, ["--list"]);
      expect(listing.stdout).toContain(
        "tests/: package.json reaches all 3 test files; the whole root is left to CI, 1 run here (1 staged)",
      );
      expect(listed(listing.stdout)).toEqual(["tests/b.test.ts"]);
      const ran = await cli(dir);
      expect(ran.code).toBe(0);
      const executed = (await Bun.file(path.join(dir, "ran.txt")).text())
        .trim()
        .split("\n")
        .sort();
      expect(executed).toEqual(["tests/b.test.ts"]);
    },
    SPAWNS,
  );

  // NOTE: fazer-ai/projects#1371. One process for a large selection of tests/ passed the memory guard's
  // limit with no failing test. Each test writes the process it ran in: every file runs once, no process
  // holds more than a batch, and a failure in any batch, the last included, fails the commit.
  test(
    "a large selection of tests/ runs in several processes, each file once, and a failure in the last one fails",
    async () => {
      const names = Array.from({ length: 51 }, (_, i) => `t${100 + i}`);
      const probe = (name: string) =>
        `import { expect, test } from "bun:test";\nimport { appendFileSync, existsSync } from "node:fs";\nimport "../src/one";\ntest("${name}", () => {\n  appendFileSync("ran.txt", \`\${process.pid} ${name}\\n\`);\n  expect(existsSync("break-${name}")).toBe(false);\n});`;
      const dir = await gitRepo({
        "src/one.ts": "export const one = 1;",
        "scripts/test-memory-guard.ts": await Bun.file(GUARD).text(),
        ...Object.fromEntries(
          names.map((name) => [`tests/${name}.test.ts`, probe(name)]),
        ),
      });
      await Bun.write(path.join(dir, "src/one.ts"), "export const one = 2;");
      sh(dir, "git", "add", "src/one.ts");

      const ran = await cli(dir);
      expect(ran.code).toBe(0);
      const lines = (await Bun.file(path.join(dir, "ran.txt")).text())
        .trim()
        .split("\n")
        .map((line) => line.split(" ") as [string, string]);
      expect(lines.map(([, name]) => name).sort()).toEqual(names);
      const perProcess = new Map<string, number>();
      for (const [pid] of lines)
        perProcess.set(pid, (perProcess.get(pid) ?? 0) + 1);
      expect([...perProcess.values()].sort()).toEqual([25, 26]);

      const lastBatch = lines.at(-1)?.[1];
      await Bun.write(path.join(dir, `break-${lastBatch}`), "");
      const broken = await cli(dir);
      expect(broken.code).not.toBe(0);
      expect(broken.stderr).toContain("tests/ (batch 2 of 2) failed");
    },
    SPAWNS,
  );

  test(
    "the tests run with the machine's bun, not the one husky puts first from node_modules/.bin",
    async () => {
      const dir = await gitRepo({
        "scripts/test-memory-guard.ts": await Bun.file(GUARD).text(),
        "tests/a.test.ts":
          'import { test } from "bun:test";\ntest("a", () => {});',
      });
      const local = path.join(dir, "node_modules", ".bin");
      mkdirSync(local, { recursive: true });
      const fake = path.join(local, "bun");
      writeFileSync(
        fake,
        `#!/bin/sh\ntouch "${path.join(dir, "local-bun-ran")}"\nexit 1\n`,
      );
      chmodSync(fake, 0o755);
      // NOTE: the machine's bun, the pinned version: it answers --version as this runtime does.
      const machine = path.join(dir, "machine-bin");
      mkdirSync(machine, { recursive: true });
      writeFileSync(
        path.join(machine, "bun"),
        `#!/bin/sh\n[ "$1" = "--version" ] && { echo "${Bun.version}"; exit 0; }\nexec "${process.execPath}" "$@"\n`,
      );
      chmodSync(path.join(machine, "bun"), 0o755);
      await Bun.write(
        path.join(dir, "tests/a.test.ts"),
        'import { test } from "bun:test";\ntest("a", () => {});\n// changed',
      );
      sh(dir, "git", "add", "tests/a.test.ts");
      const ran = await cli(dir, [], {
        PATH: `${local}:${machine}:${process.env.PATH ?? ""}`,
      });
      expect(ran.code).toBe(0);
      expect(existsSync(path.join(dir, "local-bun-ran"))).toBe(false);
    },
    SPAWNS,
  );

  test(
    "an unresolved import is printed with the file that holds it",
    async () => {
      const dir = await gitRepo({
        "src/one.ts": "export const one = 1;",
        "tests/one.test.ts": 'import { one } from "../src/one";\none;',
        "tests/lost.test.ts": 'import { lost } from "../src/lost";\nlost;',
      });
      await Bun.write(path.join(dir, "src/one.ts"), "export const one = 2;");
      sh(dir, "git", "add", "src/one.ts");
      const { stdout } = await cli(dir, ["--list"]);
      expect(stdout).toContain(
        "[test-staged] unresolved import ../src/lost in tests/lost.test.ts: every test that reaches it runs",
      );
      expect(listed(stdout)).toEqual([
        "tests/lost.test.ts",
        "tests/one.test.ts",
      ]);
    },
    SPAWNS,
  );

  test(
    "a selection that cannot be made fails, naming why",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "test-staged-nogit-"));
      dirs.push(dir);
      const { stderr, code } = await cli(dir, ["--list"]);
      expect(code).toBe(1);
      expect(stderr).toContain("[test-staged] selection failed:");
    },
    SPAWNS,
  );

  test(
    "a selected test that fails fails the command, and a passing one passes it",
    async () => {
      const dir = await gitRepo({
        "scripts/test-memory-guard.ts": await Bun.file(GUARD).text(),
        "src/one.ts": "export const one = 1;",
        "tests/one.test.ts": `import { expect, test } from "bun:test";\nimport { one } from "../src/one";\ntest("one", () => expect(one).toBe(1));`,
      });
      await Bun.write(path.join(dir, "src/one.ts"), "export const one = 2;");
      sh(dir, "git", "add", "src/one.ts");
      const failing = await cli(dir);
      expect(failing.code).not.toBe(0);
      expect(failing.stderr).toContain("[test-staged] tests/ failed");

      await Bun.write(
        path.join(dir, "src/one.ts"),
        "export const one = 2 - 1;",
      );
      sh(dir, "git", "add", "src/one.ts");
      await Bun.write(
        path.join(dir, "tests/other.test.ts"),
        'import { expect, test } from "bun:test";\ntest("other", () => expect(1).toBe(1));',
      );
      sh(dir, "git", "add", "tests/other.test.ts");
      const passing = await cli(dir);
      expect(passing.code).toBe(0);
      expect(passing.stdout).toContain(
        "tests/: 2 test files (1 staged, 1 import a staged file)",
      );
    },
    SPAWNS,
  );

  test(
    "a selected test that runs git in a scratch repository leaves the repository being committed to as it was",
    async () => {
      // NOTE: the fence for the 10/10 leak. The sentinel stands for the repository a hook runs in:
      // the command gets its GIT_DIR and GIT_INDEX_FILE, as git hands them to a hook, and the staged
      // test is the one that leaked, `git init`, `git config` and `git commit` in a directory of its
      // own with the environment it was given. Its config and every ref must be what they were.
      const sentinel = await gitRepo({
        "scripts/test-memory-guard.ts": await Bun.file(GUARD).text(),
        "tests/leak.test.ts": "export {};",
      });
      await Bun.write(
        path.join(sentinel, "tests/leak.test.ts"),
        [
          'import { test } from "bun:test";',
          'import { mkdtempSync } from "node:fs";',
          'import { tmpdir } from "node:os";',
          'import path from "node:path";',
          'test("leak", () => {',
          '  const dir = mkdtempSync(path.join(tmpdir(), "test-staged-leak-"));',
          '  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env: process.env });',
          '  git("init", "-q");',
          '  git("config", "user.email", "leak@example.com");',
          '  Bun.spawnSync(["sh", "-c", "echo x > x.txt"], { cwd: dir });',
          '  git("add", "-A");',
          '  git("-c", "user.name=leak", "-c", "user.email=leak@example.com", "commit", "-qm", "leak");',
          "});",
        ].join("\n"),
      );
      sh(sentinel, "git", "add", "tests/leak.test.ts");
      const gitDir = path.join(sentinel, ".git");
      const state = () => {
        const refs = Bun.spawnSync(
          ["git", "for-each-ref", "--format=%(refname) %(objectname)"],
          { cwd: sentinel, env: gitEnv },
        ).stdout.toString();
        const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
          cwd: sentinel,
          env: gitEnv,
        }).stdout.toString();
        return Bun.file(path.join(gitDir, "config"))
          .text()
          .then((config) => ({ config, refs, head }));
      };
      const before = await state();
      const { code, stdout } = await cli(sentinel, [], {
        GIT_DIR: gitDir,
        GIT_INDEX_FILE: path.join(gitDir, "index"),
      });
      expect(stdout).toContain("tests/: 1 test files (1 staged)");
      expect(code).toBe(0);
      const after = await state();
      expect(after.config).not.toContain("leak@example.com");
      expect(after).toEqual(before);
    },
    SPAWNS,
  );

  test(
    "the import fence reads the index being committed, the temporary one of `git commit -a` included",
    async () => {
      // NOTE: `git commit -a` hands the hook a temporary GIT_INDEX_FILE holding the unstaged edits;
      // the runner strips it from the tests, so a fence reading the ordinary index after a `git mv`
      // and an unstaged fix of the import saw the import still naming the moved file.
      const dir = await gitRepo({
        "src/a.ts": "export const a = 1;",
        "tests/x.test.ts": 'import { a } from "../src/a";\na;',
      });
      const runner = mkdtempSync(path.join(tmpdir(), "test-staged-runner-"));
      dirs.push(runner);
      await Bun.write(
        path.join(runner, "pre-commit.ts"),
        [
          `import { envFor } from ${JSON.stringify(SCRIPT)};`,
          'const env = envFor({ root: { name: "unit" } } as never, process.env);',
          `const proc = Bun.spawn(["bun", "test", ${JSON.stringify(FENCE)}], { env, stdout: "inherit", stderr: "inherit" });`,
          "process.exit(await proc.exited);",
        ].join("\n"),
      );
      const hook = path.join(dir, ".git/hooks/pre-commit");
      await Bun.write(
        hook,
        `#!/bin/sh\nexec bun ${path.join(runner, "pre-commit.ts")}\n`,
      );
      sh(dir, "chmod", "+x", hook);
      sh(dir, "git", "mv", "src/a.ts", "src/b.ts");
      await Bun.write(
        path.join(dir, "tests/x.test.ts"),
        'import { a } from "../src/b";\na;',
      );
      const commit = Bun.spawn(
        [
          "git",
          "-c",
          "user.email=test@example.com",
          "-c",
          "user.name=test",
          "commit",
          "-a",
          "-qm",
          "move",
        ],
        { cwd: dir, stdout: "pipe", stderr: "pipe", env: scrubbed },
      );
      const [out, error, code] = await Promise.all([
        new Response(commit.stdout).text(),
        new Response(commit.stderr).text(),
        commit.exited,
      ]);
      expect({ code, out: `${out}${error}` }).toMatchObject({
        code: 0,
        out: expect.stringContaining(" 2 pass"),
      });
    },
    SPAWNS,
  );

  test(
    "the tests it runs never see the GIT_DIR and GIT_INDEX_FILE the hook was handed",
    async () => {
      const dir = await gitRepo({
        "scripts/test-memory-guard.ts": await Bun.file(GUARD).text(),
        "tests/env.test.ts": "export {};",
      });
      await Bun.write(
        path.join(dir, "tests/env.test.ts"),
        `import { test } from "bun:test";\ntest("env", async () => { await Bun.write("seen.txt", \`\${process.env.GIT_DIR ?? "-"} \${process.env.GIT_INDEX_FILE ?? "-"}\`); });`,
      );
      sh(dir, "git", "add", "tests/env.test.ts");
      const gitDir = path.join(dir, ".git");
      const { code, stdout } = await cli(dir, [], {
        GIT_DIR: gitDir,
        GIT_INDEX_FILE: path.join(gitDir, "index"),
      });
      expect(code).toBe(0);
      expect(stdout).toContain("tests/: 1 test files (1 staged)");
      expect(await Bun.file(path.join(dir, "seen.txt")).text()).toBe("- -");
    },
    SPAWNS,
  );
});

describe("the roots a run covers", () => {
  const selection = TEST_ROOTS.map((root) => ({
    root,
    whole: null,
    files: new Map(),
    direct: new Set<string>(),
  })) as RootSelection[];
  test("without the database, leaves out integration and layout, and only them", () => {
    const { run, skipped } = roots(selection, true, true);
    expect(run.map(({ root }) => root.name)).toEqual([
      "unit",
      "real-modules",
      "real-i18n",
    ]);
    expect(skipped.map(({ root }) => root.name)).toEqual([
      "integration",
      "layout",
    ]);
  });
  test("keeps every root when the database is available and the layout is asked for", () => {
    expect(roots(selection, false, true).run).toEqual(selection);
  });
  test("leaves the layout root out by default, and only it", () => {
    const { run, skipped } = roots(selection, false);
    expect(run.map(({ root }) => root.name)).toEqual([
      "unit",
      "real-modules",
      "real-i18n",
      "integration",
    ]);
    expect(skipped.map(({ root }) => root.name)).toEqual(["layout"]);
  });
});
