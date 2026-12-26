import { describe, expect, test } from "bun:test";
import {
  PrismaClientInitializationError,
  PrismaClientKnownRequestError,
} from "@prisma/client/runtime/client";
import {
  isCommitCutShort,
  isCrossOrganizationRefusal,
  isTransientDatabaseError,
  isWriteConflictError,
  ServiceUnavailableError,
} from "@/api/lib/errors";

// NOTE: The shapes below are the ones Prisma 7.10 with @prisma/adapter-pg produced against a real
// Postgres (a refused port, a backend terminated mid-query and mid-transaction, a pool held busy),
// so the recognizer is pinned to what the driver actually raises, not to what its docs promise.
const known = (
  code: string,
  meta?: Record<string, unknown>,
  message = "Database error",
) =>
  new PrismaClientKnownRequestError(message, {
    code,
    clientVersion: "7.10.0",
    meta,
  });

const adapterFailure = (code: string, sqlState: string) =>
  known(code, {
    driverAdapterError: {
      name: "DriverAdapterError",
      cause: { originalCode: sqlState, kind: "postgres", code: sqlState },
    },
  });

// NOTE: a socket failure has no SQLSTATE: the adapter names it by kind alone.
const socketFailure = (kind: string) =>
  known("P2010", {
    driverAdapterError: { name: "DriverAdapterError", cause: { kind } },
  });

const refused = () =>
  Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
    code: "ECONNREFUSED",
  });

describe("isCommitCutShort", () => {
  const atCommit = (cause: object, name = "DriverAdapterError") =>
    Object.assign(new Error("at the commit", { cause }), { name });

  test("a connection lost or a backend ended at the COMMIT, which stays a 500 for a request", () => {
    for (const cause of [
      { kind: "ConnectionClosed" },
      { kind: "postgres", originalCode: "57P01" },
    ]) {
      expect(isCommitCutShort(atCommit(cause))).toBe(true);
      expect(isTransientDatabaseError(atCommit(cause))).toBe(false);
    }
  });

  test("nothing else is one", () => {
    for (const other of [
      atCommit({ kind: "postgres", originalCode: "42501" }),
      atCommit({ kind: "TransactionWriteConflict", originalCode: "40P01" }),
      atCommit({ kind: "ConnectionClosed" }, "Error"),
      new Error("x"),
      null,
    ])
      expect(isCommitCutShort(other)).toBe(false);
  });
});

describe("isWriteConflictError", () => {
  const cause = { originalCode: "40P01", kind: "TransactionWriteConflict" };

  test("a deadlock or a serialization failure, in each shape Prisma gives it", () => {
    expect(isWriteConflictError(known("P2034"))).toBe(true);
    expect(
      isWriteConflictError(known("P2010", { driverAdapterError: { cause } })),
    ).toBe(true);
    expect(isWriteConflictError(new Error("at the commit", { cause }))).toBe(
      true,
    );
  });

  test("nothing else is one, a refused permission or an expired transaction included", () => {
    for (const other of [
      known("P2010", {
        driverAdapterError: {
          cause: { originalCode: "42501", kind: "postgres" },
        },
      }),
      known("P2028"),
      new Error("x"),
      null,
      undefined,
      "P2034",
    ])
      expect(isWriteConflictError(other)).toBe(false);
  });
});

describe("isTransientDatabaseError", () => {
  test.each([
    ["the auth lookup's own wrapper", new ServiceUnavailableError()],
    ["a refused connection on a model query", known("ECONNREFUSED")],
    [
      "a refused connection inside $transaction",
      new AggregateError([refused(), refused()]),
    ],
    [
      "a backend terminated during a raw query",
      adapterFailure("P2010", "57P01"),
    ],
    [
      "a backend terminated during a model query",
      adapterFailure("P2039", "57P01"),
    ],
    ["a server shutting down", adapterFailure("P2039", "57P02")],
    ["a server still starting", adapterFailure("P2039", "57P03")],
    ["a connection exception (class 08)", adapterFailure("P2010", "08006")],
    ["too many connections", adapterFailure("P2010", "53300")],
    ["a statement timeout", adapterFailure("P2010", "57014")],
    [
      "a lock wait cut by lock_timeout inside a trigger",
      adapterFailure("P2039", "55P03"),
    ],
    [
      "a connection lost inside an interactive transaction",
      new Error(
        "Client has encountered a connection error and is not queryable",
      ),
    ],
    [
      "a socket closed mid-query",
      new Error("Connection terminated unexpectedly"),
    ],
    [
      "a pool that could not hand out a connection",
      new Error("timeout exceeded when trying to connect"),
    ],
    [
      "a transaction that could not start in time",
      known(
        "P2028",
        {},
        "Transaction API error: Unable to start a transaction in the given time.",
      ),
    ],
    ["a raw query whose socket was reset", socketFailure("ConnectionClosed")],
    [
      "a raw query that could not connect",
      socketFailure("DatabaseNotReachable"),
    ],
    ["a raw query whose socket timed out", socketFailure("SocketTimeout")],
    ["too many connections, by kind", socketFailure("TooManyConnections")],
    ["a pool timeout", known("P2024")],
    ["an unreachable server", known("P1001")],
    [
      "a client that could not reach the database while initializing",
      new PrismaClientInitializationError(
        "Can't reach database server",
        "7.10.0",
        "P1001",
      ),
    ],
    [
      "a transient error wrapped as a cause",
      new Error("updateTask failed", {
        cause: adapterFailure("P2039", "57P01"),
      }),
    ],
  ])("%s is transient", (_label, error) => {
    expect(isTransientDatabaseError(error)).toBe(true);
  });

  test.each([
    ["a unique violation", known("P2002")],
    [
      "a client whose WASM query compiler is missing",
      new PrismaClientInitializationError(
        "WASM query compiler was unexpectedly `undefined`",
        "7.10.0",
      ),
    ],
    [
      "a client that failed to initialize for a reason with its own code",
      new PrismaClientInitializationError("Bad schema", "7.10.0", "P1012"),
    ],
    [
      "a query on an expired transaction",
      known(
        "P2028",
        { modelName: "User", operation: "query", timeout: 200, timeTaken: 503 },
        "Transaction API error: A query cannot be executed on an expired transaction. The timeout for this transaction was 200 ms, however 503 ms passed since the start of the transaction.",
      ),
    ],
    [
      "a query on a committed transaction",
      known(
        "P2028",
        { modelName: "User" },
        "Transaction API error: Transaction already closed: A query cannot be executed on a committed transaction.",
      ),
    ],
    [
      "an unknown transaction",
      known("P2028", {}, "Transaction API error: Transaction not found."),
    ],
    ["an adapter error of another kind", socketFailure("TableDoesNotExist")],
    ["a missing row", known("P2025")],
    ["a division by zero", adapterFailure("P2010", "22012")],
    ["an exception raised by a trigger", adapterFailure("P2010", "P0001")],
    ["a check violation", adapterFailure("P2010", "23514")],
    ["a deadlock", adapterFailure("P2010", "40P01")],
    ["a serialization failure", adapterFailure("P2010", "40001")],
    ["a plain bug", new Error("Cannot read properties of undefined")],
    [
      "a bug whose message merely mentions the network",
      new Error("connect ECONNREFUSED user:hunter2@10.0.0.5:5432"),
    ],
    [
      "an aggregate of bugs",
      new AggregateError([new Error("a"), new Error("b")]),
    ],
    [
      "a deliberate status() response",
      { code: 418, response: { error: "teapot" } },
    ],
    ["nothing", undefined],
    ["a string", "ECONNREFUSED"],
  ])("%s is not transient", (_label, error) => {
    expect(isTransientDatabaseError(error)).toBe(false);
  });

  test("a cause chain that loops back on itself ends", () => {
    const error = new Error("loop") as Error & { cause?: unknown };
    error.cause = error;
    expect(isTransientDatabaseError(error)).toBe(false);
  });
});

// NOTE: fazer-ai/projects#723. The shapes are the ones measured in
// integration-tests/organizations.cross-org.test.ts, which requires the recognizer on every refusal
// it provokes; these pin the boundary, above all that a foreign key with no organization in it
// stays a 500.
describe("isCrossOrganizationRefusal", () => {
  test("a composite key over org_id, as Prisma's P2003", () => {
    expect(
      isCrossOrganizationRefusal(
        known("P2003", { constraint: "task_labels_org_id_label_id_fkey" }),
      ),
    ).toBe(true);
  });

  test("a raw query's refusal, with the constraint only in the message", () => {
    expect(
      isCrossOrganizationRefusal(
        known("P2010", {
          code: "23503",
          message:
            'insert or update on table "projects" violates foreign key constraint "projects_org_id_parent_id_fkey"',
        }),
      ),
    ).toBe(true);
  });

  test("the triggers' refusal, through the driver adapter", () => {
    expect(
      isCrossOrganizationRefusal(
        known("P2010", {
          driverAdapterError: {
            cause: {
              originalCode: "23503",
              originalMessage: "projects 12 is in organization 2, not 1",
            },
          },
        }),
      ),
    ).toBe(true);
  });

  test("a foreign key with no organization in it is not one", () => {
    expect(
      isCrossOrganizationRefusal(
        known("P2003", { constraint: "tasks_created_by_id_fkey" }),
      ),
    ).toBe(false);
    expect(
      isCrossOrganizationRefusal(
        known("P2010", {
          code: "23503",
          message:
            'insert or update on table "tasks" violates foreign key constraint "tasks_created_by_id_fkey"',
        }),
      ),
    ).toBe(false);
  });

  test("a unique violation over org_id is not one", () => {
    expect(
      isCrossOrganizationRefusal(
        known("P2010", {
          code: "23505",
          message:
            'duplicate key value violates unique constraint "labels_org_id_title_key"',
        }),
      ),
    ).toBe(false);
  });
});
