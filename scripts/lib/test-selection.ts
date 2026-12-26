// NOTE: which test files a commit runs in the pre-commit hook (fazer-ai/projects#280). The whole suite
// is the CI gate; the hook runs the tests that can see the staged change and the fences and sweeps on
// every commit. A change that reaches every file of a root is marked `whole`, and the hook leaves that
// root to CI, running only the direct part of it there (#750). Pure: it takes the
// index as a map of paths to contents and the staged paths, so its tests need no repository.
// `scripts/test-staged.ts` reads the index and runs what this returns. Rules in docs/testing.md.

import { dirname, join, normalize } from "node:path";
import ts from "typescript-api";

export type RootName =
  "unit" | "real-modules" | "real-i18n" | "integration" | "layout";

export interface TestRoot {
  name: RootName;
  dir: string;
}

// NOTE: the five `bun test` processes of `bun run test`, in its order. `layout-tests/` is the
// Chromium sweep, out of `integration-tests/` so CI's integration run leaves it to the release
// (docs/testing.md, "Layout is checked in a real browser"); here it is a root like the others.
export const TEST_ROOTS: readonly TestRoot[] = [
  { name: "unit", dir: "tests" },
  { name: "real-modules", dir: "real-module-tests" },
  { name: "real-i18n", dir: "real-i18n-tests" },
  { name: "integration", dir: "integration-tests" },
  { name: "layout", dir: "layout-tests" },
];

// NOTE: the roots that run against this checkout's test database, and whose sweeps run only when a
// staged path falls under what they name (`selectTests`).
export const DATABASE_ROOTS: ReadonlySet<RootName> = new Set([
  "integration",
  "layout",
]);

const ALL_ROOTS: readonly RootName[] = TEST_ROOTS.map((root) => root.name);

// NOTE: what no import reaches but changes every test file of a root at once. The preloads and
// everything they import are added from bunfig.toml itself, so a new preload needs no entry here.
// `prisma/` is the database every integration and layout test talks to and, through the generated client
// (`generated/`, untracked), the enums and types the unit suite's code reads.
const SAFETY_NET: readonly {
  test: (path: string) => boolean;
  roots: readonly RootName[];
}[] = [
  {
    test: (path) =>
      [
        "bunfig.toml",
        "package.json",
        "bun.lock",
        "tsconfig.json",
        "scripts/test-memory-guard.ts",
      ].includes(path),
    roots: ALL_ROOTS,
  },
  {
    test: (path) =>
      path.startsWith("prisma/") ||
      path === "prisma.config.ts" ||
      path === "scripts/test-db-setup.ts",
    roots: ["unit", "integration", "layout"],
  },
];

export type Reason = "staged" | "imports" | "reads" | "fence" | "unresolved";

// NOTE: a local import (relative, or through a tsconfig alias) that names no file of the index, or an
// `import()` / `require()` of a computed path. The selector cannot follow it, so it is never dropped:
// every test that reaches the file holding it runs, the hook prints it, and
// tests/scripts/local-imports-fence.test.ts fails on any in the repository.
export interface UnresolvedImport {
  file: string;
  specifier: string;
}

export interface Selection {
  roots: RootSelection[];
  unresolved: UnresolvedImport[];
}

export const COMPUTED_IMPORT = "<computed path>";

// NOTE: the two helpers whose `import()` loads whatever their caller names, and whose callers name
// it as a string the selector already follows: `stubModule("@/client/x")` is an import of the test
// file, and a growth test names its cases module (`new URL("./markdown-growth-cases.ts", ...)`).
// Any other computed import is unresolved until it is followed or listed here, with the reason.
export const DELEGATED_IMPORTS: Record<string, string> = {
  "tests/utils/stub-module.ts":
    "imports the module its caller passes to stubModule()",
  "tests/utils/growth-worker.ts":
    "imports the cases module its test posts to it",
  "src/client/lib/errorReporting.ts":
    "imports the built error-reporting SDK by URL in production (dist/error-reporting-<hash>.js, a build artifact); the source branch of the same import() names src/client/lib/errorReportingSdk.ts and is followed",
};

export interface RootSelection {
  root: TestRoot;
  // NOTE: the staged path that reaches every test file of the root, or null. The hook does not run
  // such a root whole: the whole suite is CI's, and locally it runs only the staged tests, the ones
  // in `direct`, the fences and sweeps and the unresolved (`filesToRun` in scripts/test-staged.ts).
  whole: string | null;
  files: Map<string, Reason>;
  // NOTE: the selected tests with an import or a read straight into a staged path (one edge away), or
  // whose own helpers read one; `files` holds the whole closure, which for a change that reaches a
  // root whole is most of it.
  direct: Set<string>;
}

export interface StagedChange {
  path: string;
  deleted: boolean;
}

export interface SelectionInput {
  // NOTE: every path in the index; the content is read for code files and bunfig.toml only.
  files: ReadonlyMap<string, string | undefined>;
  staged: readonly StagedChange[];
}

const CODE = /\.(tsx?|jsx?|mjs|cjs)$/;
const TEST_FILE = /\.test\.tsx?$/;
const FENCE_FILE = /-fence\.test\.tsx?$/;
// NOTE: fazer-ai/projects#669. Tests of a script or a workflow, each starting dozens of processes. What they
// read by a computed path or list is mostly a scratch folder of their own, which the selector cannot tell
// from the tree, so they ran as fences on every commit, for minutes on a loaded machine. Here is all they
// take from the tree, besides what they import. A file name in their text is not followed: `index.ts` in a
// scratch repository is every `index.ts` of the tree, and through them almost any change of code.
export const OWN_INPUTS: ReadonlyMap<string, RegExp> = new Map([
  [
    "tests/deploy/projects-sh.test.ts",
    /^(deploy\/|\.dockerignore$|\.gitignore$)/,
  ],
  ["tests/scripts/check-before-stop.test.ts", /^\.claude\//],
  [
    "tests/scripts/layout-nightly.test.ts",
    /^(\.(forgejo|github)\/|tests\/scripts\/fixtures\/ci-paths\.json$)/,
  ],
  [
    "tests/scripts/test-memory-guard.test.ts",
    // NOTE: the guard names the running test file through the preload `bunfig.toml` starts.
    /^(scripts\/test-memory-guard\.ts|bunfig\.toml|tests\/test-progress\.ts|tests\/utils\/test-file-load\.ts)$/,
  ],
]);
// NOTE: a call that lists a directory. A test-side file that makes one reads a tree without naming
// what it trips on, so the tests that reach it run on every commit.
const ENUMERATORS = new Set([
  "Glob",
  "readdir",
  "readdirSync",
  "opendir",
  "opendirSync",
  "globSync",
]);
// NOTE: a call that reads a file by path. Each one is judged on its own argument: a test-side file
// with a single read whose path the selector cannot follow to the index runs on every commit, however
// many of its other reads it can, so a new reader is never left out (`pngSize(path)` in
// pwa-manifest.test.ts read icons no string of the file names, Codex r2 on #301).
const READERS = new Set(["readFileSync", "readFile", "createReadStream"]);
// NOTE: the calls that build one path out of pieces, so one piece naming a file names the path.
const PATH_BUILDERS = new Set([
  "join",
  "resolve",
  "normalize",
  "URL",
  "fileURLToPath",
  "String",
  "Glob",
  "scan",
  "scanSync",
]);
// NOTE: the calls that list a directory by the path they are given.
const LISTINGS = new Set([
  "readdir",
  "readdirSync",
  "opendir",
  "opendirSync",
  "globSync",
]);

function calleeName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

// NOTE: what makes a scratch directory; a read under one reads nothing in the index.
const SCRATCH = new Set(["mkdtemp", "mkdtempSync", "tmpdir"]);
// NOTE: directories too broad for a bare literal to mean "every file in here".
const BROAD = new Set([
  "src",
  "tests",
  "scripts",
  "integration-tests",
  "layout-tests",
  "public",
]);

interface Scan {
  // NOTE: the module specifiers of imports, exports, `import()` and `require()`.
  specifiers: string[];
  // NOTE: every other string, and each static piece of a template.
  literals: string[];
  names: Set<string>;
  // NOTE: whether a read call's path cannot be followed to a file `named` accepts.
  unnamedRead: boolean;
  // NOTE: `import()` and `require()` calls whose path is not a plain string: how many the selector
  // cannot follow (`specifiersOf`), and the exact module names the others load.
  computedImports: number;
  computedSpecifiers: string[];
  // NOTE: whether a directory listing's path (a `Glob` pattern and the directory it scans, a
  // `readdir` argument) cannot be followed to the index.
  unnamedListing: boolean;
}

// NOTE: the local names a reader is imported under (`import { readFileSync as read } from "node:fs"`).
function readerAliases(source: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  for (const statement of source.statements) {
    const bindings =
      ts.isImportDeclaration(statement) &&
      statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements)
      if (element.propertyName && READERS.has(element.propertyName.text))
        aliases.add(element.name.text);
  }
  return aliases;
}

function isRead(
  node: ts.CallExpression,
  aliases: ReadonlySet<string>,
): boolean {
  const callee = node.expression;
  if (ts.isIdentifier(callee))
    return READERS.has(callee.text) || aliases.has(callee.text);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (READERS.has(callee.name.text)) return true;
  return (
    callee.name.text === "file" &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "Bun"
  );
}

function isSpecifier(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent))
    return parent.moduleSpecifier === node;
  if (ts.isExternalModuleReference(parent)) return true;
  if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent))
    return true;
  return (
    ts.isCallExpression(parent) &&
    parent.arguments[0] === node &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(parent.expression) &&
        parent.expression.text === "require"))
  );
}

function namesIn(name: ts.BindingName): ts.Identifier[] {
  if (ts.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : namesIn(element.name),
  );
}

// NOTE: the names a scope declares itself: a block's or a file's variables and functions, a
// function's parameters, a loop's variables. `var` hoisting is not modelled; this repository's
// tests do not use it.
function declaredIn(scope: ts.Node): ts.Identifier[] {
  if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope))
    return scope.statements.flatMap((statement) => {
      if (ts.isVariableStatement(statement))
        return statement.declarationList.declarations.flatMap((d) =>
          namesIn(d.name),
        );
      if (ts.isFunctionDeclaration(statement) && statement.name)
        return [statement.name];
      return [];
    });
  if (ts.isFunctionLike(scope))
    return scope.parameters.flatMap((parameter) => namesIn(parameter.name));
  if (
    (ts.isForOfStatement(scope) ||
      ts.isForInStatement(scope) ||
      ts.isForStatement(scope)) &&
    scope.initializer &&
    ts.isVariableDeclarationList(scope.initializer)
  )
    return scope.initializer.declarations.flatMap((d) => namesIn(d.name));
  if (ts.isCatchClause(scope) && scope.variableDeclaration)
    return namesIn(scope.variableDeclaration.name);
  return [];
}

// NOTE: the declaration a name refers to, by lexical scope, so two loops that both call their
// variable `file` are two names.
function declarationOf(name: ts.Identifier): ts.Identifier | undefined {
  for (let scope: ts.Node | undefined = name; scope; scope = scope.parent)
    for (const declared of declaredIn(scope))
      if (declared.text === name.text) return declared;
  return undefined;
}

// NOTE: every value a declaration takes in a file, with the property path a destructuring picks
// out of it.
type Bindings = Map<ts.Identifier, { node: ts.Node; keys: string[] }[]>;

// NOTE: what a read's or a listing's path can be: the files of the index it names, every one of
// them, or OPAQUE when one value it can take is out of the selector's sight. One evaluator answers
// both whether it is followed (not OPAQUE) and what it reaches (the set), so the two cannot disagree
// (Codex r6 on #301).
export const OPAQUE: unique symbol = Symbol("opaque");
type Paths = Set<string> | typeof OPAQUE;
// NOTE: inside a path, before it is judged whole: a piece may name nothing yet (`"en"` in
// `${dir}/${locale}.json`) or stand under a scratch directory.
type Piece = typeof OPAQUE | { targets: Set<string>; scratch: boolean };

function whole(piece: Piece): Paths {
  if (piece === OPAQUE) return OPAQUE;
  if (piece.scratch) return piece.targets;
  return piece.targets.size > 0 ? piece.targets : OPAQUE;
}

// NOTE: alternatives (the branches of a `?:`, the sides of `||`, `??` and `&&`, the elements of an
// array a loop goes over, every value of a name, every `return` of a function): each must be a
// whole path, and the expression can be any of them (Codex r4 on #301).
function anyOf(alternatives: Piece[]): Piece {
  if (alternatives.length === 0) return OPAQUE;
  const targets = new Set<string>();
  let scratch = false;
  for (const alternative of alternatives) {
    const resolved = whole(alternative);
    if (resolved === OPAQUE) return OPAQUE;
    for (const target of resolved) targets.add(target);
    if (alternative !== OPAQUE && alternative.scratch) scratch = true;
  }
  return { targets, scratch };
}

// NOTE: the pieces of one path (a template, a `+`, `join()`, `new URL()`, a Glob and the directory
// its scan goes over): one piece naming a file names the path, and one under a scratch directory
// puts the whole path there; a piece out of sight (`import.meta.dir`, a root passed in) does not
// change which file the named piece is.
function allOf(pieces: Piece[]): Piece {
  const targets = new Set<string>();
  let seen = false;
  for (const piece of pieces) {
    if (piece === OPAQUE) continue;
    if (piece.scratch) return { targets: new Set(), scratch: true };
    seen = true;
    for (const target of piece.targets) targets.add(target);
  }
  return seen ? { targets, scratch: false } : OPAQUE;
}

function pathsOf(
  values: Bindings,
  mutated: ReadonlySet<ts.Identifier>,
  functionCalled: (
    callee: ts.Expression,
  ) => ts.SignatureDeclaration | undefined,
  returnsOf: (fn: ts.SignatureDeclaration) => (ts.Node | undefined)[],
  names: (literal: string) => string[],
  aliases: ReadonlySet<string>,
): (node: ts.Node | undefined) => Paths {
  const memo = new Map<ts.Identifier, Map<string, Piece>>();
  const inside = new Set<ts.SignatureDeclaration>();
  const literal = (text: string): Piece => ({
    targets: new Set(names(text)),
    scratch: false,
  });
  const name = (identifier: ts.Identifier, keys: string[]): Piece => {
    if (SCRATCH.has(identifier.text))
      return { targets: new Set(), scratch: true };
    const declaration = declarationOf(identifier);
    if (!declaration || mutated.has(declaration)) return OPAQUE;
    const byKeys = memo.get(declaration) ?? new Map<string, Piece>();
    memo.set(declaration, byKeys);
    const key = keys.join("\0");
    const known = byKeys.get(key);
    if (known !== undefined) return known;
    byKeys.set(key, OPAQUE);
    const result = anyOf(
      (values.get(declaration) ?? []).map((value) =>
        piece(value.node, [...value.keys, ...keys]),
      ),
    );
    byKeys.set(key, result);
    return result;
  };
  // NOTE: `keys` is the property path still to pick out of the value (from a destructuring or a
  // property access); a path built of strings or by a call has no properties to pick, so a
  // `.pathname` or `.href` on one is the same path.
  const piece = (node: ts.Node | undefined, keys: string[] = []): Piece => {
    if (!node) return OPAQUE;
    // NOTE: the last member that can set the key is its value, so the members are read from the
    // end; a spread, a computed name, a getter or a method met before the key may set it to
    // anything (Codex r7 on #301: `{ value: "./a", ...{ value: "./b" } }` was read as `./a`).
    if (ts.isObjectLiteralExpression(node)) {
      const [key, ...rest] = keys;
      if (key === undefined) return OPAQUE;
      for (const property of [...node.properties].reverse()) {
        if (ts.isSpreadAssignment(property)) return OPAQUE;
        const named =
          property.name &&
          (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
            ? property.name.text
            : undefined;
        if (named !== undefined && named !== key) continue;
        if (named === key && ts.isPropertyAssignment(property))
          return piece(property.initializer, rest);
        if (named === key && ts.isShorthandPropertyAssignment(property))
          return piece(property.name, rest);
        return OPAQUE;
      }
      return OPAQUE;
    }
    if (ts.isStringLiteralLike(node)) return literal(node.text);
    if (ts.isTemplateExpression(node))
      return allOf([
        literal(node.head.text),
        ...node.templateSpans.flatMap((span): Piece[] => [
          piece(span.expression),
          literal(span.literal.text),
        ]),
      ]);
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isAwaitExpression(node)
    )
      return piece(node.expression, keys);
    if (ts.isConditionalExpression(node))
      return anyOf([piece(node.whenTrue, keys), piece(node.whenFalse, keys)]);
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (operator === ts.SyntaxKind.PlusToken)
        return allOf([piece(node.left), piece(node.right)]);
      if (
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandToken
      )
        return anyOf([piece(node.left, keys), piece(node.right, keys)]);
      if (operator === ts.SyntaxKind.CommaToken) return piece(node.right, keys);
      return OPAQUE;
    }
    if (ts.isIdentifier(node)) return name(node, keys);
    if (ts.isPropertyAccessExpression(node))
      return piece(node.expression, [node.name.text, ...keys]);
    if (ts.isElementAccessExpression(node))
      return piece(node.expression, ["\0", ...keys]);
    if (ts.isArrayLiteralExpression(node))
      return anyOf(
        node.elements.map((element) =>
          ts.isSpreadElement(element)
            ? piece(element.expression, keys)
            : piece(element, keys),
        ),
      );
    if (ts.isNewExpression(node))
      return PATH_BUILDERS.has(calleeName(node.expression) ?? "")
        ? allOf((node.arguments ?? []).map((argument) => piece(argument)))
        : OPAQUE;
    if (ts.isCallExpression(node)) {
      if (isRead(node, aliases)) return OPAQUE;
      // NOTE: a function of this file returns any of its `return`s (an async IIFE that makes a
      // scratch directory and hands it back, `const target = () => "./core"`).
      const local = functionCalled(node.expression);
      if (local) {
        if (inside.has(local)) return OPAQUE;
        inside.add(local);
        const result = anyOf(
          returnsOf(local).map((value) => piece(value, keys)),
        );
        inside.delete(local);
        return result;
      }
      const callee = calleeName(node.expression) ?? "";
      if (SCRATCH.has(callee)) return { targets: new Set(), scratch: true };
      if (!PATH_BUILDERS.has(callee)) return OPAQUE;
      const receiver: Piece[] =
        ts.isPropertyAccessExpression(node.expression) &&
        (callee === "scan" || callee === "scanSync")
          ? [piece(node.expression.expression)]
          : [];
      return allOf([
        ...receiver,
        ...node.arguments.map((argument) => piece(argument)),
      ]);
    }
    return OPAQUE;
  };
  return (node) => whole(piece(node));
}

const SPECIFIER_LIMIT = 64;

function isImportMetaDir(node: ts.Node): boolean {
  return (
    ts.isPropertyAccessExpression(node) &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    (node.name.text === "dir" || node.name.text === "dirname")
  );
}

// NOTE: the exact strings a computed `import()` / `require()` argument can be, or OPAQUE. It follows
// only what cannot change once written: a string, a template of them, `import.meta.dir` (the file's
// own directory, `.`), a `const` holding one, and a `const` loop variable over an array of them. A
// `+`, a call, a property, a spread, a `let` or a parameter is OPAQUE, and so lands in the
// unresolved list, which every test reaching the file runs for. A reader of more has to model every
// later write to the value, and each review round found one more it missed (Codex r7 on #301:
// `"./core" + ".extra"`, a spread over a key, a property assigned after the declaration).
function exactStrings(
  node: ts.Node | undefined,
  inside: Set<ts.Identifier>,
): string[] | typeof OPAQUE {
  if (!node) return OPAQUE;
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (isImportMetaDir(node)) return ["."];
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  )
    return exactStrings(node.expression, inside);
  if (ts.isTemplateExpression(node)) {
    let out = [node.head.text];
    for (const span of node.templateSpans) {
      // NOTE: past a `?` is the query (`?reload=${Date.now()}`), which loads the same module.
      if (out.every((prefix) => prefix.includes("?"))) break;
      const values = exactStrings(span.expression, inside);
      if (values === OPAQUE) return OPAQUE;
      out = out.flatMap((prefix) =>
        values.map((value) => `${prefix}${value}${span.literal.text}`),
      );
      if (out.length > SPECIFIER_LIMIT) return OPAQUE;
    }
    return out;
  }
  if (!ts.isIdentifier(node)) return OPAQUE;
  const declared = declarationOf(node);
  const declaration = declared?.parent;
  if (
    !declared ||
    inside.has(declared) ||
    !declaration ||
    !ts.isVariableDeclaration(declaration) ||
    declaration.name !== declared ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    !(declaration.parent.flags & ts.NodeFlags.Const)
  )
    return OPAQUE;
  inside.add(declared);
  try {
    const loop = declaration.parent.parent;
    if (!ts.isForOfStatement(loop))
      return exactStrings(declaration.initializer, inside);
    let array: ts.Node = loop.expression;
    while (ts.isParenthesizedExpression(array) || ts.isAsExpression(array))
      array = array.expression;
    if (!ts.isArrayLiteralExpression(array)) return OPAQUE;
    const out: string[] = [];
    for (const element of array.elements) {
      const values = exactStrings(element, inside);
      if (values === OPAQUE) return OPAQUE;
      out.push(...values);
    }
    return out;
  } finally {
    inside.delete(declared);
  }
}

function specifiersOf(node: ts.Node | undefined): string[] | typeof OPAQUE {
  const values = exactStrings(node, new Set());
  if (values === OPAQUE || values.length === 0) return OPAQUE;
  return values.map((value) => value.replace(/\?[\s\S]*$/, ""));
}

// NOTE: the innermost name a property or element write lands on: `paths` in `paths.value = x`.
function rootName(node: ts.Expression): ts.Identifier | undefined {
  let target = node;
  while (
    ts.isPropertyAccessExpression(target) ||
    ts.isElementAccessExpression(target) ||
    ts.isParenthesizedExpression(target) ||
    ts.isNonNullExpression(target)
  )
    target = target.expression;
  return ts.isIdentifier(target) ? target : undefined;
}

// NOTE: the calls that change the object or array they are called on, or (for `Object.assign` and
// `Object.defineProperty`) their first argument.
const MUTATORS = new Set(["push", "unshift", "splice", "fill", "set", "add"]);
const MUTATE_ARGUMENT = new Set(["assign", "defineProperty"]);

export function scanSource(
  path: string,
  text: string,
  named: (literal: string) => string[] = () => [],
): Scan {
  const kind = path.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : path.endsWith(".ts")
      ? ts.ScriptKind.TS
      : path.endsWith(".jsx")
        ? ts.ScriptKind.JSX
        : ts.ScriptKind.JS;
  const source = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const aliases = readerAliases(source);
  const specifiers: string[] = [];
  const literals: string[] = [];
  const names = new Set<string>();
  // NOTE: the path argument of each read, import() / require() of a computed path, and listing;
  // undefined for a call with no argument, which no path can follow.
  const reads: (ts.Node | undefined)[] = [];
  const computed: (ts.Node | undefined)[] = [];
  const listings: (ts.Node | undefined)[] = [];
  // NOTE: every value a declaration takes in the file: its initializer, what it is assigned, what a
  // loop goes over, what each call passes a parameter. A name destructured out of an object takes
  // that property (`for (const { dir } of CATALOGS)` takes each catalog's `dir`); one out of an
  // array takes the array, every element of which is a value it can hold.
  const values: Bindings = new Map();
  const bind = (
    declaration: ts.Identifier | undefined,
    value: ts.Node,
    keys: string[] = [],
  ) => {
    if (!declaration) return;
    const known = values.get(declaration);
    if (known) known.push({ node: value, keys });
    else values.set(declaration, [{ node: value, keys }]);
  };
  const bindPattern = (
    name: ts.BindingName,
    value: ts.Node,
    keys: string[] = [],
  ): void => {
    if (ts.isIdentifier(name)) {
      bind(name, value, keys);
      return;
    }
    if (ts.isArrayBindingPattern(name)) {
      for (const element of name.elements)
        if (!ts.isOmittedExpression(element))
          bindPattern(element.name, value, keys);
      return;
    }
    for (const element of name.elements) {
      const key = element.propertyName ?? element.name;
      bindPattern(
        element.name,
        value,
        ts.isIdentifier(key) || ts.isStringLiteral(key)
          ? [...keys, key.text]
          : [...keys, "\0"],
      );
    }
  };
  const mutated = new Set<ts.Identifier>();
  const mutate = (name: ts.Identifier | undefined) => {
    const declaration = name && declarationOf(name);
    if (declaration) mutated.add(declaration);
  };
  const functions = new Map<ts.Identifier, ts.SignatureDeclaration>();
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    // NOTE: a listing is judged on what it lists: `new Glob(pattern)` together with the directory a
    // `.scan(dir)` on it goes over.
    if (ts.isNewExpression(node) && calleeName(node.expression) === "Glob") {
      const scan = node.parent;
      const call = scan?.parent;
      listings.push(
        ts.isPropertyAccessExpression(scan) &&
          call &&
          ts.isCallExpression(call) &&
          call.expression === scan
          ? call
          : node,
      );
    }
    if (
      ts.isCallExpression(node) &&
      LISTINGS.has(calleeName(node.expression) ?? "")
    )
      listings.push(node.arguments[0]);
    if (ts.isCallExpression(node)) {
      calls.push(node);
      const [first] = node.arguments;
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === "require")) &&
        !(first && ts.isStringLiteralLike(first))
      )
        computed.push(first);
      if (isRead(node, aliases)) reads.push(node.arguments[0]);
      // NOTE: `test.each(cases)(name, (relPath) => ...)`: the callback's parameters take the cases.
      const callee = node.expression;
      if (
        ts.isCallExpression(callee) &&
        ts.isPropertyAccessExpression(callee.expression) &&
        callee.expression.name.text === "each"
      )
        for (const argument of node.arguments)
          if (ts.isArrowFunction(argument) || ts.isFunctionExpression(argument))
            for (const parameter of argument.parameters)
              bindPattern(parameter.name, callee.arguments[0] ?? argument);
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (
        !ts.isArrowFunction(node.initializer) &&
        !ts.isFunctionExpression(node.initializer)
      )
        bindPattern(node.name, node.initializer);
      if (
        ts.isIdentifier(node.name) &&
        (ts.isArrowFunction(node.initializer) ||
          ts.isFunctionExpression(node.initializer))
      )
        functions.set(node.name, node.initializer);
    }
    if (ts.isFunctionDeclaration(node) && node.name)
      functions.set(node.name, node);
    // NOTE: a name assigned whole takes that value too; a name whose object or array is written
    // after it is declared (a property, a `+=`, a destructuring target, `push`, `Object.assign`,
    // `delete`) takes values the selector does not follow, so its every read is OPAQUE (Codex r7 on
    // #301: `paths.value = "./b"` after the declaration left `./a` as the path).
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      if (
        ts.isIdentifier(node.left) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      )
        bind(declarationOf(node.left), node.right);
      else if (
        ts.isArrayLiteralExpression(node.left) ||
        ts.isObjectLiteralExpression(node.left)
      ) {
        const targets = (target: ts.Node): void => {
          if (ts.isIdentifier(target)) mutate(target);
          ts.forEachChild(target, targets);
        };
        targets(node.left);
      } else mutate(rootName(node.left));
    }
    if (ts.isDeleteExpression(node)) mutate(rootName(node.expression));
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer)
    )
      mutate(rootName(node.initializer as ts.Expression));
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      if (MUTATORS.has(node.expression.name.text))
        mutate(rootName(node.expression.expression));
      if (MUTATE_ARGUMENT.has(node.expression.name.text) && node.arguments[0])
        mutate(rootName(node.arguments[0]));
    }
    if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      ts.isVariableDeclarationList(node.initializer)
    )
      for (const declaration of node.initializer.declarations)
        bindPattern(declaration.name, node.expression);
    if (
      ts.isStringLiteralLike(node) ||
      node.kind === ts.SyntaxKind.TemplateHead ||
      node.kind === ts.SyntaxKind.TemplateMiddle ||
      node.kind === ts.SyntaxKind.TemplateTail
    )
      (isSpecifier(node) ? specifiers : literals).push(
        (node as ts.LiteralLikeNode).text,
      );
    else if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  for (const call of calls) {
    if (!ts.isIdentifier(call.expression)) continue;
    const declaration = declarationOf(call.expression);
    const fn = declaration && functions.get(declaration);
    if (!fn) continue;
    fn.parameters.forEach((parameter, i) => {
      const value = call.arguments[i] ?? parameter.initializer;
      if (value) bindPattern(parameter.name, value);
    });
  }

  const functionCalled = (
    callee: ts.Expression,
  ): ts.SignatureDeclaration | undefined => {
    let target: ts.Node = callee;
    while (ts.isParenthesizedExpression(target)) target = target.expression;
    if (ts.isArrowFunction(target) || ts.isFunctionExpression(target))
      return target;
    if (!ts.isIdentifier(target)) return undefined;
    const declaration = declarationOf(target);
    return declaration && functions.get(declaration);
  };
  const returnsOf = (fn: ts.SignatureDeclaration): (ts.Node | undefined)[] => {
    const body = (fn as ts.FunctionLikeDeclarationBase).body;
    if (!body) return [];
    if (!ts.isBlock(body)) return [body];
    const found: (ts.Node | undefined)[] = [];
    const walk = (node: ts.Node) => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node)) found.push(node.expression);
      ts.forEachChild(node, walk);
    };
    body.statements.forEach(walk);
    return found;
  };
  const readPaths = pathsOf(
    values,
    mutated,
    functionCalled,
    returnsOf,
    named,
    aliases,
  );
  const unnamedRead = reads.some((read) => readPaths(read) === OPAQUE);
  const unnamedListing = listings.some(
    (listing) => readPaths(listing) === OPAQUE,
  );
  // NOTE: a followed computed import is its exact module names, which `selectTests` resolves like
  // any static specifier, so what decides "followed" and what the graph gets are one answer (Codex
  // r6 on #301).
  let computedImports = 0;
  const computedSpecifiers: string[] = [];
  for (const node of computed) {
    const found = specifiersOf(node);
    if (found === OPAQUE) computedImports++;
    else computedSpecifiers.push(...found);
  }
  return {
    specifiers,
    literals,
    names,
    unnamedRead,
    computedImports,
    computedSpecifiers,
    unnamedListing,
  };
}

class PathIndex {
  readonly files: Set<string>;
  private readonly dirs = new Map<string, string[]>();
  private readonly byBase = new Map<string, string[]>();

  constructor(paths: Iterable<string>) {
    this.files = new Set(paths);
    for (const file of this.files) {
      const base = file.slice(file.lastIndexOf("/") + 1);
      this.byBase.set(base, [...(this.byBase.get(base) ?? []), file]);
      let dir = dirname(file);
      while (dir !== ".") {
        const list = this.dirs.get(dir);
        if (list) list.push(file);
        else this.dirs.set(dir, [file]);
        dir = dirname(dir);
      }
    }
  }

  // NOTE: tsconfig `paths`: `@/public/*` and `@/tests/*` before the general `@/*`. A specifier into
  // the generated Prisma client stands for the schema it is generated from.
  resolveModule(specifier: string, from: string): string | null {
    let spelled: string;
    if (specifier.startsWith("@/public/"))
      spelled = `public/${specifier.slice(9)}`;
    else if (specifier.startsWith("@/tests/"))
      spelled = `tests/${specifier.slice(8)}`;
    else if (specifier.startsWith("@/")) spelled = `src/${specifier.slice(2)}`;
    else if (specifier.startsWith("./") || specifier.startsWith("../"))
      spelled = join(dirname(from), specifier);
    else return null;
    // NOTE: normalized after the alias is expanded: `@/../scripts/lib/x` is `scripts/lib/x`, and as
    // `src/../scripts/lib/x` it matched nothing (Codex r3 on #301). `@/../generated/...` lands in
    // the generated client this way, which stands for the schema.
    const base = normalize(spelled);
    if (base.startsWith("generated/")) return this.hit("prisma/schema.prisma");
    // NOTE: the repository has no JavaScript module but two parser configs, so `./x.js` means
    // `./x.ts` and an extensionless specifier is TypeScript or a directory's index.
    const stem = base.replace(/\.js$/, "");
    for (const candidate of [
      base,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
    ])
      if (this.files.has(candidate)) return candidate;
    return null;
  }

  private hit(path: string): string | null {
    return this.files.has(path) ? path : null;
  }

  // NOTE: the files a string in a test-side file may name: the path itself, relative to the file or
  // to the root and spelled with any leading `./`, `../` or `/`; a directory under it; a path that
  // ends with it (`fixtures/source/api.json`); a bare file name (`report.md`, the static half of
  // `${DIR}api.json`); or a glob whose first segment is a literal directory.
  pathTargets(literal: string, from: string): string[] {
    const raw = literal.trim();
    if (!raw || raw.length > 300 || /\s/.test(raw)) return [];
    if (raw.startsWith("./") || raw.startsWith("../")) {
      const local = this.exactOrDir(
        normalize(join(dirname(from), raw)).replace(/\/+$/, ""),
      );
      if (local.length > 0) return local;
    }
    const name = raw
      .replace(/^(\.{1,2}\/)+/, "")
      .replace(/^\/+/, "")
      .replace(/^(\.{1,2}\/)+/, "")
      .replace(/\/+$/, "");
    if (!name || name === "." || name === "..") return [];
    if (/[*?{[]/.test(name)) {
      const first = name.split("/")[0] as string;
      if (/[*?{[]/.test(first) || !name.includes("/")) return [];
      const glob = new Bun.Glob(name);
      return [...this.files].filter((file) => glob.match(file));
    }
    const exact = this.exactOrDir(name);
    if (exact.length > 0) return exact;
    if (name.includes("/")) {
      const out: string[] = [];
      for (const file of this.files)
        if (file.endsWith(`/${name}`)) out.push(file);
      for (const [dir, files] of this.dirs)
        if (dir.endsWith(`/${name}`)) out.push(...files);
      return out;
    }
    if (/\.[A-Za-z0-9]+$/.test(name)) return this.byBase.get(name) ?? [];
    return [];
  }

  private exactOrDir(path: string): string[] {
    if (this.files.has(path)) return [path];
    if (path.includes("/") || !BROAD.has(path))
      return this.dirs.get(path) ?? [];
    return [];
  }
}

type Edge = { to: string; kind: "imports" | "reads" };

export function preloadsOf(bunfig: string | undefined): string[] {
  const match = bunfig?.match(/^\s*preload\s*=\s*\[([^\]]*)\]/m);
  if (!match) return [];
  return [...(match[1] as string).matchAll(/["']([^"']+)["']/g)].map((m) =>
    normalize(m[1] as string),
  );
}

export function rootOf(path: string): TestRoot | undefined {
  return TEST_ROOTS.find((root) => path.startsWith(`${root.dir}/`));
}

export function isTestFile(path: string): boolean {
  return (
    TEST_FILE.test(path) &&
    rootOf(path) !== undefined &&
    !path.includes("/fixtures/")
  );
}

export function isLocalSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith("@/") ||
    specifier.startsWith("./") ||
    specifier.startsWith("../")
  );
}

export function selectTests({ files, staged }: SelectionInput): Selection {
  const deleted = staged
    .filter((change) => change.deleted)
    .map((change) => change.path);
  const index = new PathIndex([...files.keys(), ...deleted]);
  const edges = new Map<string, Edge[]>();
  const enumerates = new Set<string>();
  const unnamedReads = new Set<string>();
  const unresolved: UnresolvedImport[] = [];
  const unnamedEnumerates = new Set<string>();

  for (const [path, text] of files) {
    if (text === undefined || !CODE.test(path)) continue;
    const testSide = rootOf(path) !== undefined;
    const {
      specifiers,
      literals,
      names,
      unnamedRead,
      computedImports,
      computedSpecifiers,
      unnamedListing,
    } = scanSource(path, text, (literal) =>
      testSide ? index.pathTargets(literal, path) : [],
    );
    const out: Edge[] = [];
    for (const specifier of [...specifiers, ...computedSpecifiers]) {
      const module = index.resolveModule(specifier, path);
      if (module && module !== path) out.push({ to: module, kind: "imports" });
      if (!module && isLocalSpecifier(specifier))
        unresolved.push({ file: path, specifier });
    }
    if (!DELEGATED_IMPORTS[path])
      for (let i = 0; i < computedImports; i++)
        unresolved.push({ file: path, specifier: COMPUTED_IMPORT });
    // NOTE: a string that names a module without importing it (`stubModule("@/client/x")`, a
    // worker's entry) is an import too; in a test-side file any other string may be a path it reads.
    for (const literal of literals) {
      const module = literal.startsWith("@/")
        ? index.resolveModule(literal, path)
        : null;
      if (module && module !== path) out.push({ to: module, kind: "imports" });
      if (!testSide || module) continue;
      for (const target of index.pathTargets(literal, path))
        if (target !== path) out.push({ to: target, kind: "reads" });
    }
    edges.set(path, out);
    if (!testSide) continue;
    const lists = [...ENUMERATORS].some((name) => names.has(name));
    if (lists) enumerates.add(path);
    if (unnamedListing) unnamedEnumerates.add(path);
    if (unnamedRead) unnamedReads.add(path);
  }

  const reverse = new Map<string, Edge[]>();
  for (const [from, list] of edges)
    for (const edge of list) {
      const back = reverse.get(edge.to);
      if (back) back.push({ to: from, kind: edge.kind });
      else reverse.set(edge.to, [{ to: from, kind: edge.kind }]);
    }

  // NOTE: everything the staged paths reach backwards through the graph, and whether the way there
  // crossed a read (a doc, a fixture, a stylesheet) or only imports.
  const reached = new Map<string, "imports" | "reads">();
  const queue: string[] = [];
  for (const change of staged) {
    reached.set(change.path, "imports");
    queue.push(change.path);
  }
  while (queue.length > 0) {
    const path = queue.shift() as string;
    const how = reached.get(path) as "imports" | "reads";
    for (const edge of reverse.get(path) ?? []) {
      const next =
        how === "reads" || edge.kind === "reads" ? "reads" : "imports";
      const seen = reached.get(edge.to);
      if (seen === "imports" || seen === next) continue;
      reached.set(edge.to, next);
      queue.push(edge.to);
    }
  }

  const closure = (starts: string[], within: (path: string) => boolean) => {
    const seen = new Set(starts);
    const todo = [...starts];
    while (todo.length > 0) {
      const path = todo.pop() as string;
      for (const edge of edges.get(path) ?? [])
        if (edge.kind === "imports" && within(edge.to) && !seen.has(edge.to)) {
          seen.add(edge.to);
          todo.push(edge.to);
        }
    }
    return seen;
  };

  const preloads = closure(preloadsOf(files.get("bunfig.toml")), () => true);
  const wholeRoots = new Map<RootName, string>();
  for (const change of staged) {
    const roots = preloads.has(change.path)
      ? ALL_ROOTS
      : SAFETY_NET.find((rule) => rule.test(change.path))?.roots;
    for (const root of roots ?? [])
      if (!wholeRoots.has(root)) wholeRoots.set(root, change.path);
  }

  const stagedPaths = new Set(
    staged.filter((c) => !c.deleted).map((c) => c.path),
  );
  const touched = new Set(staged.map((c) => c.path));
  const testSide = (path: string) => rootOf(path) !== undefined;
  const holdsUnresolved = new Set(unresolved.map((u) => u.file));
  const roots = TEST_ROOTS.map((root) => {
    const selected = new Map<string, Reason>();
    const direct = new Set<string>();
    for (const path of files.keys()) {
      if (!isTestFile(path) || rootOf(path) !== root) continue;
      if (stagedPaths.has(path)) {
        selected.set(path, "staged");
        continue;
      }
      // NOTE: in every root, the database ones included: what the test reaches past an import
      // the selector cannot follow is unknown.
      if (
        holdsUnresolved.size > 0 &&
        [...closure([path], () => true)].some((file) =>
          holdsUnresolved.has(file),
        )
      ) {
        selected.set(path, "unresolved");
        continue;
      }
      const own = OWN_INPUTS.get(path);
      if (own) {
        if (staged.some((change) => own.test(change.path)))
          selected.set(path, "fence");
        else if (
          [...closure([path], () => true)].some((file) => touched.has(file))
        ) {
          selected.set(path, "imports");
          direct.add(path);
        }
        continue;
      }
      // NOTE: the sweeps of the database roots read the migrations or the client routes, and run
      // when a staged path falls under the directory or glob they name (prisma/ runs the whole root
      // anyway): a sweep there boots servers and Chromium, which is not what a fence on every commit
      // is for. One that names nothing the selector can find still runs on every commit.
      const named = DATABASE_ROOTS.has(root.name);
      const sweeps = named ? unnamedEnumerates : enumerates;
      if (
        (!named && FENCE_FILE.test(path)) ||
        [...closure([path], testSide)].some(
          (file) => sweeps.has(file) || unnamedReads.has(file),
        )
      ) {
        selected.set(path, "fence");
        continue;
      }
      const how = reached.get(path);
      if (!how) continue;
      selected.set(path, how);
      // NOTE: one edge from the test itself, or a read made by one of its own helpers: a sweep of a
      // database root reads what it names through a helper (integration-tests/helpers/), and is the
      // test for that file. An import through a helper is not direct: a shared helper that imports
      // the app would bring back most of the root.
      const touches = (file: string, kinds: "any" | "reads") =>
        (edges.get(file) ?? []).some(
          (edge) =>
            touched.has(edge.to) && (kinds === "any" || edge.kind === "reads"),
        );
      if (
        touches(path, "any") ||
        [...closure([path], testSide)].some((file) => touches(file, "reads"))
      )
        direct.add(path);
    }
    return {
      root,
      whole: wholeRoots.get(root.name) ?? null,
      files: selected,
      direct,
    };
  });
  unresolved.sort((a, b) =>
    a.file === b.file
      ? a.specifier.localeCompare(b.specifier)
      : a.file < b.file
        ? -1
        : 1,
  );
  return { roots, unresolved };
}
