import { handleApiError } from "@/api/lib/error-handler";
import {
  closeErrorReporting,
  initErrorReporting,
} from "@/api/lib/error-reporting";
import { AccountGoneError, ServiceUnavailableError } from "@/api/lib/errors";

// NOTE: Not a test of its own: tests/api/error-reporting.test.ts runs it in a child process with
// SENTRY_DSN set (or not), because the SDK keeps process-wide state once started. It sends
// errors through the API error handler (a 404, a 503, the same unexpected throw twice, a Prisma error, one
// whose causes quote people, one no route matched, an account that is gone, a thrown string) and prints what the handler answered.
const on = await initErrorReporting();

// NOTE: shaped like what Prisma throws on a bad query argument: the message quotes the query,
// user input included.
function prismaError() {
  const error = new Error(
    'Invalid `prisma.user.findMany()` invocation:\n\n  where: { email: { contains: "leak-458@example.com" } }\n\nArgument `skip` must not be Infinity.',
  );
  error.name = "PrismaClientValidationError";
  Object.assign(error, { code: "P2009" });
  return error;
}

// NOTE: the last line of the inner message is shaped as a call, right above the calls of the stack.
function quotingError() {
  let parse: unknown;
  try {
    JSON.parse("private-parsed");
  } catch (error) {
    parse = error;
  }
  const cause = new Error(
    "row refused: private-row\n  met at private-place today\n    at private-call (/private-file.ts:1:1)",
    { cause: parse },
  );
  const error = new Error(
    "import failed: private-detail\n  seen at private-spot (/private.ts:2:2)\nend",
    { cause },
  );
  // NOTE: changed after the stack was taken, as some libraries do. The runtime writes the stack on its
  // first read, so the read is part of the case.
  if (!error.stack) throw error;
  error.message = "import failed: private-detail";
  return error;
}

// NOTE: its message replaced after the stack was written.
function renamedError() {
  const error = new Error("before");
  if (!error.stack) throw error;
  error.message = "gate failed";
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
  [
    "/api/invites/private-token",
    "/api/invites/:token",
    "DELETE",
    quotingError(),
    "UNKNOWN",
  ],
  ["/api/private-path", "unmatched", "PATCH", renamedError(), "UNKNOWN"],
  ["/api/me", "/api/me", "GET", new AccountGoneError(), "UNKNOWN"],
  ["/api/value", "/api/value", "PUT", "private-value", "UNKNOWN"],
  // NOTE: Elysia takes the `code` of the error thrown, and a library may put a number there.
  [
    "/api/numbered",
    "/api/numbered",
    "HEAD",
    Object.assign(new Error("numbered: private-numbered"), { code: 13 }),
    13,
  ],
  // NOTE: an answer a handler threw, which is Elysia's to send.
  [
    "/api/gone",
    "/api/gone",
    "GET",
    new Response("gone", { status: 410 }),
    "UNKNOWN",
  ],
] as const) {
  // NOTE: null stands for the unexpected throw, built here so both come from one call site with one
  // stack, as an outage failing every request the same way would.
  const res = handleApiError({
    path,
    route: () => route,
    method,
    error: error ?? new Error("probe server boom"),
    code,
  });
  answers.push(res ? { status: res.status, body: await res.text() } : null);
}
await closeErrorReporting();
console.log(JSON.stringify({ on, answers }));
