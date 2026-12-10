# `bun build --compile` segfaults at boot (why the image runs interpreted)

## In short

why the Docker image runs `bun src/index.ts` interpreted instead of a `bun build --compile` binary. The compiled build segfaults ~300ms after boot (Bun heap corruption triggered by executing `@elysiajs/static`'s `staticPlugin` in a bundle), which passes every other CI gate. Read before touching the Dockerfile, the static-serving path, or when a bundled build dies with `panic(main thread): Segmentation fault`.

**Status:** worked around. The production image runs the TypeScript entrypoint
interpreted (`bun src/index.ts`), **not** a standalone binary from
`bun build --compile`. Revisit when the Bun bug is fixed or when
`@elysiajs/static` is replaced.

## Symptom

A binary produced by `bun build --compile` (and any `bun build` bundle, even
without `--compile`) crashes ~300ms after the server starts listening:

```
{"level":30,...,"msg":"projects@0.0.0 running on http://localhost:3000"}
panic(main thread): Segmentation fault at address 0x700000071
oh no: Bun has crashed. This indicates a bug in Bun, not your code.
```

The process exits 133. The crash address varies between runs and sometimes
decodes to the ASCII bytes of a path: a varying address plus a string used as a
pointer is the signature of **heap corruption**, not a null dereference in our
own code.

The crash lands *after* the startup log line, which is what makes it nasty: lint,
type-check and the whole test suite pass, the image builds, the server prints
"running on http://…", and only then does it die. Nothing in CI noticed until the
smoke test in [`.github/workflows/docker-smoke.yml`](../.github/workflows/docker-smoke.yml)
was added.

## Reproduced here (2026-08-18, Bun 1.3.14)

Both on the host (macOS arm64) and inside the release image (Alpine/musl, arm64):

| Build                                                     | Result                                              |
| --------------------------------------------------------- | --------------------------------------------------- |
| `bun src/index.ts` (interpreted, production)               | healthy, `/api/health` 200                           |
| `bun build --compile … src/index.ts`                       | segfault ~300ms after boot, exit 133, 3 runs of 3    |
| same compile, with the `staticPlugin` call removed from `src/app.ts` | boots, `/api/health` 200                    |

That last row is the toggle that pins the cause: **executing the `staticPlugin`
from `@elysiajs/static` inside a bundled build** triggers the corruption. The
crash does not surface inside the plugin, it surfaces at the next heavy
allocation, which here is the first Prisma query (`initSetupState()` in
`src/index.ts`). That is why it first looks like a Prisma bug.

The upstream investigation (bisected across CPU architectures, libc, `--minify`,
JIT on/off and Bun versions 1.3.14 and 1.4-canary, all crashing identically) was
done in a downstream project derived from this template; the finding transferred
verbatim and was re-measured here before this change was made.

An orthogonal defect the same commit fixed: the compiled step hardcoded
`--target bun-linux-x64-musl`, so an arm64 image (which the publish workflow
builds as soon as the repo is public) shipped an x64 binary that could not exec
at all.

## What we ship instead

`Dockerfile`'s release stage copies `src/`, `tsconfig.json` (for the `@/` path
alias) and `dist/`, and the default `CMD` is:

```dockerfile
CMD ["sh", "-c", "bun prisma migrate deploy && exec bun src/index.ts"]
```

Interpreted boot costs a few hundred milliseconds more on a cold start and keeps
the sources in the image. For an always-on backend behind a reverse proxy that is
a fair trade for an image that actually boots.

## The fix we did NOT apply

Serve `dist/` in production through Bun's native `serve.routes` (the Elysia
constructor in `src/app.ts` already uses `serve.routes` for the `/api`
carve-outs) and restrict `staticPlugin` to development, which still needs
`bunFullstack`/HMR to bundle the frontend live. Because the crash requires the
plugin to **execute** (importing and bundling it is harmless), gating on
`config.env` would be enough to keep `--compile`.

Reasons to leave it alone for now:

- The gain is modest: a ~90MB binary and a slightly faster cold start on a
  service that is always on.
- It touches load-bearing routing (the carve-out, cache headers, CSP, HMR) and
  creates a dev/prod divergence in static serving. `@elysiajs/static` gives us
  ETag + 304 + Cache-Control for free; a hand-rolled version has to match that.
- It is a workaround, not a fix. The bug is Bun's and is sensitive to heap
  layout, so a future heavy dependency can trip over the same corruption.

## When revisiting

1. Recompile with the current Bun and run the binary: does the crash still
   happen? The docker smoke test is the quickest gate.
2. Report upstream with the toggle repro (`staticPlugin` vs `Bun.file`) if it is
   still unreported.
3. If you do apply the fix above, validate asset serving (`/assets/*`, hashed
   bundles, favicons) and cache headers, not just the boot.
