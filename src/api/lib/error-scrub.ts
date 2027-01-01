// NOTE: The one filter every error event passes through before it leaves the process, on the
// server (src/api/lib/error-reporting.ts) and in the browser (src/client/lib/errorReporting.ts).
// On the request and the user it is an allowlist on purpose: a field the SDK starts sending there in a future version is dropped
// here until someone decides it is safe, instead of leaking until someone notices.
//
// What survives: the exception's class, the fixed part of its message (scrubMessage, below) and its
// calls, release, environment, tags and contexts, the request method and the origin of its URL, and the
// user id. What goes: the address of the page, which can have a token in its path, the rest of the message,
// request headers (cookies and Authorization among them), cookies, body, query string, the user's
// email, name and IP address, `extra`, and every breadcrumb (a breadcrumb records a console line or
// a request URL, either of which can carry an email or a token).
//
// Kept free of server-only imports: the browser bundle imports it too.

interface ScrubbableFrame {
  filename?: unknown;
  abs_path?: unknown;
}

interface ScrubbableEvent {
  exception?: {
    values?: {
      type?: unknown;
      value?: unknown;
      stacktrace?: { frames?: ScrubbableFrame[] };
    }[];
  };
  request?: { method?: unknown; url?: unknown } & Record<string, unknown>;
  user?: { id?: unknown } & Record<string, unknown>;
  breadcrumbs?: unknown;
  extra?: unknown;
  message?: unknown;
  logentry?: unknown;
}

export function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

const originOf = (url: string) => /^https?:\/\/[^/?#]*/i.exec(url)?.[0];
const SCRIPT = /\.[cm]?[jt]sx?$/i;

// NOTE: an error with no stack gets the page's address as the file of its one frame, so an address that is
// no script is cut to its origin.
export function scrubFile(file: string): string {
  const bare = stripQuery(file);
  const origin = originOf(bare);
  return origin && !SCRIPT.test(bare) ? origin : bare;
}

// NOTE: people's data reaches a message through the libraries: a JSON parser quotes the text it could not
// read, a database driver the row, an AI SDK the answer of the model. So the message is kept only for the
// classes the app and the runtime throw, and any other class sends its name and its calls. A class nobody
// listed is withheld, never sent: a new one of the app's joins the list here, and its messages follow the
// same rule, a fixed text and then a colon and the detail. Only a name no library uses can be listed, since
// the name is all an event has (OAuthError, of src/api/features/mcp/oauth/grant.ts, stays out for that). Out for
// their text: ApiError and McpToolError (what a server or a tool said, a title included), BugReportError,
// ArchiveError, SearchInputError and the ones that quote an address or what a person typed.
const MESSAGE_KEPT = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "AccountDeletionError",
  "AgentLimitError",
  "AheadFailedError",
  "AssemblyStoppedError",
  "AttachmentNotFoundError",
  "AttachmentRuleError",
  "AttachmentTooLargeError",
  "AttachmentsUnavailableError",
  "BucketRefusedError",
  "ExportRefusedError",
  "ExportSupersededError",
  "GoogleAccountBlockedError",
  "GoogleCodeExchangeError",
  "GoogleEmailNotAllowedError",
  "GoogleEmailNotVerifiedError",
  "GoogleIdMismatchError",
  "GoogleRegistrationDisabledError",
  "GoogleSetupTokenInvalidError",
  "GrantError",
  "IdentityProofError",
  "ImportForbiddenError",
  "ImportRefusedError",
  "JobNotFoundError",
  "LastOperatorError",
  "LastOwnerError",
  "LinkParentPendingError",
  "LinkRuleError",
  "LogoutTokenError",
  "MailDeliveryError",
  "McpServiceError",
  "MemberNotFoundError",
  "MergeNotSentError",
  "NavigationTimeoutError",
  "NotAMemberError",
  "OidcSignInError",
  "OrganizationDeletionError",
  "OrganizationForbiddenError",
  "OrganizationLimitError",
  "OrganizationSuspensionError",
  "PageLoadError",
  "PageSizeError",
  "PasskeyError",
  "PasswordBudgetExceededError",
  "ProEditionError",
  "ProjectForbiddenError",
  "ProjectNotFoundError",
  "ProjectRuleError",
  "PushChannelOffError",
  "PushEndpointRefusedError",
  "PushOptInCancelledError",
  "PushPermissionDeniedError",
  "RecurrenceRuleError",
  "ReminderRuleError",
  "RequestOrganizationError",
  "ReservationSupersededError",
  "RestoreRefusedError",
  "ReviewConflictError",
  "ReviewForbiddenError",
  "ReviewRuleError",
  "SeatLimitError",
  "ServiceUnavailableError",
  "SetupAlreadyCompleteError",
  "SnapshotRefusedError",
  "StatusRuleError",
  "StorageMovedError",
  "StorageQuotaError",
  "TaskConflictError",
  "TaskMergeError",
  "TaskNotFoundError",
  "TaskRuleError",
  "TwoFactorError",
  "WorkflowRuleError",
]);
// NOTE: what error-copy.ts writes in place of the message of a database error, whose code may be the one of
// the connection, which the driver adapter hands over as is (`ECONNREFUSED`).
const DATABASE_LABEL =
  /^(?:Prisma error [A-Z0-9_]{1,40}(?:, database error [A-Z0-9_]{1,40})?|database error [A-Z0-9_]{1,40}) \(message withheld\)$/;
const EMAIL = /[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g;
// NOTE: where the detail starts. A single quote starts it too, except an apostrophe and the engine's own
// quotes, which hold a name of the code: `(reading 'id')`, `(evaluating 'a.b')`.
// NOTE: the page's main script has this file, and Safari before 16.4 refuses a whole script over a lookbehind.
const DETAIL = /\((?:reading|evaluating) '|[:"“‘`\r\n]|(?:^|\W)'/g;
function detailStart(text: string): number {
  for (const { 0: found, index } of text.matchAll(DETAIL))
    if (!/^\([re]/.test(found)) return index + found.length - 1;
  return -1;
}
export const MESSAGE_WITHHELD = "(message withheld)";

// NOTE: the app's own messages are a fixed text, then a colon and the detail, which is what a provider
// answered or the value that was refused. So the first line goes up to the first colon or quote,
// and the rest stays in the log.
function scrubMessage(type: unknown, value: string): string {
  if (DATABASE_LABEL.test(value)) return value;
  if (typeof type !== "string" || !MESSAGE_KEPT.has(type))
    return MESSAGE_WITHHELD;
  const cut = detailStart(value);
  const kept = (cut === -1 ? value : value.slice(0, cut))
    .replace(EMAIL, "(email)")
    .trim();
  if (!kept) return MESSAGE_WITHHELD;
  return cut === -1 ? kept : `${kept}: (withheld)`;
}

export function scrubErrorEvent<E extends object>(event: E): E {
  const target = event as ScrubbableEvent;
  if (target.request) {
    const { method, url } = target.request;
    target.request = {
      ...(typeof method === "string" ? { method } : {}),
      ...(typeof url === "string" && originOf(url)
        ? { url: originOf(url) }
        : {}),
    };
  }
  // NOTE: a message of the event's own means a thrown value that is no Error: its text is that value.
  const thrownValue = target.message !== undefined;
  delete target.message;
  delete target.logentry;
  for (const value of target.exception?.values ?? []) {
    if (typeof value.value === "string")
      value.value = thrownValue
        ? MESSAGE_WITHHELD
        : scrubMessage(value.type, value.value);
    for (const frame of value.stacktrace?.frames ?? []) {
      if (typeof frame.filename === "string")
        frame.filename = scrubFile(frame.filename);
      if (typeof frame.abs_path === "string")
        frame.abs_path = scrubFile(frame.abs_path);
    }
  }
  const id = target.user?.id;
  if (typeof id === "string" || typeof id === "number") {
    // NOTE: an explicit null ip_address tells Sentry-compatible services not to fill it in from the
    // connection the event arrived on.
    target.user = { id: String(id), ip_address: null };
  } else {
    target.user = { ip_address: null };
  }
  delete target.breadcrumbs;
  // NOTE: the SDK copies a non-Error rejection's own properties here (`extra.__serialized__`), so a
  // rejected `{ email, password }` would travel whole. Nothing the app sends lives in `extra`.
  delete target.extra;
  return event;
}

// NOTE: the SDK's own collection switches, all off, passed to `init` on both sides. The scrub above
// is the guarantee; this keeps the SDK from gathering the data in the first place.
export const ERROR_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};
