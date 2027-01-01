# Error reporting

## In short

production errors over the Sentry protocol, server and page, **on only with `SENTRY_DSN`** (a malformed DSN or one carrying a secret key refuses to boot; the page gets the DSN from `GET /api/auth/me` and the DSN's origin in `connect-src`). The server reports from the 500 branch of `handleApiError`, from a job that turned `DEAD`, from whoever catches a failure and goes on, and at the end of the process, with every SDK integration off, so one failure is one event; the browser SDK is its own file (`dist/error-reporting-<hash>.js`, out of the precache) imported only when `/me` returns a config. Every event goes through `scrubErrorEvent` (an allowlist on request and user), and a message leaves only for the app's own classes, up to its first colon or quote, so write a fixed text, a colon, and then the detail, which stays in the log. Read before calling `reportError` or touching what an event carries.

The app reports production errors (ported from bunfire #454 and #459) over the Sentry protocol, from the server (Elysia) and from the page (React). It works with Sentry itself and with the self-hosted services that speak the same protocol, such as [GlitchTip](https://glitchtip.com) and [Bugsink](https://www.bugsink.com). Grouping, alerts, retention and who gets notified are the error service's job, not the app's.

## Turning it on

| Variable | Default | What it does |
| --- | --- | --- |
| `SENTRY_DSN` | empty | The project's DSN, copied from the project settings of the error service. Empty leaves reporting off. |
| `SENTRY_ENVIRONMENT` | `NODE_ENV` | The `environment` on every event, to tell staging from production in one project. |

Without `SENTRY_DSN`, reporting is off: the SDK is never imported on the server, never started in the page, and nothing leaves either. A value that is not a DSN (`https://<key>@<host>/<project id>`) stops the boot instead of leaving reporting silently off, and so does a legacy DSN with a secret key (`https://<key>:<secret>@...`), since the page receives the DSN.

The setting is infrastructure, set per deployment, so it has no screen: no operator of the app tunes it, it is set once per deployment like `DATABASE_URL`. The page needs no build variable: the server hands it the DSN, release and environment in `GET /api/auth/me` (`errorReporting`, null when off), and adds the DSN's origin to the CSP `connect-src` so the browser may send to it. A DSN only allows sending events, which is why Sentry-compatible services expect it in the page.

`@sentry/bun` brings the Sentry CLI (`sentry`, 20 MB, under the FSL, which is no open source license) for its bundler plugins, which this app never loads. The `overrides` of `package.json` put an empty package in its place.

The browser SDK (`@sentry/browser`, about 92 KB minified) is not in the app bundle. `build.ts` builds `src/client/lib/errorReportingSdk.ts` on its own into `dist/error-reporting-<hash>.js` and gives the app only its URL, and the page imports that file once `/api/auth/me` returns a config. Without `SENTRY_DSN` the file is never requested, and the PWA precache leaves it out so the service worker does not download it either. If the download fails (offline, or an old tab asking for the file of a deploy that is gone), reporting stays off for that page load and the app is unaffected. Bundled into the app, `@sentry/react` had added about 476 KB to every page load (767,238 bytes before reporting, 1,243,794 with it, 768,692 with the separate file).

The `release` is `<package name>@<package version>`. The release workflow stamps `package.json` with the tag before building, so each event says which version raised it. The page reports the release `build.ts` wrote into its own bundle, not the one in `/me`: after a deploy an old PWA shell can boot against the new server, and during a rolling update the HTML and `/me` can come from different containers, so `/me` names the server that answered and not the code that threw. Under `bun dev`, which does not run `build.ts`, the page uses the one in `/me`.

## What is reported

- **Requests**: every error that ends in the 500 branch of `handleApiError` (`src/api/lib/error-handler.ts`), tagged with the template of the route it matched (`path: /api/v1/tasks/:id`, `unmatched` when none did) and the method, never the path the request carried, since a path can hold a token the app stores only as a hash (`routeTemplate` in `src/api/lib/error-reporting.ts`). A thrown value that is no `Error` gets the same 500. 4xx answers, the 503 of a database briefly away and a deliberate `status(...)` are not errors and are not reported.
- **Jobs** ([`jobs.md`](jobs.md)): one event when a job turns `DEAD`, tagged `job` (its kind) and `jobId`, whatever the reason: its handler threw or answered `fail` on the last attempt, its handler vanished, or its process died on the last attempt and the reaper found it. An attempt that will be repeated is no event. An export that failed for good is reported the same way, although its job ends `DONE`, once the failure is written on it, so a cancelled one is no event. `bun jobs tick`, a process of its own, reports too and waits for the delivery before it exits.
- **What catches its own failure** and goes on: the passes that reschedule themselves (the notification dispatcher, the sweeps, the planners), an import that broke on the server (in its job, or while the person waits for the plan), an e-mail nothing sends again, the live updates' socket. One event for each failure, with a fixed name in `path` (`photos sweep`, `import_parse`, `realtime socket`). A pass that keeps failing sends one event each time it runs, which the error service groups. An e-mail the queue will try again is no event until the last attempt or a refusal for good, and a job that gives up on it ends `DONE`, so it reports for itself. What the person sees as refused (an archive, a mapping) is none, and neither is what another server answered where the screen shows it: a webhook of the bug reports, a browser's push service.
- **Not reported**: a file the storage sweeps could not delete (attachments, photos, exports, imports). The row stays, the next sweep tries again, and the log says which. The same goes for a file an import or an export could not read, which its own report lists.
- **MCP**: a tool that breaks (its answer is `internal`), tagged with `path: /api/mcp` and `tool`. A refusal is an answer.
- **The end of the process**: an error nothing caught ends the process with code 1, as it always did, and is logged and reported on the way out (`reportCrash`, tag `process: crash`), which waits at most 2 seconds for the service. Under `bun dev` (`--hot`) the process outlives the error, which is only logged (`logUncaughtUnderHot`).
- **Page**: uncaught errors and unhandled promise rejections, with the user's id once signed in. The SDK arrives after the page mounts, so the first 10 errors wait in `watchErrors` until it does, and are dropped when reporting is off or the SDK does not load. A page that breaks above `AuthProvider` never asks for `/api/auth/me`, so that one is not reported. The id of each event the page sends lands on the matching recent error, so a bug report about that error carries it ([`bug-reports.md`](bug-reports.md)).

The SDK's automatic integrations (the `Bun.serve` wrapper, console, fetch, process handlers) stay off, so one failure is one event. A `ServiceUnavailableError` or an `AccountGoneError`, which the API answers with 503 and 401, is not reported from a request, a pass that runs again or the end of the process. It is from a job that turned `DEAD` and from work marked `lost`, where nobody gets that answer.

Code that catches an unexpected error and does not rethrow it logs it with `logger.error` and calls `reportError(error, { route })` from `src/api/lib/error-reporting.ts`, with a fixed name as `route`, never a URL that carries an id or a token. One that rethrows only logs, or the same failure is two events. `tests/api/lib/reported-errors.test.ts` holds that rule. A database briefly away is left out, since the pass runs again. Work nothing runs again (an e-mail, an import) says so with `lost: true` and is reported then too. It is a no-op when reporting is off.

## What never leaves

Every event passes through `scrubErrorEvent` (`src/api/lib/error-scrub.ts`) on both sides, and the SDK's own collection switches are all off (`ERROR_DATA_COLLECTION`). On the request and the user the scrub is an allowlist: it keeps the request method, the origin of the URL and the user's id, and drops the address of the page (its path can hold a token), request headers (cookies and `Authorization` included), cookies, the body, the query string, the user's email, name and IP address, every breadcrumb, and `extra` (where the SDK copies the properties of a rejected plain object). The page sends events with `credentials: "omit"`, so a collector proxied under the app's origin never gets the session cookie. A request or user field a future SDK version starts sending is dropped until someone adds it there on purpose.

The message is kept only for `Error`, `TypeError`, `RangeError`, `ReferenceError` and the app's own classes listed in `MESSAGE_KEPT` (`src/api/lib/error-scrub.ts`), and of it only the first line up to the first colon or quote: `import failed: <what the provider answered>` is sent as `import failed: (withheld)`. A class you add is withheld until its name joins that list, which takes only a class whose text is fixed (`ApiError`, `McpToolError` and `ArchiveError`, for instance, repeat what a server, a tool or a file said, so they stay out). Any other class belongs to a library, whose message quotes its input, and is sent with its name and calls and `(message withheld)`. A class that never sets `name` goes by the name of the class. The causes and the `errors` of an `AggregateError` follow the same rules, up to 5 of them, a Prisma error keeps its code (`P2010`, or the connection's own, such as `ECONNREFUSED`), and a thrown value that is no `Error` sends its type and, in the page, where it was thrown, never its text. The SDK is given a copy of the error, never the error itself (`redactForReport`, `src/api/lib/error-copy.ts`): the text of the stack repeats the message, and the SDK takes a line of it that ends in an address for a call. The copy carries only the calls, on the server and in the page, which is why the page has its own listeners instead of the SDK's. So write `throw new Error(...)` as a fixed text, then a colon, then the detail: the detail is in the log, causes included (`errorText`, `src/api/lib/error-text.ts`). A value in the middle of the fixed text (``no seat for ${name} today``) still goes, except an e-mail address, so put it after the colon.

The addresses of this app that hold a secret in their path are the invite's (`/convite/:token`, `/api/auth/invites/:token`) and the consent's (`/api/mcp/oauth/consent/:req`). None leaves: a request goes by its registered route and a page by its origin.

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
