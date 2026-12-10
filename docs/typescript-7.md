# TypeScript 7

## In short

why two TypeScript versions are installed on purpose (7.x at the root for `tsc`, 5.x nested inside `i18next-parser`, which embeds the compiler API that 7.0 does not ship until 7.1) — do **not** collapse them with an `overrides` entry. Also the `typescript-api` alias (5.9.3) that the hook's test selection and the client's raw-identifier fence parse with, and the measurement that it does not take the `tsc` bin. Also covers editor setup, since 7.x speaks LSP and ships no `tsserver.js`. Read before touching the `typescript` dependency or debugging `bun i18n:extract`.

projects type-checks with **TypeScript 7** (the native Go compiler, GA July 2026). `bun build-check` runs `bunx tsc --noEmit` against it, through `scripts/build-check.ts`.

Nothing in the app's build path depends on this. Bun transpiles TypeScript itself for `bun dev`, `bun test`, and `bun run build`, so `tsc` is only a type checker here, plus whatever your editor uses. That is what made the upgrade cheap.

## Two TypeScript versions are installed, on purpose

```
node_modules/typescript                          -> 7.x   (what `tsc` resolves to)
node_modules/i18next-parser/node_modules/typescript -> 5.x   (private to that package)
```

This is correct, not a mistake to clean up.

TypeScript 7.0 **ships no programmatic API** — the team expects a new one in 7.1. Any tool that embeds the compiler as a library is therefore pinned to 5.x/6.x for now. That is why typescript-eslint, Volar/Vue, Astro, Svelte and Angular template checking cannot move yet.

`i18next-parser` is our instance of that: its `javascript-lexer` and `jsx-lexer` `require("typescript")` to parse source files for translation keys, and it declares `typescript: ^5.0.4` as a direct dependency. It keeps its own nested copy and is unaffected by the version at the root.

**Do not "fix" this with an `overrides`/`resolutions` entry forcing 7.x everywhere.** That would hand `i18next-parser` a compiler with no API and break `bun i18n:extract`. The nesting is what makes both work.

The reason the root copy wins is simply that `typescript` is declared as a **direct devDependency**. Direct dependencies take the top of the hoisted tree, so `bunx tsc` and `./node_modules/.bin/tsc` resolve 7.x while the nested 5.x stays private to its consumer.

### `typescript-api`: the compiler API for our own tests

`scripts/lib/test-selection.ts` (the pre-commit hook's test selection) reads the strings of every file in the index, and `tests/client/raw-identifier-fence.test.ts` reads the client's syntax trees, and both need the API 7.0 does not ship. It gets it from a third copy, declared under another name: `"typescript-api": "npm:typescript@5.9.3"` in `devDependencies`, imported as `import ts from "typescript-api"`. The alias is what keeps it from competing with the root `typescript` for the name, and it is exact on purpose, since nothing but those two reads it. Reaching into `i18next-parser`'s nested copy instead would tie the test to another package's private layout.

The alias ships its own `tsc` and `tsserver` bins. `node_modules/.bin/tsc` still links to the root 7.x: measured on Bun 1.4.2 with clean installs, three runs with the alias listed after `typescript` and two with it listed before, and once more with the alias renamed to sort after it, every one resolved `tsc` to `../typescript/bin/tsc` (7.0.2). `node_modules/.bin/tsserver` is the alias's, since 7.x has none. If `bun build-check` ever prints a 5.x error format or `bunx tsc --version` says 5.9, this is the first place to look. When 7.1 ships the API, the alias goes and both import `typescript`.

> Historical note: `typescript` used to sit in `peerDependencies` (inherited from `bun init`, never a deliberate choice). Under that layout nothing guaranteed the root copy, and `i18next-parser`'s 5.x could win the hoist — meaning `bun build-check` would silently type-check with a different compiler than intended.

## Editor setup

TypeScript 7 speaks **LSP** instead of the old custom tsserver protocol, and the package no longer ships `lib/tsserver.js` (just `tsc` plus per-platform native binaries).

Practically:

- **Default VS Code works untouched.** It uses the TypeScript bundled with its built-in extension, not the workspace copy, unless you opted in. This repo does not set `typescript.tsdk`, so no one is force-fed the workspace version.
- **If you previously ran "TypeScript: Select TypeScript Version" → "Use Workspace Version"**, that now points at a package with no `tsserver.js`. Switch back to "Use VS Code's Version", or install the native extension below.
- **To get editor features from the same compiler CI uses**, install `TypeScriptTeam.native-preview` (recommended in `.vscode/extensions.json`) and run **"TypeScript Native Preview: Enable (Experimental)"** from the command palette. It defers to the built-in extension until explicitly enabled.
- **Other editors**: the language server is the native binary, started as `tsc --lsp --stdio`. Anything that can launch an LSP server can use it directly, without the `typescript-language-server` / `vtsls` wrappers that the old protocol required.

## Why the 5.9 → 7.0 jump was safe here

TypeScript 6.0 was the last JavaScript-based release and exists as a deprecation gate: it turns on the 7.0 defaults and errors on options 7.0 removes. Microsoft's stated guarantee is that code compiling cleanly under **6.0 with `--stableTypeOrdering` and without `ignoreDeprecations`** compiles identically under 7.0.

That gate was run against this repo before upgrading, and it passed with no output. The project uses none of the removed options (`baseUrl`, `target: es5`, `moduleResolution: node`/`node10`/`classic`, `downlevelIteration`, `outFile`, `module: amd`/`umd`/`systemjs`). The 6.0 defaults that trip most projects also do not apply: `strict` was already explicitly `true`, and `types` defaulting to `[]` changes nothing here (verified by forcing `types: []` — the type-check still passes, so the Bun globals do not arrive through `@types` auto-inclusion).

Re-run that gate before assuming a future major is safe:

```sh
bunx --bun typescript@6 tsc --noEmit --stableTypeOrdering -p tsconfig.json
```

## Revisit when 7.1 ships

7.1 is expected to bring the new programmatic API. When it lands:

1. Check whether `i18next-parser` has released a version supporting it. If so, the nested 5.x copy disappears on its own after a `bun update`.
2. The same unblocks typescript-eslint and the framework tooling, which matters if a derived project adds Vue/Svelte/Astro or wants ESLint alongside Biome.

Until then, the split above is the intended state.

## A TS2589 with no file is a stale incremental cache

`tsconfig.json` keeps tsc's incremental cache in `node_modules/.cache/tsc/tsbuildinfo`: a warm check takes under a second, a clean one 3 to 12 s. Read for a tree it was not written for (a branch switched, a reset, a disposable worktree whose `node_modules` is a symlink to another's), TypeScript 7 answers `error TS2589: Type instantiation is excessively deep and possibly infinite.` with no file, and with any real error printed after it (fazer-ai/projects#287). Measured on 1f04cb17: tsc on an old commit and then on main failed three times out of three, and passed once the cache was gone. `scripts/build-check.ts` checks once more without the cache when it sees that line, and says so; a TS2589 that names a file is reported as it is. Running `bunx tsc` by hand, delete the cache file when it happens.
