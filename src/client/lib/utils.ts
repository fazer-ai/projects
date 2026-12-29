import type { TFunction } from "i18next";
import { ApiError } from "@/client/lib/apiError";

type ClassValue = string | undefined | null | false | Record<string, boolean>;

/**
 * Merges class names, filtering out falsy values.
 * Supports strings and objects with boolean values.
 * @example cn("base", { "active": isActive, "disabled": isDisabled })
 */
export function cn(...classes: ClassValue[]): string {
  return classes
    .flatMap((c) => {
      if (!c) return [];
      if (typeof c === "string") return c;
      return Object.entries(c)
        .filter(([, v]) => v)
        .map(([k]) => k);
    })
    .join(" ");
}

// NOTE: every formatter below takes the active locale explicitly (pass
// `i18n.language` from `useTranslation()`), so a date never renders in a
// different language than the surrounding copy. Callers get "-" for a missing or
// unparseable value instead of "Invalid Date".
function toDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// NOTE: `timeZone`, when given, is the account's, so the day is the one an e-mail about it writes; the
// browser's otherwise.
export function formatDate(
  value: string | Date | null | undefined,
  locale: string,
  timeZone?: string,
): string {
  const date = toDate(value);
  if (!date) return "-";
  try {
    return date.toLocaleDateString(locale, { dateStyle: "medium", timeZone });
  } catch {
    return date.toLocaleDateString(locale, { dateStyle: "medium" });
  }
}

// NOTE: a calendar date (`YYYY-MM-DD`) with no zone of its own, read at noon UTC and shown in UTC, so
// no viewer's offset moves it to the day before.
export function formatPlainDate(date: string, locale: string): string {
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(locale, {
    dateStyle: "medium",
    timeZone: "UTC",
  });
}

// Absolute date + time, for the tooltip that accompanies a relative label. `timeZone`, when given, is
// the account's (`useMe().timezone`), so the time agrees with the activity feed's; the browser's
// otherwise.
export function formatDateTime(
  value: string | Date | null | undefined,
  locale: string,
  timeZone?: string,
): string {
  const date = toDate(value);
  if (!date) return "-";
  const style = { dateStyle: "medium", timeStyle: "short" } as const;
  if (!timeZone) return date.toLocaleString(locale, style);
  // NOTE: a zone saved on another device can be one this browser's time-zone data does not know, and
  // `toLocaleString` throws `RangeError` on it, in the middle of a render. The browser's own zone is
  // what these dates showed before they read the account's (Codex r3 on #1004), named, since it is not
  // the zone the reader expects (r4).
  try {
    return date.toLocaleString(locale, { ...style, timeZone });
  } catch {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return `${date.toLocaleString(locale, style)} (${local})`;
  }
}

// Largest unit whose amount the duration does not fill, walked from seconds up.
const RELATIVE_DIVISIONS: {
  amount: number;
  unit: Intl.RelativeTimeFormatUnit;
}[] = [
  { amount: 60, unit: "second" },
  { amount: 60, unit: "minute" },
  { amount: 24, unit: "hour" },
  { amount: 7, unit: "day" },
  { amount: 4.34524, unit: "week" },
  { amount: 12, unit: "month" },
  { amount: Number.POSITIVE_INFINITY, unit: "year" },
];

// "2 days ago" / "in 3 hours", in the active language. Pair it with
// formatDateTime in a <Tooltip> so the exact timestamp stays reachable.
export function formatRelativeTime(
  value: string | Date | null | undefined,
  locale: string,
  // NOTE: the clock a label that keeps itself current reads (`useNow`), so a rerender on its tick
  // and the label agree on the moment.
  now: number = Date.now(),
): string {
  const date = toDate(value);
  if (!date) return "-";
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  let duration = (date.getTime() - now) / 1000;
  for (const { amount, unit } of RELATIVE_DIVISIONS) {
    if (Math.abs(duration) < amount) {
      return formatter.format(Math.round(duration), unit);
    }
    duration /= amount;
  }
  return formatter.format(Math.round(duration), "year");
}

// True only for an absolute http(s) URL. Guard any value that did not come from
// the source file itself (an env var, an API response, user input) with this
// before putting it in an `href`, so a `javascript:` or `data:` scheme cannot
// ride in. Also the honest way to answer "is this link external?".
export function isSafeHttpUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

// Maps the HTTP status of a failed fetch to the copy a load error shows. 429 gets
// its own line because "try again" is actionable advice there and misleading
// everywhere else. `fallback` lets a caller phrase the generic case for its own
// screen ("Could not load users").
export function loadErrorMessage(
  t: TFunction,
  status?: number | null,
  fallback?: string,
): string {
  if (status === 429) {
    return t(
      "common.rateLimited",
      "Too many requests. Wait a moment and try again.",
    );
  }
  return fallback ?? t("common.loadError", "Could not load data.");
}

export function getAssetUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    throw new Error(
      `getAssetUrl received an absolute URL (${path}). Pass a bare asset path.`,
    );
  }
  return path;
}

// What a screen shows for a failed request, from its status, the `{ error }` the API wrote (if any)
// and the screen's own `fallback`. Nobody answered (0): check the connection. A 5xx: whatever the body
// says is not written for this person, in this language (production answers "Something went wrong",
// development a stack trace, a proxy its own HTML page, the session check "Service temporarily
// unavailable"), so it is never shown; before #62 an empty one surfaced as a bare "HTTP 503". A 429:
// the screen's fallback, because <GlobalApiToasts> already says "Too many requests. Wait a moment and
// try again." for every rate-limited request, and the same line twice in a row says nothing more.
// Any other 4xx: the API's own words when it wrote some (a 404, a 409, a 422 from a service).
function failureText(
  t: TFunction,
  status: number,
  serverMessage: string | null,
  fallback: string,
  unreadable = false,
): string {
  // NOTE: an answer that arrived and could not be read is the server's fault, whatever its status
  // says (#124); "check your connection" is for a request nobody answered.
  if (unreadable) {
    return t(
      "common.serverError",
      "Something went wrong on the server. Try again in a few moments.",
    );
  }
  if (status === 0) {
    return t(
      "common.networkError",
      "Could not reach the server. Check your connection and try again.",
    );
  }
  if (status === 502 || status === 503 || status === 504) {
    return t(
      "common.serverUnavailable",
      "The server is unavailable right now. Try again in a few moments.",
    );
  }
  if (status >= 500) {
    return t(
      "common.serverError",
      "Something went wrong on the server. Try again in a few moments.",
    );
  }
  if (status === 429) return fallback;
  return serverMessage ?? fallback;
}

// NOTE: fazer-ai/projects#1417. The texts of `failureText` that say what happened and what to do about
// it, in the two parts a toast shows them (the message and its description). A field shows the same
// text in one line, so the split is the toast's, by the text it was given. Any other text is a message
// alone.
export function failureParts(
  t: TFunction,
  text: string,
): { message: string; description?: string } {
  switch (text) {
    case t(
      "common.serverError",
      "Something went wrong on the server. Try again in a few moments.",
    ):
      return {
        message: t(
          "common.serverErrorToast",
          "Something went wrong on the server.",
        ),
        description: t(
          "common.serverErrorToastHint",
          "Try again in a few moments.",
        ),
      };
    case t(
      "common.serverUnavailable",
      "The server is unavailable right now. Try again in a few moments.",
    ):
      return {
        message: t(
          "common.serverUnavailableToast",
          "The server is unavailable right now.",
        ),
        description: t(
          "common.serverUnavailableToastHint",
          "Try again in a few moments.",
        ),
      };
    case t(
      "common.networkError",
      "Could not reach the server. Check your connection and try again.",
    ):
      return {
        message: t("common.networkErrorToast", "Could not reach the server."),
        description: t(
          "common.networkErrorToastHint",
          "Check your connection and try again.",
        ),
      };
    default:
      return { message: text };
  }
}

// The message for a caught error. A `SyntaxError` is Eden failing to parse a JSON body that did
// arrive (#124), so it reads as the server's fault. Anything else that is not an `ApiError` (a bug)
// gets `fallback`: its message is English written for a developer.
export function errorMessage(
  t: TFunction,
  error: unknown,
  fallback: string,
): string {
  if (error instanceof SyntaxError)
    return failureText(t, 0, null, fallback, true);
  if (!(error instanceof ApiError)) return fallback;
  return failureText(
    t,
    error.status,
    error.serverMessage,
    fallback,
    error.unreadable,
  );
}

// The same for a raw Eden `{ error }`, for a screen that reads it directly instead of through
// `unwrap`. Eden reports a request nobody answered as a 503 whose value is the fetch's `TypeError`.
// A body with no `error` string (a proxy's page, Elysia's own validation report from before
// fazer-ai/projects#321) is not written for a person, so it gets `fallback`.
export function apiErrorMessage(
  t: TFunction,
  error: { status?: unknown; value?: unknown } | null | undefined,
  fallback: string,
): string {
  if (!error) return fallback;
  const status =
    error.value instanceof Error || typeof error.status !== "number"
      ? 0
      : error.status;
  return failureText(t, status, serverErrorString(error.value), fallback);
}

// NOTE: The API's `{ error }` string out of a body, or null when it has none to offer. Only this
// module and `unwrap` pick it out (error-message-fence): a screen shows it through `failureText`, and
// `appFetch` hands it to an `ApiError` through here.
export function serverErrorString(body: unknown): string | null {
  const value = body as { error?: unknown } | null | undefined;
  return typeof value?.error === "string" && value.error !== ""
    ? value.error
    : null;
}

// NOTE: `crypto.randomUUID` requires a secure context (HTTPS or localhost) and is simply absent
// otherwise, e.g. a dev server reached over plain HTTP by its LAN IP. Calling it there throws
// synchronously, not a rejected promise, so a caller that reaches it from inside a submit handler
// (an Idempotency-Key, same as Toast's own id below) has that throw escape past its own try/catch
// if the call sits outside it, and past any error boundary either way: boundaries do not catch
// errors thrown from event handlers. The fallback trades cryptographic unpredictability for
// uniqueness, which is all an id or an idempotency key needs.
export function generateId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return Math.random().toString(36).slice(2);
}

// NOTE: `run` in the browser's next idle moment (or on the next task where there is no idle callback),
// for work that must not land in the render that follows a click. Answers the cancel.
export function whenIdle(run: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(run, { timeout: 200 });
    return () => window.cancelIdleCallback(handle);
  }
  const timer = setTimeout(run, 0);
  return () => clearTimeout(timer);
}
