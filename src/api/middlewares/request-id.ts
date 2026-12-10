import { randomUUID } from "node:crypto";
import Elysia from "elysia";
import { BUG_REPORT_LIMITS } from "@/api/features/bug-reports/bug-reports.limits";

// NOTE: fazer-ai/projects#654 (Codex r1 on #1015). Every response carries `x-request-id`, and the
// access line logs it, so the id a bug report lists for a failed request (the browser reads it off
// the response) leads the operator to that request in the server log. An id a proxy in front already
// set is kept when it is a plain token, so the proxy's log and this one agree. Anything else (longer
// than a report's request id may be, or with characters a log line should not carry) is replaced by
// a random one, so the response, the log and a report always carry the same id. Nothing about the
// caller is in it.
export const REQUEST_ID_HEADER = "x-request-id";
const PROXY_ID = new RegExp(
  `^[A-Za-z0-9._:-]{8,${BUG_REPORT_LIMITS.requestIdMax}}$`,
);

export function requestIdOf(request: Request): string {
  const given = request.headers.get(REQUEST_ID_HEADER);
  return given && PROXY_ID.test(given) ? given : randomUUID();
}

export const requestIdMiddleware = new Elysia({
  name: "request-id",
}).onRequest(({ request, set }) => {
  set.headers[REQUEST_ID_HEADER] = requestIdOf(request);
});
