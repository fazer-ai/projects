# CDN for the build's assets

## In short

The CDN is optional, off by default, and on the app's own origin (fazer-ai/projects#1163). The build writes every hashed file under `/assets/build/`, and the app serves that path itself with `Cache-Control: public, max-age=31536000, immutable`. Turning a CDN on adds two things and changes nothing in the app, the image, the CSP or the configuration of the server:

1. **A bucket with the build's files**, filled by `bun cdn:upload` from the `CDN_S3_*` variables. The upload talks to any S3 compatible bucket (Cloudflare R2, AWS S3, MinIO), and the worker below reads only R2, through its binding: with another store, serving needs a same-origin proxy of your own. It is never the attachments bucket.
2. **A Cloudflare Worker on `<host>/assets/build/*`** (`workers/cdn`), on the app's own host, proxied by Cloudflare. It answers a file from the bucket at the edge and passes anything it does not find to the app with `fetch(request)`.

Without either one, the app answers `/assets/build/` itself, exactly as with them, only from the server. A deploy whose upload did not run still works. The page never learns whether a CDN is there.

Every edition carries the command and the worker, off until an install sets them up. What each deployment adds of its own is the call of the upload in its release and the worker's configuration for its host.


## Why the same origin

The template this came from set the CDN at build time: `BUN_PUBLIC_CDN_URL` became the bundler's `publicPath`, and the page loaded its scripts and styles from a second host. That design has two problems here.

The first is the image. The same image runs the Cloud, the team's instance and the Pro and Free installs of other people. A CDN URL baked into it points every one of them at one bucket, and a runtime URL fixes that only by rewriting the document, the service worker and the CSP when the server starts, which is where most of the bugs of the first version of #1163 were.

The second is performance, and it settles the question. Over HTTP/2 and HTTP/3 a second origin costs a DNS lookup, a TCP and TLS handshake and a connection of its own before the first script can load, and the page gains nothing back, since one connection already carries every request in parallel and the second one cannot share its congestion window or its priorities. A cross-origin `<script type="module">` and every font are also fetched with CORS, so the bucket must answer CORS for every host the app runs on, and a host missing there is a blank page. The industry moved away from asset domains for the same reasons:

- Harry Roberts, [Self-Host Your Static Assets](https://csswizardry.com/2019/05/self-host-your-static-assets/): every third-party or separate origin on the critical path is a new connection, a new point of failure and a loss of prioritization, and assets on the page's own origin are faster.
- GOV.UK, [RFC 115: enabling HTTP/2 on GOV.UK](https://github.com/alphagov/govuk-rfcs/blob/main/rfc-115-enabling-http2-on-govuk.md): GOV.UK served its CSS and JavaScript from a separate assets domain with CORS, found the browser opening a second, under-used connection for them, called domain sharding an anti-pattern under HTTP/2 and proposed serving the assets from the origin.
- MDN, [Domain sharding](https://developer.mozilla.org/en-US/docs/Glossary/Domain_sharding): spreading assets over several domains was an HTTP/1.1 workaround for the six connections per host, and it is a deprecated practice under HTTP/2.

A worker on the same host keeps the edge cache and the bucket, and loses none of that: no CORS, no CSP source, no second connection, no URL in the build.

## The layout

| Path | What | Cache-Control | In the bucket |
| --- | --- | --- | --- |
| `/`, `/index.html` and every SPA route | the document | `no-cache` | no |
| `/sw.js`, `/manifest.webmanifest` | fixed names whose content changes ([`pwa.md`](pwa.md)) | `no-cache` | no |
| `/assets/build/*` | every hashed file the build writes: bundles, chunks, styles, icons, the highlighter's worker, the error-reporting SDK | `public, max-age=31536000, immutable` | yes |
| `/assets/*` (the rest) | `public/assets/`, copied verbatim: logos, fonts, the install icons | `public, max-age=86400` | no |

**Why `/assets/build/` and not `/assets/`:** `public/assets/` is copied verbatim to `/assets/` under names that keep changing content (a new logo keeps `logo.png`), so uploading it with "skip what is already there" and serving it immutable would freeze the old file for a year, while under `/assets/build/` a name is its content. `src/shared/build-assets.ts` holds the prefix for `build.ts`, the cache policy, the precache manifest and the upload. The worker repeats the literal, and `tests/workers/cdn.test.ts` holds the two together. `build.ts` refuses a `public/assets/build/` directory, which would mix verbatim files into the hashed ones.

## The bucket

Create one bucket for the CDN alone. **Never the attachments bucket**: attachments are private and served by presigned URLs ([`attachments.md`](attachments.md)), while the worker answers every key under `assets/build/` to anyone who asks, and the two have different credentials, lifecycles and backups. A shared bucket would put both at risk the first time either one changed.

The bucket needs no public access, no custom domain and no CORS policy: only the worker reads it, through its binding. On Cloudflare R2, create an API token in **R2 > Manage API tokens** with **Object Read & Write** limited to that bucket. Its Access Key ID and Secret Access Key are the upload's credentials, and the S3 endpoint is `https://<account id>.r2.cloudflarestorage.com`. A token limited to one bucket is refused by `wrangler r2 object put`, which is why the upload talks S3 and never goes through wrangler.

## The upload

`bun cdn:upload [dist]` (`scripts/cdn-upload.ts`) copies `dist/assets/build/` to the bucket, under the same keys (`assets/build/index-<hash>.js`), with each file's content type. Nothing else of `dist/` goes up.

| Variable | |
| --- | --- |
| `CDN_S3_ENDPOINT` | The S3 endpoint (R2: `https://<account id>.r2.cloudflarestorage.com`) |
| `CDN_S3_BUCKET` | The CDN's bucket |
| `CDN_S3_ACCESS_KEY_ID` | Access key with write access to that bucket |
| `CDN_S3_SECRET_ACCESS_KEY` | Its secret |
| `CDN_S3_REGION` | Optional, `auto` by default (R2). AWS needs the bucket's region |

- **Off by default.** With none of the five variables it says the upload is off and exits 0. With any of them, `CDN_S3_REGION` alone included, the four required ones must all be set, or it fails naming the missing ones before any call to the bucket, so a secret lost in a rotation is not a green run that copied nothing.
- **Additive.** It never deletes. A pod of the previous release keeps serving the previous hashes during a rollout, and an open tab keeps asking for them until it reloads. Old files cost little in a bucket, and a lifecycle rule can expire them after a few weeks.
- **Idempotent.** A key already in the bucket is left alone, since under `assets/build/` the name is the content. A rerun, or a release whose bundle did not change, writes nothing.
- **The server never reads these variables.** They belong to whoever runs the upload, the CI or a person, and do not go in the app's environment.

Upload the files of the image you are about to run, not of a build of your own: the hashes depend on every value inlined at build time, the version stamped into `package.json` included. The image carries `dist/` and the command, so the simplest way is to run it inside the image, before the rollout:

```bash
docker run --rm \
  -e CDN_S3_ENDPOINT -e CDN_S3_BUCKET -e CDN_S3_ACCESS_KEY_ID -e CDN_S3_SECRET_ACCESS_KEY -e CDN_S3_REGION \
  <image>:<version> bun run cdn:upload
```

Order matters only for speed: a release that starts before its upload serves its new files from the app until the upload runs, and nothing breaks.


## The worker

`workers/cdn/src/index.ts` is a Cloudflare Worker with an R2 binding named `ASSETS`. For a GET or HEAD under `/assets/build/` it answers the object from the bucket, with the content type stored by the upload, `Cache-Control: public, max-age=31536000, immutable`, the object's ETag (and a 304 for a matching `If-None-Match`) and `X-Assets-Source: bucket`. Everything else goes to the app untouched with `fetch(request)`, which from a route worker reaches the origin and not the worker again: a key the bucket lacks, a bucket that errors, an escaped or malformed path, any other path, any other method. So the worker can only make a file faster, never make it missing, and the browser gets the same headers from either side.

`workers/cdn/wrangler.toml` is the example to copy. Set the worker's `name`, the `bucket_name` the upload fills and the route, `app.example.com/assets/build/*` on the zone that holds the host. Then:

```bash
bunx wrangler deploy -c workers/cdn/wrangler.toml
```

with `CLOUDFLARE_API_TOKEN` set to a token that can edit Workers Scripts on the account and Workers Routes on the zone (the **Edit Cloudflare Workers** template, limited to that account and zone), and `CLOUDFLARE_ACCOUNT_ID` set to the account. `bunx wrangler deploy --dry-run -c workers/cdn/wrangler.toml` checks the file without publishing.

**The host must be proxied by Cloudflare** (the orange cloud on its DNS record), or the route never sees a request. With the proxy on, the zone's SSL mode should be Full (strict), so Cloudflare still checks the origin's certificate. An origin that gets its certificate by an ACME HTTP-01 challenge keeps working, since the challenge path reaches the origin through the proxy like any other request.

**The proxy puts the whole host behind Cloudflare, not only the files.** Two things change for the app. The client's address: the ingress now sees Cloudflare's edge, and the app reads the client from the right of `X-Forwarded-For` ([`rate-limiting.md`](rate-limiting.md)), skipping every entry in `TRUSTED_PROXIES`, so without a change the limiters and the access records would key on the edge's address. Before turning the proxy on, make the ingress keep Cloudflare's `X-Forwarded-For` entry (in Traefik, `forwardedHeaders.trustedIPs` with Cloudflare's ranges), add Cloudflare's published ranges (https://www.cloudflare.com/ips/) to the app's `TRUSTED_PROXIES` after `private`, never a `TRUSTED_PROXY_HOPS` of 2, which the list ignores, and check the address the app records for a request through the proxy and for one to any host that bypasses it ([`self-hosting.md`](self-hosting.md), "The client's real IP"). And the request size: Cloudflare's Free and Pro plans refuse a request body over 100 MB, below the 128 MiB an archive import accepts when it is uploaded to the app's disk, so a larger archive goes through a bucket-backed upload or `bun import-archive`.

The worker only covers the host its route names. Another host of the same app (an alias in `PUBLIC_URL_ALIASES`, a host without the proxy) is served by the app alone, which is correct and only slower.

## Turning it on

Each step on its own breaks nothing, and in this order no request ever depends on one not yet done:

1. **The upload.** Set the `CDN_S3_*` variables where the release runs and let a release (or the `docker run` above) fill the bucket. Nothing reads it yet.
2. **The worker**, with its route on the host. It fails open, so until the proxy is on it sees no request, and afterwards a file it does not have still comes from the app.
3. **The Cloudflare proxy** on the host, after the client address above is handled. From then on the build's files come from the edge.

To turn it off, remove the worker's route or the proxy: the app answers the same paths again. An install that followed this repository's older guide, with a worker on a separate CDN host, keeps that worker and host until no image it may roll back to names them, and deploys this one under a new name.

## Checking it

After a deploy, with the CDN on:

```bash
curl -sI https://<host>/                                   # the document, from the app, no-cache
curl -sI https://<host>/assets/build/<a file the page names> | grep -i 'x-assets-source\|cache-control\|cf-cache-status'
```

`X-Assets-Source: bucket` says the worker answered from the bucket. Its absence on a build file means the bucket did not have it (the upload did not run, or ran for another image) or the route did not match, and the app answered. `bun run smoke:prod` checks the same paths against a local production build, without the worker.

## Porting it to another repository

These are the files of the feature, written to be copied as they are into another app built on the same template:

- `src/shared/build-assets.ts`: the `/assets/build/` prefix.
- `build.ts`: the `naming` of the bundles under `assets/build/`, the refusal of `public/assets/build/` and of `--public-path`, the warning for a leftover `BUN_PUBLIC_CDN_URL`.
- `scripts/lib/pwa-build.ts`: the precache manifest on root-relative URLs, a build file being its own revision.
- `src/api/lib/static-cache.ts`: `immutable` only under `/assets/build/`.
- `scripts/cdn-upload.ts`, `tests/scripts/cdn-upload.test.ts` and the `cdn:upload` script in `package.json`.
- `workers/cdn/src/index.ts`, `workers/cdn/wrangler.toml`, `workers/cdn/tsconfig.json` and `tests/workers/cdn.test.ts`.
- `scripts/dev-smoke.ts`: the production probes under `/assets/build/`.
- `.env.example`: the `CDN_S3_*` block.
- This doc.

What each repository adds of its own is the worker's configuration for its host and the call of `bun cdn:upload` in its release, before the image is published.
