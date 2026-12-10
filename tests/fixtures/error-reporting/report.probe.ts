import { handleApiError } from "@/api/lib/error-handler";
import {
  closeErrorReporting,
  initErrorReporting,
} from "@/api/lib/error-reporting";
import { ServiceUnavailableError } from "@/api/lib/errors";

// NOTE: Not a test of its own: tests/api/error-reporting.test.ts runs it in a child process with
// SENTRY_DSN set (or not), because the SDK keeps process-wide state once started. It sends three
// errors through the API error handler, a 404, a 503, the same unexpected throw twice and a Prisma error, and prints what the
// handler answered.
const on = await initErrorReporting();

// NOTE: shaped like what Prisma throws on a bad query argument: the message quotes the query,
// user input included.
function prismaError() {
  const error = new Error(
    'Invalid `prisma.user.findMany()` invocation:\n\n  where: { email: { contains: "leak-458@example.com" } }\n\nArgument `skip` must not be Infinity.',
  );
  error.name = "PrismaClientValidationError";
  return error;
}
const answers: ({ status: number; body: string } | null)[] = [];
// NOTE: the probe's path carries a token, as the OAuth consent path does; the report must carry the
// route's template instead (Codex r7 on #639).
for (const [path, route, method, error, code] of [
  ["/api/missing", "unmatched", "GET", new Error("nf"), "NOT_FOUND"],
  [
    "/api/me",
    "/api/me",
    "GET",
    new ServiceUnavailableError("db blip"),
    "UNKNOWN",
  ],
  ["/api/probe/TOKEN-458", "/api/probe/:token", "POST", null, "UNKNOWN"],
  ["/api/probe/TOKEN-458", "/api/probe/:token", "POST", null, "UNKNOWN"],
  ["/api/admin/users", "/api/admin/users", "GET", prismaError(), "UNKNOWN"],
] as const) {
  // NOTE: null stands for the unexpected throw, built here so both come from one call site with one
  // stack, as an outage failing every request the same way would.
  const res = handleApiError({
    path,
    method,
    route: () => route,
    error: error ?? new Error("probe server boom"),
    code,
  });
  answers.push(res ? { status: res.status, body: await res.text() } : null);
}
await closeErrorReporting();
console.log(JSON.stringify({ on, answers }));
