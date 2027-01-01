import { MESSAGE_WITHHELD } from "@/api/lib/error-scrub";

// NOTE: what the error service's SDK is given, on the server and in the browser, is a copy of the error and
// never the error itself (docs/error-reporting.md). The SDK reads the calls out of the text of the stack,
// where the message is repeated, and takes a line of it for a call: a sentence would travel as the name of
// a function or of a file, which no filter of the event can tell from a real one.

export const PRISMA_ERROR = /^PrismaClient\w*Error$/;
const DATABASE_CODE = /^[A-Z0-9_]{1,40}$/;

// NOTE: these two say only that a query failed, so the code of Postgres goes with them. Any other code of
// Prisma already names the failure (P2021, a table that does not exist).
const SAYS_ONLY_FAILED = new Set(["P2010", "P2039"]);

const codeAmong = (...found: unknown[]) =>
  found.find(
    (code): code is string =>
      typeof code === "string" && DATABASE_CODE.test(code),
  );

// NOTE: what the database answered, out of an error of Prisma or of its driver. Measured on Prisma 7.10 with
// adapter-pg: a failed COMMIT throws the DriverAdapterError itself, and any other query a Prisma error that
// keeps it under `meta`, whose own code may be only P2010 or P2039, "the query failed". The payload is a
// plain object, with the code of Postgres under `originalCode`. Code that uses `pg` with no Prisma gets its
// DatabaseError, which has the code itself and "error" for a name.
export function databaseFailure(error: Error) {
  const prisma = PRISMA_ERROR.test(error.name);
  const direct = error.constructor?.name === "DatabaseError";
  if (!prisma && !direct && error.name !== "DriverAdapterError") return null;
  const { code, meta } = error as {
    code?: unknown;
    meta?: { driverAdapterError?: { cause?: unknown } };
  };
  const held = prisma ? meta?.driverAdapterError?.cause : error.cause;
  const payload = (direct ? error : held) as
    | { originalCode?: unknown; code?: unknown; originalMessage?: unknown }
    | null
    | undefined;
  return {
    prismaCode: prisma ? codeAmong(code) : undefined,
    code: codeAmong(payload?.originalCode, payload?.code),
    message: direct ? error.message : payload?.originalMessage,
  };
}

// NOTE: how many errors one report carries besides its own, causes and the `errors` of an AggregateError
// together. The SDK sends no more than that.
const MAX_LINKED = 5;

// NOTE: a call as V8 and Bun write it (`at name (file:1:2)`), and as Firefox and Safari do (`name@file:1:2`,
// and Safari only the address for a function with no name).
const V8_CALL =
  /^\s+at .*(?::\d+(?::\d+)?|\((?:native|unknown|index \d|<anonymous>)[^)]*)\)?$/;
const OTHER_CALL =
  /^(?:(?:(?:global|module|eval) code|[^\s@]*)@)?(?:[^\s@]+:\d+:\d+|\[native code\])$/;
// NOTE: V8 opens the stack with the class, and with the message when there is one. The others do not.
const V8_HEADER = /^[\w$.]*(?:: |$)/;

function callsOf({ stack = "", message }: Error): string[] {
  const at = message ? stack.indexOf(message) : -1;
  const known = at !== -1 && /^[^\n]*: $/.test(stack.slice(0, at));
  const lines = (known ? stack.slice(at + message.length) : stack)
    .trimEnd()
    .split("\n");
  if (!known && !V8_HEADER.test(lines[0] ?? "") && !lines.some(isV8Call))
    return lines.filter((line) => OTHER_CALL.test(line));
  // NOTE: a library may change the message after the stack was written, and then the old one is still in
  // there, a line of it shaped like a call included. The calls are the last lines.
  let first = lines.length;
  while (first > 0 && isV8Call(lines[first - 1] ?? "")) first -= 1;
  return lines.slice(first);
}

function isV8Call(line: string) {
  return V8_CALL.test(line);
}

const GENERIC = new Set(["Error", "TypeError", "RangeError", "ReferenceError"]);

// NOTE: a class that never sets `name` answers "Error", and its message would be kept as one of the app's.
function classOf(error: Error): string {
  const made: unknown = error.constructor?.name;
  return GENERIC.has(error.name) &&
    typeof made === "string" &&
    !GENERIC.has(made)
    ? made || "UnnamedError"
    : error.name;
}

export function copyOf(error: Error, message: string, cause?: Error): Error {
  const safe = new Error(message, cause ? { cause } : undefined);
  safe.name = classOf(error);
  safe.stack = [safe.name, ...callsOf(error)].join("\n");
  return safe;
}

// NOTE: the errors an error carries: its cause, and the ones an AggregateError gathers.
export function linkedTo(error: Error): { cause?: unknown; errors: unknown[] } {
  const { errors } = error as { errors?: unknown };
  return {
    cause: error.cause,
    errors: Array.isArray(errors) ? errors : [],
  };
}

interface Place {
  filename?: string;
  lineno?: number;
  colno?: number;
}

// NOTE: only its type is said, and its one call is where the browser says it was thrown: the stack of the
// error made here is of this file.
function copyOfValue(value: unknown, how: string, at?: Place): Error {
  const safe = new Error(`${how} (${typeof value})`);
  safe.stack =
    at?.filename && at.lineno
      ? `Error\n    at ${at.filename}:${at.lineno}:${at.colno || 1}`
      : "Error";
  return safe;
}

// NOTE: the class, the message (which the scrub cuts, error-scrub.ts), the calls and the errors it carries,
// each copied the same way. The message of a database error quotes the query it failed on, arguments included,
// or the row, so it keeps only its codes and loses its causes. `uncaught` withholds every message: nobody
// foresaw the error, so nothing says that its text follows the rule of this app, whatever its class.
export function redactForReport(
  error: unknown,
  {
    how = "a value was thrown",
    at,
    uncaught = false,
  }: { how?: string; at?: Place; uncaught?: boolean } = {},
): Error {
  const left = { count: MAX_LINKED };
  const copy = (value: unknown): Error => {
    if (!(value instanceof Error)) return copyOfValue(value, how);
    const database = databaseFailure(value);
    if (database) {
      const { prismaCode, code } = database;
      const which = [
        ...(prismaCode ? [`Prisma error ${prismaCode}`] : []),
        ...(code && (!prismaCode || SAYS_ONLY_FAILED.has(prismaCode))
          ? [`database error ${code}`]
          : []),
      ].join(", ");
      return copyOf(value, `${which} ${MESSAGE_WITHHELD}`.trim());
    }
    const { cause, errors } = linkedTo(value);
    const safeCause =
      cause instanceof Error && left.count-- > 0 ? copy(cause) : undefined;
    const safe = copyOf(
      value,
      uncaught ? MESSAGE_WITHHELD : value.message,
      safeCause,
    );
    const safeErrors: Error[] = [];
    for (const one of errors) {
      if (left.count-- <= 0) break;
      safeErrors.push(copy(one));
    }
    return safeErrors.length
      ? Object.assign(safe, { errors: safeErrors })
      : safe;
  };
  return error instanceof Error ? copy(error) : copyOfValue(error, how, at);
}
