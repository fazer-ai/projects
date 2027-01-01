// NOTE: Thrown by `getAuthUser` when the session-verification DB lookup fails for a
// transient reason (the connection pool reconnecting during a `bun dev --hot` reload, a
// brief outage). The app `onError` maps it to 503 so the client retries instead of
// treating it as a logout: a null user from a swallowed DB error is indistinguishable
// from a real "no session" and would bounce the user to /login on every server blip.
// NOTE: docs/editions.md, section 6. What a Free stub throws where a route both editions serve
// reaches a branch only the Pro has (inviting a read-only guest, say). `handleApiError` answers 403
// with the translated "available in the Pro edition", and the MCP answers `pro_edition`. Only for that
// narrow case: a route that is Pro as a whole is stripped from the Free and answers 404 there.
export class ProEditionError extends Error {
  readonly statusCode = 403;
  constructor(message = "Available in the Pro edition") {
    super(message);
    this.name = "ProEditionError";
  }
}

export class ServiceUnavailableError extends Error {
  readonly statusCode = 503;
  constructor(message = "Service temporarily unavailable") {
    super(message);
    this.name = "ServiceUnavailableError";
  }
}

// NOTE: Prisma's own codes for "the database did not answer in time or is not there": can't reach
// (P1001), timed out reaching (P1002), operation timed out (P1008), connection closed (P1017) and pool
// timeout (P2024).
const TRANSIENT_PRISMA_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
]);

// NOTE: The PrismaClientInitializationError codes that mean the database was not reachable:
// can't reach (P1001), timed out reaching (P1002), connection closed (P1017).
const CONNECTIVITY_INIT_CODES = new Set(["P1001", "P1002", "P1017"]);

// NOTE: P2028 is Prisma's generic transaction API error: a transaction already closed, an expired
// one, an unknown id, all bugs of ours that must stay a 500. Only the one that could not START in
// time is the database being briefly unavailable (the pool held busy past `maxWait`), and nothing but
// its message tells it apart (measured on Prisma 7.10: `meta` is empty for it, and carries the model
// for the others).
const TRANSACTION_START_TIMEOUT =
  "Transaction API error: Unable to start a transaction in the given time";

// NOTE: The kinds @prisma/adapter-pg gives a socket failure, which carry no SQLSTATE: ECONNREFUSED
// and ENOTFOUND are DatabaseNotReachable, ECONNRESET is ConnectionClosed, ETIMEDOUT is SocketTimeout
// (`mapSocketError` in the adapter). A raw query whose socket was reset arrives as P2010 with
// `{ kind: "ConnectionClosed" }` as its cause (measured). TooManyConnections is 53300, which also
// carries its SQLSTATE.
const TRANSIENT_ADAPTER_KINDS = new Set([
  "DatabaseNotReachable",
  "ConnectionClosed",
  "SocketTimeout",
  "TooManyConnections",
]);

// NOTE: What the socket reports when Postgres is not there. Through @prisma/adapter-pg a refused
// connection arrives with the code as is (`ECONNREFUSED` on the Prisma error, and on each member of
// an AggregateError from `$transaction`), measured on Prisma 7.10.
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

// NOTE: SQLSTATEs a driver adapter error carries in `meta.driverAdapterError.cause` (P2010 from a
// raw query, P2039 from a model query, both measured): class 08 is a connection exception, 57P01 to
// 57P03 are a terminated backend (a restart, a failover, `pg_terminate_backend`) or a server still
// starting, 53300 is too many connections, 57014 is a statement cancelled by its timeout, and 55P03
// is a lock wait cut by `lock_timeout`, which every interactive transaction sets below its own
// timeout (`lockTimeoutFor` in `src/api/lib/prisma.ts`, fazer-ai/projects#769): another session held
// the row past the budget, and the transaction rolled back with nothing written. A
// deadlock or a serialization failure is deliberately NOT here: the database answered, the request
// lost a race, and that is the domain's to report.
const TRANSIENT_SQLSTATES = new Set([
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "57014",
  "55P03",
]);

// NOTE: pg raises these as plain Errors with no code: a connection lost inside an interactive
// transaction ("not queryable", measured), a socket closed mid-query, and a pool that could not
// hand out a connection in time.
const TRANSIENT_MESSAGES = [
  "Connection terminated",
  "Client has encountered a connection error and is not queryable",
  "timeout exceeded when trying to connect",
];

function stringField(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

function isTransientSqlState(state: string | undefined): boolean {
  return (
    state !== undefined &&
    (state.startsWith("08") || TRANSIENT_SQLSTATES.has(state))
  );
}

function isTransientAdapterCause(cause: unknown): boolean {
  return (
    isTransientSqlState(stringField(cause, "originalCode")) ||
    isTransientSqlState(stringField(cause, "code")) ||
    TRANSIENT_ADAPTER_KINDS.has(stringField(cause, "kind") ?? "")
  );
}

// NOTE: One reading of "the database is briefly unreachable, retry" for both transports (REST's
// `handleApiError` answers 503, MCP's call answers `unavailable`), so the same failure never gets a
// retryable answer on one and a 500 on the other (fazer-ai/projects#38). It reads the shapes Prisma
// 7 and pg actually produce, following `cause`, an AggregateError's members and the driver adapter's
// cause, and it errs towards NOT transient: anything unrecognized stays a 500, whose details are
// logged, rather than telling a client to retry a bug.
export function isTransientDatabaseError(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== "object" || error === null) return false;
  if (error instanceof ServiceUnavailableError) return true;
  const name = stringField(error, "name");
  // NOTE: Prisma 7 with a driver adapter raises PrismaClientInitializationError for a broken client
  // (the WASM query compiler missing, no adapter, an adapter for another provider), which retrying
  // cannot fix; connectivity reaches us as the known errors below (measured: a refused connection
  // does not surface at `$connect()` with the adapter). So the class counts only when its
  // `errorCode` is one of the connectivity codes.
  if (name === "PrismaClientInitializationError")
    return CONNECTIVITY_INIT_CODES.has(stringField(error, "errorCode") ?? "");
  const code = stringField(error, "code");
  if (
    code &&
    (TRANSIENT_PRISMA_CODES.has(code) || TRANSIENT_NETWORK_CODES.has(code))
  )
    return true;
  const meta = (
    error as { meta?: { driverAdapterError?: { cause?: unknown } } }
  ).meta;
  const adapterCause = meta?.driverAdapterError?.cause;
  if (isTransientAdapterCause(adapterCause)) return true;
  const message = stringField(error, "message");
  if (code === "P2028") return !!message?.includes(TRANSACTION_START_TIMEOUT);
  if (message && TRANSIENT_MESSAGES.some((known) => message.includes(known)))
    return true;
  if (error instanceof AggregateError)
    return error.errors.some((inner) =>
      isTransientDatabaseError(inner, depth + 1),
    );
  return isTransientDatabaseError(
    (error as { cause?: unknown }).cause,
    depth + 1,
  );
}

// NOTE: fazer-ai/projects#900. The database that went away at the COMMIT itself. Prisma rethrows that one
// as the adapter's bare error, with no code and the detail only in `cause`. It is not in
// `isTransientDatabaseError` because the commit may have landed: a request must not be told to send
// its write again. For a job that reads where it stopped and goes on from there.
export function isCommitCutShort(error: unknown): boolean {
  return (
    stringField(error, "name") === "DriverAdapterError" &&
    isTransientAdapterCause((error as { cause?: unknown }).cause)
  );
}

// NOTE: fazer-ai/projects#900. A race lost to another transaction, a deadlock (40P01) or a serialization
// failure (40001), rolled back with nothing written: for a job that runs again, never an answer to a
// request (see `TRANSIENT_SQLSTATES`). The three shapes measured on Prisma 7.10: P2034 from a model
// query, P2010 with the adapter's cause from a raw one, and the adapter's error itself at a commit.
export function isWriteConflictError(error: unknown): boolean {
  if (stringField(error, "code") === "P2034") return true;
  const { meta, cause } = (error ?? {}) as {
    meta?: { driverAdapterError?: { cause?: unknown } };
    cause?: unknown;
  };
  return [meta?.driverAdapterError?.cause, cause].some(
    (inner) => stringField(inner, "kind") === "TransactionWriteConflict",
  );
}

// NOTE: fazer-ai/projects#723. The database's own refusal of a row that names something in another
// organization (docs/organizations.md, section 3.2): a composite key or the organization's foreign
// key (a constraint over `org_id`), or `assert_entity_org`/`assert_row_org` (the triggers' message).
// Prisma reports it in three shapes: P2003 with the constraint in `meta`, P2010 (a raw query) with
// the SQLSTATE in `meta.code` and the constraint only in `meta.message`, and the driver adapter's
// error with `originalCode`/`originalMessage`. The application's own checks refuse first, by the
// same visibility every lookup uses; this is the second line, and it answers as the reference to
// nothing it is, never a 500, and never with the database's text, which names the organization.
const CROSS_ORG_TRIGGER = / is in organization /;
const ORG_CONSTRAINT = /\borg_id\b|_org_id_/;

function refusesAcrossOrganizations(state: string | undefined, text: string) {
  if (CROSS_ORG_TRIGGER.test(text)) return true;
  return state === "23503" && ORG_CONSTRAINT.test(text);
}

export function isCrossOrganizationRefusal(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== "object" || error === null) return false;
  const code = stringField(error, "code");
  const meta = (error as { meta?: Record<string, unknown> }).meta;
  if (code === "P2003") {
    const constraint =
      stringField(meta, "constraint") ??
      stringField(meta, "field_name") ??
      stringField(error, "message") ??
      "";
    if (ORG_CONSTRAINT.test(constraint)) return true;
  }
  const cause = (meta?.driverAdapterError as { cause?: unknown } | undefined)
    ?.cause;
  const shapes: Array<[string | undefined, string | undefined]> = [
    [stringField(meta, "code"), stringField(meta, "message")],
    [stringField(cause, "originalCode"), stringField(cause, "originalMessage")],
    [stringField(error, "originalCode"), stringField(error, "originalMessage")],
    [code, stringField(error, "message")],
  ];
  for (const [state, text] of shapes) {
    if (text && refusesAcrossOrganizations(state, text)) return true;
  }
  return isCrossOrganizationRefusal(
    (error as { cause?: unknown }).cause,
    depth + 1,
  );
}

// NOTE: fazer-ai/projects#649 (docs/organizations.md, section 2.4).
export type RequestOrganizationCode =
  | "organization_mismatch"
  | "organization_not_found"
  | "organization_required"
  | "organization_moved"
  | "page_outdated"
  // NOTE: fazer-ai/projects#887 (section 8.5). The instance operator suspended the organization: a
  // 403 to every credential of it, a session, a key or an OAuth token alike.
  | "organization_suspended";

// NOTE: answered by `handleApiError` with its status: 400 for a header and a parameter that name
// different organizations, 404 for one the person is not in (whether it exists is nobody else's
// business), 409 for a tab from before the slug routes whose person is not in organization 1, and
// 409 for a page whose slug names another organization by now or that names no organization beside
// its slug, a page from before the pin (fazer-ai/projects#851). 403 for a suspended organization
// (fazer-ai/projects#887).
export class RequestOrganizationError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: RequestOrganizationCode,
    // NOTE: fazer-ai/projects#887. The organization refused, when the refusal names one (a suspension),
    // so the page acts only on its own organization's (Codex r1 on #895).
    readonly orgId?: bigint,
  ) {
    super(code);
    this.name = "RequestOrganizationError";
  }
}

// NOTE: fazer-ai/projects#1654. The person of the request was erased between its authentication and its
// write: answered like a session nobody is behind.
export class AccountGoneError extends Error {
  constructor() {
    super("the account no longer exists");
    this.name = "AccountGoneError";
  }
}

export class InviteNotFoundError extends Error {
  constructor() {
    super("invite not found");
    this.name = "InviteNotFoundError";
  }
}

// NOTE: fazer-ai/projects#1685. The session asking was signed under a password the account no longer has,
// read under the lock of the write it was about to make: the same 401 as no session.
export class SessionEndedError extends Error {
  constructor() {
    super("the session ended meanwhile");
    this.name = "SessionEndedError";
  }
}

// NOTE: an invite that admits nobody any more, and why: it expired, was revoked, or was already used.
export class InviteClosedError extends Error {
  constructor(readonly state: "accepted" | "revoked" | "expired") {
    super(`invite ${state}`);
    this.name = "InviteClosedError";
  }
}
