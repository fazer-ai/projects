# Frontend env vars (`BUN_PUBLIC_*`)

## In short

`BUN_PUBLIC_*` build-pipeline propagation (Bun `define`, `env.ts`, Dockerfile, CI workflow). Read when exposing a new env var to the browser.

- Env vars exposed to the client must be prefixed `BUN_PUBLIC_` and declared in `build.ts` under `define` (e.g. `"process.env.BUN_PUBLIC_APP_NAME": JSON.stringify(...)`). Without the `define` entry, the value is not inlined into the bundle.
- All reads of `process.env.BUN_PUBLIC_*` in client code must live in `src/client/lib/env.ts` and nowhere else. The rest of the client imports the typed exports from that module. Reason: in production the `define` replacement eliminates the `process` reference, but in dev the browser has no `process` global, so a bare read throws a `ReferenceError` and breaks the module. `env.ts` wraps every read in a `try/catch` and is the only place that has to deal with that.
- The `define` substitution is textual against the literal `process.env.BUN_PUBLIC_X`. Computed access (`process.env[key]`) does not get inlined, so each var must be read by its literal name in `env.ts`.
- This rule is enforced by a Biome GritQL plugin at `biome-plugins/no-bun-public-env.grit`, scoped via `overrides` in `biome.jsonc` to `src/client/**` minus `env.ts`. Violations fail `bun lint`.

## Propagating a new `BUN_PUBLIC_*` through the build pipeline

The `define` substitution happens at `bun run build` time, so every layer between the CI secret store and that command must forward the variable explicitly. A value set only in GitHub repo secrets but not forwarded ships as an **empty string** in the bundle with no build-time or runtime error. `BUN_PUBLIC_APP_NAME` is the existing reference implementation. Mirror it when adding a new var:

1. Declare in `build.ts` under `define` (see above)
2. Read via `src/client/lib/env.ts` (see above)
3. In `Dockerfile`, add an `ARG name=""` + `ENV name=$name` pair **before** the `RUN bun run build` step (see `BUN_PUBLIC_APP_NAME`)
4. In `.forgejo/workflows/publish-image.yml` (and its GitHub twin `.github/workflows/publish_github_package.yml`), add it to the `docker/build-push-action`'s `build-args:` block. The image build is the only build: a CDN's copy of the files is taken from the image itself ([`cdn-r2-setup.md`](cdn-r2-setup.md)), so there is no second place to wire it
5. Add the matching secret in GitHub repo settings (`secrets.BUN_PUBLIC_X`)

If a var is environment-specific and not a secret (e.g., a public URL that differs per deploy), use `vars.X` instead of `secrets.X` in the workflow, but the propagation steps are identical.

## Never import `package.json` from client code

The About page used to read `packageInfo.name` / `packageInfo.version` straight from
`@/../package.json`. Two fields on screen, but the bundler inlines the **whole file**, so the
public bundle shipped every script and every dependency with its exact range:

```
$ grep -o "devDependencies.\{0,120\}" dist/index-*.js
devDependencies:{"@biomejs/biome":"^2.5.9", ... ,typescript:"^7.0.2"}
```

That hands an attacker a dependency inventory to match against advisories, with no reason. The
same applies to any other config or JSON file that has more in it than what the UI shows.

Both fields now travel as `BUN_PUBLIC_APP_NAME` / `BUN_PUBLIC_APP_VERSION`, computed in
`build.ts` from `package.json` at build time (an explicit env value wins, so CI can stamp a
build with a tag or a git sha). They are empty under `bun dev`, which does not run `build.ts`;
the About page renders a `dev` placeholder rather than an empty cell. The release workflow forwards both as optional repository variables (`vars.BUN_PUBLIC_APP_NAME`, `vars.BUN_PUBLIC_APP_VERSION`) to the image build, which stamps `package.json` with the tag first. There used to be a second build for the CDN, and a value inlined differently there gave the image's HTML bundle names that were never uploaded ([fazer-ai/projects#549](https://git.fazer.ai/fazer-ai/projects/issues/549)). Since fazer-ai/projects#1163 the CDN's copy comes out of the image, so the two cannot drift.

A value that differs per instance does not belong here: it would be baked into an image every instance shares. The CDN is the example: it used to be `BUN_PUBLIC_CDN_URL`, and is now a worker on the app's own host that the build knows nothing about ([`cdn-r2-setup.md`](cdn-r2-setup.md)).
