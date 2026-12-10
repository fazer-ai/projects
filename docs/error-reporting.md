# Error reporting

## In short

production errors over the Sentry protocol, server and page, **on only with `SENTRY_DSN`** (a malformed DSN or one carrying a secret key refuses to boot; the page gets the DSN from `GET /api/auth/me` and the DSN's origin in `connect-src`). The server reports only from the 500 branch of `handleApiError` with every SDK integration off, so one failing request is one event; the browser SDK is its own file (`dist/error-reporting-<hash>.js`, out of the precache) imported only when `/me` returns a config. Every event goes through `scrubErrorEvent` (an allowlist on request and user), Prisma errors leave without their message, and error messages carry ids, never personal data. Read before calling `reportError` or touching what an event carries.

The app reports production errors (ported from bunfire #454 and #459) over the Sentry protocol, from the server (Elysia) and from the page (React). It works with Sentry itself and with the self-hosted services that speak the same protocol, such as [GlitchTip](https://glitchtip.com) and [Bugsink](https://www.bugsink.com). Grouping, alerts, retention and who gets notified are the error service's job, not the app's.

## Turning it on

| Variable | Default | What it does |
| --- | --- | --- |
| `SENTRY_DSN` | empty | The project's DSN, copied from the project settings of the error service. Empty leaves reporting off. |
| `SENTRY_ENVIRONMENT` | `NODE_ENV` | The `environment` on every event, to tell staging from production in one project. |

Without `SENTRY_DSN`, reporting is off: the SDK is never imported on the server, never started in the page, and nothing leaves either. A value that is not a DSN (`https://<key>@<host>/<project id>`) stops the boot instead of leaving reporting silently off, and so does a legacy DSN with a secret key (`https://<key>:<secret>@...`), since the page receives the DSN.

The setting is infrastructure, set per deployment, so it has no screen: no operator of the app tunes it, it is set once per deployment like `DATABASE_URL`. The page needs no build variable: the server hands it the DSN, release and environment in `GET /api/auth/me` (`errorReporting`, null when off), and adds the DSN's origin to the CSP `connect-src` so the browser may send to it. A DSN only allows sending events, which is why Sentry-compatible services expect it in the page.

The browser SDK (`@sentry/browser`, about 92 KB minified) is not in the app bundle. `build.ts` builds `src/client/lib/errorReportingSdk.ts` on its own into `dist/error-reporting-<hash>.js` and gives the app only its URL, and the page imports that file once `/api/auth/me` returns a config. Without `SENTRY_DSN` the file is never requested, and the PWA precache leaves it out so the service worker does not download it either. If the download fails (offline, or an old tab asking for the file of a deploy that is gone), reporting stays off for that page load and the app is unaffected. Bundled into the app, `@sentry/react` had added about 476 KB to every page load (767,238 bytes before reporting, 1,243,794 with it, 768,692 with the separate file).

The `release` is `<package name>@<package version>`. The release workflow stamps `package.json` with the tag before building, so each event says which version raised it. The page reports the release `build.ts` wrote into its own bundle, not the one in `/me`: after a deploy an old PWA shell can boot against the new server, and during a rolling update the HTML and `/me` can come from different containers, so `/me` names the server that answered and not the code that threw. Under `bun dev`, which does not run `build.ts`, the page uses the one in `/me`.

## What is reported

- **Server**: every error that ends in the 500 branch of `handleApiError` (`src/api/lib/error-handler.ts`), tagged with the template of the route it matched (`/api/v1/tasks/:id`, `unmatched` when none did) and the method, never the path the request carried, since a path can hold a token the app stores only as a hash (`routeTemplate` in `src/api/lib/error-reporting.ts`). 4xx answers, the 503 for a transient session lookup and a deliberate `status(...)` are not errors and are not reported. The SDK's automatic integrations (the `Bun.serve` wrapper, console, fetch, process handlers) stay off, so one failing request is one event.
- **Page**: uncaught errors and unhandled promise rejections, with the user's id once signed in.

To report something the handler never sees (a scheduled job that catches its own failure, for instance), call `reportError(error, { path })` from `src/api/lib/error-reporting.ts`, with a fixed name or a route template as `path`, never a URL that carries an id or a token. It is a no-op when reporting is off.

## What never leaves

Every event passes through `scrubErrorEvent` (`src/api/lib/error-scrub.ts`) on both sides, and the SDK's own collection switches are all off (`ERROR_DATA_COLLECTION`). On the request and the user the scrub is an allowlist: it keeps the request method and the URL without its query string or fragment (stack frame URLs lose theirs too), and the user's id, and drops request headers (cookies and `Authorization` included), cookies, the body, the query string, the user's email, name and IP address, every breadcrumb, and `extra` (where the SDK copies the properties of a rejected plain object). The page sends events with `credentials: "omit"`, so a collector proxied under the app's origin never gets the session cookie. A request or user field a future SDK version starts sending is dropped until someone adds it there on purpose.

What the scrub cannot see is the error message itself. A ``throw new Error(`no account for ${email}`)`` sends the email, so error messages carry ids, never personal data or secrets. The one exception handled for you is Prisma: its errors quote the failing query with its arguments, so `reportError` sends them with the class, the Prisma error code and the stack, and without the message.

## Trying it locally

Bugsink runs as a single container with SQLite:

```bash
docker run --rm -p 8000:8000 \
  -e SECRET_KEY=$(openssl rand -hex 32) \
  -e CREATE_SUPERUSER=admin:admin \
  -e PORT=8000 \
  bugsink/bugsink:2
```

Sign in at `http://localhost:8000`, create a team and a project, copy its DSN into `SENTRY_DSN`, restart the app and throw from a route. GlitchTip needs Postgres and Redis next to it; its [install docs](https://glitchtip.com/documentation/install) have a compose file.
