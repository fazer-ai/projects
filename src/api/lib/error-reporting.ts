import { ERROR_DATA_COLLECTION, scrubErrorEvent } from "@/api/lib/error-scrub";
import logger from "@/api/lib/logger";
import config from "@/config";

// NOTE: Server half of error reporting, see docs/error-reporting.md. Off (no SENTRY_DSN), the SDK
// is never imported, so it costs nothing at boot and nothing leaves the process.
//
// Only the error handler reports (src/api/lib/error-handler.ts): every integration that would
// capture on its own (the Bun.serve wrapper, console, fetch, the process-level handlers) stays off,
// so one failing request is exactly one event. Grouping, alerting and retention belong to the
// error service, not to this template.

type Sdk = typeof import("@sentry/bun");
type InitOptions = Parameters<Sdk["init"]>[0];

let sdk: Sdk | null = null;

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
  logger.info("Error reporting on (%s, %s)", release, environment);
  return true;
}

// NOTE: a Prisma error's message quotes the query it failed on, arguments included: a search for
// an email puts that email in the message, and the scrub never reads messages
// (docs/error-reporting.md). The event keeps the class, the Prisma error code and the stack, and
// drops the message and its cause chain.
const PRISMA_ERROR = /^PrismaClient\w*Error$/;

export function redactForReport(error: unknown): unknown {
  if (!(error instanceof Error) || !PRISMA_ERROR.test(error.name)) return error;
  const code = (error as { code?: unknown }).code;
  const label =
    typeof code === "string" ? `Prisma error ${code}` : "Prisma error";
  const safe = new Error(label);
  safe.name = error.name;
  const frames = (error.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at /.test(line));
  safe.stack = [`${error.name}: ${label}`, ...frames].join("\n");
  return safe;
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

export function reportError(
  error: unknown,
  context: { path: string; method?: string },
) {
  if (!sdk) return;
  const Sentry = sdk;
  Sentry.withScope((scope) => {
    scope.setTag("path", context.path);
    if (context.method) scope.setTag("method", context.method);
    Sentry.captureException(redactForReport(error));
  });
}

// NOTE: for the tests: delivers what is queued and turns reporting back off.
export async function closeErrorReporting() {
  if (!sdk) return;
  const Sentry = sdk;
  sdk = null;
  await Sentry.close(2000);
}
