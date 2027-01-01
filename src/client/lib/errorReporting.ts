import { redactForReport } from "@/api/lib/error-copy";
import { ERROR_DATA_COLLECTION, scrubErrorEvent } from "@/api/lib/error-scrub";
import { attachEventId } from "@/client/lib/recentActivity";

// NOTE: Browser half of error reporting, see docs/error-reporting.md. The server hands the DSN,
// release and environment over GET /api/auth/me (a built bundle uses its own release), so one build serves any DSN and a build without
// one sends nothing: with `errorReporting: null` the SDK is never started and the page talks to no
// origin but its own.
//
// Only uncaught errors and unhandled rejections are captured, by the listeners below and not by the SDK's
// own handlers, which would give it the error itself instead of a copy (error-copy.ts). Breadcrumbs are
// off: the console and fetch recorders would put request URLs and logged values in every event.

export interface ErrorReportingConfig {
  dsn: string;
  release: string;
  environment: string;
}

type Mechanism = { type: string; handled: boolean };
type Sdk = typeof import("@/client/lib/errorReportingSdk");

// NOTE: build.ts defines the global ERROR_REPORTING_SDK_URL as the URL of the separately built SDK
// file, so the production bundle holds only that string and the browser fetches the file on
// demand. A bare identifier rather than `process.env.*`: under `bun dev`, which does not run
// build.ts, the browser has no `process` and the read would throw (docs/frontend-env-vars.md),
// while `typeof` on an undeclared global is safe. There, and in the tests, the module is imported
// from source; in the production build the condition is a constant and that branch is dropped.
declare const ERROR_REPORTING_SDK_URL: string | undefined;

// NOTE: the release of the JavaScript running in this page, `<package name>@<package version>`,
// defined by build.ts the same way. The one in /me names the server that answered, which is not
// this bundle when an old PWA shell boots after a deploy, or when the HTML and /me reach different
// containers during a rolling update. Undefined under `bun dev` and in the tests, where /me's
// release is used.
declare const ERROR_REPORTING_RELEASE: string | undefined;
const builtRelease =
  typeof ERROR_REPORTING_RELEASE === "string" ? ERROR_REPORTING_RELEASE : null;

const loadSdk = (): Promise<Sdk> =>
  typeof ERROR_REPORTING_SDK_URL === "string"
    ? // NOTE: resolved at runtime on purpose: given a literal path, the bundler would try to
      // resolve "/error-reporting-<hash>.js" as a module and fail the build.
      import(new URL(ERROR_REPORTING_SDK_URL, location.href).href)
    : import("@/client/lib/errorReportingSdk");

let sdk: Sdk | null = null;

// NOTE: the page mounts while the SDK is still on its way, and a page that breaks on its first render is
// the error most worth reporting. So the first errors wait here, from the start of the page (frontend.tsx)
// until the SDK takes over or the answer is that reporting is off.
const EARLY_MAX = 10;
// NOTE: with who was signed in when it broke, since the account can change before the SDK arrives.
type Captured = [
  error: Error,
  original: unknown,
  mechanism: Mechanism,
  userId: string | null,
];
let early: Captured[] | null = null;
let userId: string | null = null;

// NOTE: a render or a timer that fails in a loop must not flood the service. In any minute the same error
// goes once, the errors of one place (class and calls) up to 5 times, for a loop whose message changes at
// every turn, and the page sends 20. The limit per place is what leaves room for another error meanwhile.
const MINUTE = 60_000;
const PLACE_MAX = 5;
const PAGE_MAX = 20;
// NOTE: the message as it was thrown, which the event may withhold: two defects of one place are two events.
// It stays in this list, of at most PAGE_MAX, and never goes.
let lately: { at: number; place?: string; message: string }[] = [];
const sinceLoad = () => performance.now();
let now = sinceLoad;

function withinLimit(error: Error, original: unknown): boolean {
  const at = now();
  lately = lately.filter((one) => at - one.at < MINUTE);
  const place = error.stack;
  const { message } = original instanceof Error ? original : error;
  const here = lately.filter((one) => one.place === place);
  if (
    lately.length >= PAGE_MAX ||
    here.length >= PLACE_MAX ||
    here.some((one) => one.message === message)
  )
    return false;
  lately.push({ at, place, message });
  return true;
}

const send = (Sentry: Sdk, [error, original, mechanism, whose]: Captured) =>
  Sentry.captureException(error, {
    data: { original },
    mechanism,
    captureContext: whose ? { user: { id: whose } } : undefined,
  });

const capture = (
  error: Error,
  original: unknown,
  mechanism: Mechanism = { type: "page", handled: false },
) => {
  if (!sdk && !(early && early.length < EARLY_MAX)) return;
  if (!withinLimit(error, original)) return;
  const captured: Captured = [error, original, mechanism, userId];
  if (sdk) send(sdk, captured);
  else early?.push(captured);
};
// NOTE: an event with no error is a notice of the browser or a script of another origin, which says nothing.
const onError = ({ error, filename, lineno, colno }: ErrorEvent) => {
  if (error != null)
    capture(
      redactForReport(error, {
        at: { filename, lineno, colno },
        uncaught: true,
      }),
      error,
    );
};
const onRejection = ({ reason }: PromiseRejectionEvent) =>
  capture(
    redactForReport(reason, {
      how: "a promise was rejected with a value",
      uncaught: true,
    }),
    reason,
  );

const stackTraceLimit = Error.stackTraceLimit;

// NOTE: the clock is injectable for the tests, which need a minute to pass.
export function watchErrors(clock = sinceLoad) {
  early = [];
  now = clock;
  listen();
}

function listen() {
  // NOTE: V8 keeps 10 calls, and React alone takes more than that.
  Error.stackTraceLimit = 50;
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
}

function stopWatching() {
  early = null;
  Error.stackTraceLimit = stackTraceLimit;
  window.removeEventListener("error", onError);
  window.removeEventListener("unhandledrejection", onRejection);
}

let starting = false;

export async function startErrorReporting(
  cfg: ErrorReportingConfig | null,
  // NOTE: injectable for the tests, which need a download that fails.
  load: () => Promise<Sdk> = loadSdk,
  // NOTE: injectable for the tests, which have no build.
  release: string | null = builtRelease,
) {
  if (sdk || starting) return;
  if (!cfg) {
    stopWatching();
    return;
  }
  starting = true;
  let Sentry: Sdk;
  try {
    Sentry = await load();
  } catch (error) {
    // NOTE: offline, or an old tab asking for the SDK file of a deploy that is gone (it is not
    // precached). Reporting stays off for this page load; the app itself is unaffected.
    stopWatching();
    console.warn("Error reporting unavailable: the SDK did not load", error);
    return;
  }
  Sentry.init({
    dsn: cfg.dsn,
    release: release ?? cfg.release,
    environment: cfg.environment,
    dataCollection: ERROR_DATA_COLLECTION,
    defaultIntegrations: false,
    // NOTE: no dedupe: it drops an event identical to the previous one however long ago that was. What keeps
    // a loop from flooding the service is `withinLimit`.
    integrations: [
      Sentry.linkedErrorsIntegration(),
      Sentry.httpContextIntegration(),
    ],
    // NOTE: a collector reverse-proxied under the app's own origin would otherwise get the session
    // cookie with every event: the fetch transport defaults to `credentials: "same-origin"`.
    transportOptions: { fetchOptions: { credentials: "omit" } },
    // NOTE: the event's id goes onto the recent error it was built from, so a report about that
    // error carries it and the admin can go from the report to the full event (#551).
    beforeSend: (event, hint) => {
      const scrubbed = scrubErrorEvent(event);
      if (scrubbed.event_id) {
        attachEventId(
          (hint.data as { original?: unknown } | undefined)?.original,
          scrubbed.event_id,
        );
      }
      return scrubbed;
    },
    beforeBreadcrumb: () => null,
  });
  sdk = Sentry;
  listen();
  // NOTE: what waited may have taken minutes to gather and leaves at once, so it is counted again as of now.
  lately = [];
  for (const captured of early ?? [])
    if (withinLimit(captured[0], captured[1])) send(Sentry, captured);
  early = null;
}

// NOTE: only the id, never the email or the name: the scrub would drop them anyway, this keeps
// them from being handed to the SDK at all.
export function setErrorReportingUser(id: string | null) {
  userId = id;
}

// NOTE: for the tests: delivers what is queued and turns reporting back off.
export async function stopErrorReporting() {
  const Sentry = sdk;
  sdk = null;
  stopWatching();
  starting = false;
  userId = null;
  lately = [];
  now = sinceLoad;
  await Sentry?.close(2000);
}
