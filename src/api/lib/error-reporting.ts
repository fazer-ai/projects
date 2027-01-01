import { redactForReport } from "@/api/lib/error-copy";
import { ERROR_DATA_COLLECTION, scrubErrorEvent } from "@/api/lib/error-scrub";
import { errorText } from "@/api/lib/error-text";
import {
  AccountGoneError,
  isTransientDatabaseError,
  ServiceUnavailableError,
} from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import { currentRequest } from "@/api/lib/request-scope";
import config from "@/config";

// NOTE: Server half of error reporting, see docs/error-reporting.md. Off (no SENTRY_DSN), the SDK
// is never imported, so it costs nothing at boot and nothing leaves the process.
//
// What reports is the error handler (src/api/lib/error-handler.ts), whoever catches an unexpected error
// without rethrowing it (a job, a pass, an MCP tool, the socket) and the end of the process on an error
// nothing caught (reportCrash, below). Every integration that would capture on its own (the Bun.serve
// wrapper, console, fetch, the process-level handlers) stays off, so one failure is exactly one event.
// Grouping, alerting and retention belong to the error service, not to this app.

type Sdk = typeof import("@sentry/bun");
type InitOptions = Parameters<Sdk["init"]>[0];

let sdk: Sdk | null = null;

// NOTE: the types of Bun 1.5.0 leave `process.on` with one event of theirs and hide the ones of Node.
const lifecycle: NodeJS.EventEmitter = process;

const HOT = process.execArgv.includes("--hot");

// NOTE: `bun --hot` outlives an error, but it prints only the first one after each load, and the timers stop
// until the next request (measured on Bun 1.4.5). A listener keeps both going. The process is the same
// after a reload, so the listener of the load before is replaced.
export function logUncaughtUnderHot() {
  if (!HOT) return;
  const held = globalThis as { uncaughtUnderHot?: (error: unknown) => void };
  const before = held.uncaughtUnderHot;
  const log = (error: unknown) =>
    logger.error("an error nothing caught\n%s", errorText(error));
  held.uncaughtUnderHot = log;
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    if (before) lifecycle.off(event, before);
    lifecycle.on(event, log);
  }
}

export async function initErrorReporting(overrides: Partial<InitOptions> = {}) {
  const { release, environment } = config.errorReporting;
  const dsn = overrides.dsn ?? config.errorReporting.dsn;
  if (!dsn) return false;
  const Sentry = await import("@sentry/bun");
  Sentry.init({
    dsn,
    release,
    environment,
    dataCollection: ERROR_DATA_COLLECTION,
    defaultIntegrations: false,
    // NOTE: no dedupe: it drops an event identical to the previous one, so an outage failing the
    // same way on every request would show up as one failure.
    integrations: [Sentry.linkedErrorsIntegration()],
    beforeSend: (event) => scrubErrorEvent(event),
    beforeBreadcrumb: () => null,
    ...overrides,
  });
  sdk = Sentry;
  if (!HOT) {
    lifecycle.on("uncaughtException", reportCrash);
    lifecycle.on("unhandledRejection", reportCrash);
  }
  logger.info("Error reporting on (%s, %s)", release, environment);
  return true;
}

// NOTE: the template of the route a request matched (`/api/mcp/oauth/consent/:req`), never the path
// it carried: a path can hold a token the app itself stores only as a hash (Codex r7 on #639).
// Elysia's onError has no `route`, so the template is looked up in the app's own route list, the
// one with the most literal segments winning; a path no route matches reports as `unmatched`.
export function routeTemplate(
  path: string,
  method: string,
  routes: readonly { method: string; path: string }[],
): string {
  const segments = path.split("/");
  let best: { path: string; literals: number } | null = null;
  for (const route of routes) {
    if (route.method !== method && route.method !== "ALL") continue;
    const pattern = route.path.split("/");
    const wildcard = pattern.at(-1) === "*";
    if (
      wildcard
        ? segments.length < pattern.length - 1
        : segments.length !== pattern.length
    )
      continue;
    let literals = 0;
    let matches = true;
    for (let i = 0; i < pattern.length; i++) {
      const part = pattern[i] ?? "";
      if (part === "*" && i === pattern.length - 1) break;
      if (part.startsWith(":")) continue;
      if (part !== segments[i]) {
        matches = false;
        break;
      }
      literals += 1;
    }
    if (matches && (!best || literals > best.literals))
      best = { path: route.path, literals };
  }
  return best?.path ?? "unmatched";
}

// NOTE: `route` is the path as registered (`/api/x/:id`) or, for what no request started, a fixed name
// ("photos sweep"), never the address requested: a segment of it can be a token. A database briefly away is
// no defect here, since a request answers 503 and a pass runs again, and neither is a 503 or a 401 of the
// app's own. `lost` is for what nothing runs again, which is reported whatever the error. With no context it
// is the request being served, for a route that catches its own failure, and none out of one.
export function reportError(
  error: unknown,
  context:
    | { route: string; method?: string; tool?: string; lost?: boolean }
    | undefined = currentRequest(),
) {
  if (!context?.lost && (isAnswer(error) || isTransientDatabaseError(error)))
    return;
  if (!context) return report(error, {});
  const { route, method, tool } = context;
  report(error, {
    path: route || "unmatched",
    ...(method ? { method } : {}),
    ...(tool ? { tool } : {}),
  });
}

// NOTE: an answer, not a defect: `handleApiError` gives a 503 and a 401.
const isAnswer = (error: unknown) =>
  error instanceof ServiceUnavailableError || error instanceof AccountGoneError;

// NOTE: a job the queue gave up on, for good, whatever the reason: a database away through every attempt
// too, and the 503 nobody waits for, since nobody runs that job again. `error` is what its handler threw,
// or undefined for a run that ended with no error to show.
export function reportJobError(
  error: unknown,
  job: { id: bigint; kind: string },
) {
  const failed = new Error(`job ${job.kind} failed`);
  // NOTE: no calls: they would be this function's, the same for every kind, and group them as one failure.
  failed.stack = "";
  report(error instanceof Error ? error : failed, {
    job: job.kind,
    jobId: job.id.toString(),
  });
}

function report(
  error: unknown,
  tags: Record<string, string>,
  how: { uncaught?: boolean } = {},
) {
  if (!sdk) return;
  const Sentry = sdk;
  Sentry.withScope((scope) => {
    scope.setTags(tags);
    Sentry.captureException(redactForReport(error, how));
  });
}

// NOTE: an error nothing caught ends the process, as it does without these listeners: having one makes
// the runtime leave the exit to it. A second one while the first is on its way changes nothing.
let crashing = false;
async function reportCrash(error: unknown) {
  if (crashing) return;
  crashing = true;
  try {
    logger.error(
      "the process is ending on an error nothing caught\n%s",
      errorText(error),
    );
    if (!isAnswer(error))
      report(error, { process: "crash" }, { uncaught: true });
    await closeErrorReporting();
  } finally {
    process.exit(1);
  }
}

// NOTE: delivers what is queued and turns reporting back off.
export async function closeErrorReporting() {
  if (!sdk) return;
  const Sentry = sdk;
  sdk = null;
  await Sentry.close(2000);
  lifecycle.off("uncaughtException", reportCrash);
  lifecycle.off("unhandledRejection", reportCrash);
}
