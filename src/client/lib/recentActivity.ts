import {
  BUG_REPORT_HTTP_METHODS,
  BUG_REPORT_LIMITS,
} from "@/api/features/bug-reports/bug-reports.limits";
import { API_ROUTE_PATTERNS } from "@/client/lib/apiRoutes.generated";
import { apiRoutePatternIn } from "@/client/lib/routePattern";
import { redactInviteTokens } from "@/shared/invites";

// NOTE: what the bug report panel offers as recent errors (#506, #550, docs/bug-reports.md): the last
// unhandled exceptions of this tab and the last API requests that failed. Kept in memory only, for
// this tab, in buffers of fixed size; nothing here is sent anywhere until a person opens the panel,
// sees each item and leaves it checked. Nothing a person typed is meant to reach it, so it keeps as
// little as names the failure:
// - a request: its method, the PATTERN of the API route (never the path, which can carry an id, nor
//   the query string), the status or how it failed without one, the `x-request-id` the server logged
//   it under, and the time;
// - an exception: its message and the first lines of its stack, with what looks like an email or a
//   token replaced, the message cut short and the query of every URL in the stack dropped, and the
//   time.
// Neither is recorded while the panel is open, so the panel's own failures never land in a report.

export type RequestFailure = "no_response" | "timeout";
export type HttpMethod = (typeof BUG_REPORT_HTTP_METHODS)[number];

function isHttpMethod(method: string): method is HttpMethod {
  return (BUG_REPORT_HTTP_METHODS as readonly string[]).includes(method);
}

export interface RecentError {
  message: string;
  stack: string[];
  at: string;
  // NOTE: the id of the event the error reporting SDK sent for this error (#551), set once the SDK
  // hands the event over (see `attachEventId`); absent with error reporting off.
  eventId?: string;
}

export interface RecentRequest {
  method: HttpMethod;
  route: string;
  // NOTE: null when no response came back; `failure` then says why.
  status: number | null;
  failure?: RequestFailure;
  id?: string;
  at: string;
}

export const RECENT_ERRORS_MAX = 5;
export const RECENT_REQUESTS_MAX = 10;
export const ERROR_MESSAGE_MAX = 300;
export const ERROR_STACK_LINES_MAX = BUG_REPORT_LIMITS.errorStackLinesMax;
export const ERROR_STACK_LINE_MAX = 300;
export const REDACTED = "[removido]";
const SCAN_MAX = 2000;

let errors: RecentError[] = [];
let requests: RecentRequest[] = [];
let paused = false;
// NOTE: the item recorded for each thrown object, so an event id that arrives later (the SDK's
// `beforeSend`) and an error boundary that asks which item its error became (#551) find it.
let itemByReason = new WeakMap<object, RecentError>();
// NOTE: an event id that arrived before its error was recorded: the SDK's own handler can run
// first (a listener on the window's error event added before ours, or `window.onerror` in SDKs
// before 11.28, and with no async processor the SDK reaches `beforeSend` in the same call).
let eventIdByReason = new WeakMap<object, string>();

// NOTE: what was just recorded, for the suggestion to report it (reportSuggestion.ts, #551): an
// uncaught exception with the file the browser says it came from, or a failed request with its
// method and status. Nothing is emitted while paused, since nothing is recorded then.
export type RecordedFailure =
  | {
      kind: "exception";
      error: RecentError;
      reason: unknown;
      message: string;
      filename?: string;
      // NOTE: the first frame as the browser wrote it, before the scrub, only to judge where the
      // exception came from (a hostname label can look like a token and be redacted in the stored
      // stack). Kept in memory for that judgement and never stored or sent.
      topFrame?: string;
    }
  | { kind: "request"; request: RecentRequest };

const failureListeners = new Set<(failure: RecordedFailure) => void>();

export function onRecordedFailure(
  listener: (failure: RecordedFailure) => void,
): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

function emitFailure(failure: RecordedFailure) {
  for (const listener of failureListeners) listener(failure);
}

function push<T>(list: T[], item: T, max: number): T[] {
  return [...list, item].slice(-max);
}

// NOTE: set by the bug report provider while its panel is open.
export function pauseRecentActivity(value: boolean) {
  paused = value;
}

const EMAIL = /[^\s@<>()[\]"',;:]+@[^\s@<>()[\]"',;:]+\.[A-Za-z]{2,}/g;
// NOTE: 20 or more characters of the base64url or hex alphabets (and base64's `+` and `=`) with at
// least one digit and one letter: a token, a key or a hash. The digit keeps a long camelCase function
// name in a stack; leaving `/` out keeps a URL's path, which a stack line needs, apart from a token.
const TOKEN = /[A-Za-z0-9+_=-]{20,}/g;
// NOTE: a JWT goes whole (#556): its header always opens with `eyJ` (base64url of `{"`), and its
// payload and signature can each be shorter than the TOKEN rule's 20 characters.
const JWT = /\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){1,2}/g;

// NOTE: the characters a single match of the rules above can run through; anything else ends one.
const PARTIAL_TAIL = /[^\s<>()[\]"',;:]*$/;
const RUN_FROM = /[^\s<>()[\]"',;:]*/y;

// NOTE: whether a run of those characters could hold something the rules catch: an "@" (an email),
// "eyJ" (a JWT), or a digit beside a letter (a token). Each test is one linear pass.
function couldBeSensitive(fragment: string): boolean {
  return (
    /@|eyJ/.test(fragment) || (/\d/.test(fragment) && /[A-Za-z]/.test(fragment))
  );
}

// NOTE: the scrubbers backtrack over what they are given, so a long text is cut at SCAN_MAX before
// them (#556). The cut can split a value the rules would have caught whole ("bob@examp", or a local
// part whose "@" lies past the cut), and an earlier redaction can then pull that head inside the
// final `max`. So the run the cut splits is read whole, past the cut, and goes as REDACTED when it
// could hold such a value.
function scrubBounded(
  text: string,
  max: number,
  prepare: (text: string) => string = (t) => t,
): string {
  const cut = text.slice(0, SCAN_MAX);
  const tail =
    cut.length < text.length ? (PARTIAL_TAIL.exec(cut)?.[0] ?? "") : "";
  RUN_FROM.lastIndex = cut.length - tail.length;
  const run = tail ? (RUN_FROM.exec(text)?.[0] ?? tail) : "";
  if (!couldBeSensitive(run)) return scrubText(prepare(cut)).slice(0, max);
  return (
    scrubText(prepare(cut.slice(0, cut.length - tail.length))) + REDACTED
  ).slice(0, max);
}

// NOTE: Codex r7 on #1015. An invite's link anywhere in the text (a message, a stack frame) loses its
// token first, by the same rule the server's logs use: a token need not hold a digit, so the generic
// rule below would keep it.
export function scrubText(text: string): string {
  return redactInviteTokens(text)
    .replace(EMAIL, REDACTED)
    .replace(JWT, REDACTED)
    .replace(TOKEN, (match) =>
      /\d/.test(match) && /[A-Za-z]/.test(match) ? REDACTED : match,
    );
}

// NOTE: the query (and fragment) of each URL in a stack line, whole, keeping the `:line:column` that
// ends the frame. A query can hold colons (a URL in a parameter), so the cut runs up to the LAST
// coordinates before the frame ends (")", a space or the end of the line), not to the first colon;
// a URL with no coordinates loses everything from the "?" to where the frame ends.
const QUERY_BEFORE_COORDINATES = /[?#][^\s)]*?(?=(?::\d+){1,2}(?:\)|\s|$))/g;
const QUERY_TO_FRAME_END = /[?#][^\s)]*/g;

function dropQueries(line: string): string {
  return line
    .replace(QUERY_BEFORE_COORDINATES, "")
    .replace(QUERY_TO_FRAME_END, "");
}

// NOTE: only the frame lines (V8's "    at f (url:1:2)", Firefox's and Safari's "f@url:1:2"); the
// first line of a V8 stack repeats the message, which is already kept on its own.
export function stackLines(stack: string | undefined): string[] {
  if (!stack) return [];
  return (
    stack
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("at ") || /@\S+:\d+/.test(line))
      .slice(0, ERROR_STACK_LINES_MAX)
      // NOTE: a frame is short; the first cut only bounds the work of the query match on a line
      // that is not one (a huge data URL), and comes after the frame filter so it never splits one in two.
      .map((line) => scrubBounded(line, ERROR_STACK_LINE_MAX, dropQueries))
  );
}

function describeReason(reason: unknown): { message: string; stack?: string } {
  if (reason instanceof Error) {
    // NOTE: the kind says as much as the text ("TypeError: x is undefined"); a plain Error adds none.
    const kind = reason.name && reason.name !== "Error" ? reason.name : "";
    const message =
      kind && reason.message
        ? `${kind}: ${reason.message}`
        : reason.message || kind || "Error";
    return { message, stack: reason.stack };
  }
  if (typeof reason === "string") return { message: reason };
  return { message: "Unhandled promise rejection" };
}

export function recordException(
  reason: unknown,
  { message, now = new Date() }: { message?: string; now?: Date } = {},
): RecentError | null {
  if (paused) return null;
  const described = describeReason(reason);
  const text = scrubBounded(
    (message ?? described.message).trim(),
    ERROR_MESSAGE_MAX,
  );
  if (!text) return null;
  const item: RecentError = {
    message: text,
    stack: stackLines(described.stack),
    at: now.toISOString(),
  };
  if (typeof reason === "object" && reason !== null) {
    itemByReason.set(reason, item);
    const eventId = eventIdByReason.get(reason);
    if (eventId) item.eventId = eventId;
  }
  errors = push(errors, item, RECENT_ERRORS_MAX);
  return item;
}

// NOTE: the item a thrown object was recorded as, while it is still among the recent errors.
export function recentErrorFor(reason: unknown): RecentError | null {
  if (typeof reason !== "object" || reason === null) return null;
  const item = itemByReason.get(reason);
  return item && errors.includes(item) ? item : null;
}

// NOTE: called from the SDK's `beforeSend` (errorReporting.ts) with the exception the event was
// built from. The id is written onto the item in place: an item is this module's own object, and a
// panel opened since reads the same object. Before the item exists, it waits for it.
export function attachEventId(reason: unknown, eventId: string) {
  if (typeof reason !== "object" || reason === null || !eventId) return;
  const item = itemByReason.get(reason);
  if (item) item.eventId = eventId;
  else eventIdByReason.set(reason, eventId);
}

// NOTE: the panel's own calls (the preview and the send, both a POST to the collection) are left
// out: a failed preview would otherwise list itself. The rest of the family is the app's like any
// other route, so a 404 on the reports screen is kept (#556).
function isOwnCall(target: { method: HttpMethod; pathname: string }): boolean {
  return (
    target.method === "POST" &&
    target.pathname.replace(/\/$/, "") === "/api/v1/bug-reports"
  );
}

function requestTarget(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): { method: HttpMethod; pathname: string } | null {
  try {
    const url =
      input instanceof Request
        ? input.url
        : input instanceof URL
          ? input.href
          : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    if (!isHttpMethod(method)) return null;
    return {
      method,
      pathname: new URL(url, window.location.href).pathname,
    };
  } catch {
    return null;
  }
}

function recordRequest(
  target: { method: HttpMethod; pathname: string },
  outcome: { status: number; id?: string } | { failure: RequestFailure },
  now: Date,
) {
  if (paused || isOwnCall(target)) return;
  const item: RecentRequest = {
    method: target.method,
    route: apiRoutePatternIn(API_ROUTE_PATTERNS, target.pathname),
    ...("status" in outcome
      ? {
          status: outcome.status,
          ...(outcome.id ? { id: outcome.id } : {}),
        }
      : { status: null, failure: outcome.failure }),
    at: now.toISOString(),
  };
  requests = push(requests, item, RECENT_REQUESTS_MAX);
  emitFailure({ kind: "request", request: item });
}

// NOTE: wraps the API client's fetcher (api.ts): a response that is not ok is recorded with its
// status, a request that got none with why. A request the app cancelled itself (AbortError) is no
// failure and is left out; a timeout (TimeoutError, from AbortSignal.timeout) is one.
// NOTE: Codex r5 on #1015. Advanced by `clearRecentActivity` (another account signed in): a request
// started before it that fails after it was the previous person's, and is not recorded.
let activityGeneration = 0;

export function recordingFetch(inner: typeof fetch): typeof fetch {
  return Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const target = requestTarget(args[0], args[1]);
      const startedIn = activityGeneration;
      try {
        const response = await inner(...args);
        if (!response.ok && target && startedIn === activityGeneration) {
          recordRequest(
            target,
            {
              status: response.status,
              id: response.headers.get("x-request-id") ?? undefined,
            },
            new Date(),
          );
        }
        return response;
      } catch (error) {
        const aborted =
          error instanceof DOMException && error.name === "AbortError";
        if (target && !aborted && startedIn === activityGeneration) {
          const timeout =
            error instanceof DOMException && error.name === "TimeoutError";
          recordRequest(
            target,
            { failure: timeout ? "timeout" : "no_response" },
            new Date(),
          );
        }
        throw error;
      }
    },
    { preconnect: inner.preconnect },
  );
}

function rawTopFrame(reason: unknown): string | undefined {
  if (!(reason instanceof Error) || !reason.stack) return undefined;
  return reason.stack
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("at ") || /@\S+:\d+/.test(line));
}

export function recentErrors(): RecentError[] {
  return errors;
}

export function recentRequests(): RecentRequest[] {
  return requests;
}

export function clearRecentActivity() {
  activityGeneration += 1;
  errors = [];
  requests = [];
  itemByReason = new WeakMap();
  eventIdByReason = new WeakMap();
}

let installed = false;

// NOTE: called once at boot (frontend.tsx). An error React's root reports as uncaught reaches the
// window's error event too; what an error boundary catches comes through `onCaughtError`.
export function installRecentErrorCapture() {
  if (installed) return;
  installed = true;
  window.addEventListener("error", (event) => {
    const item = recordException(event.error, {
      message: event.error instanceof Error ? undefined : event.message,
    });
    if (item) {
      emitFailure({
        kind: "exception",
        error: item,
        reason: event.error,
        message: event.message,
        filename: event.filename || undefined,
        topFrame: rawTopFrame(event.error),
      });
    }
  });
  window.addEventListener("unhandledrejection", (event) => {
    const item = recordException(event.reason);
    if (item) {
      emitFailure({
        kind: "exception",
        error: item,
        reason: event.reason,
        message: item.message,
        topFrame: rawTopFrame(event.reason),
      });
    }
  });
}
