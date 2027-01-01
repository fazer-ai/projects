import { describe, expect, test } from "bun:test";
import { errorText } from "@/api/lib/error-text";

describe("an error as the log writes it", () => {
  test("has the message and the calls of every cause, a value that is no error included", () => {
    const inner = new Error("driver said: inner", { cause: "socket closed" });
    const text = errorText(new Error("import failed: outer", { cause: inner }));
    expect(text).toMatch(
      /^Error: import failed: outer\n +at (?:.|\n)*\ncaused by: Error: driver said: inner\n +at (?:.|\n)*\ncaused by: socket closed$/,
    );
  });

  test("has the errors an AggregateError gathers", () => {
    const text = errorText(
      new AggregateError([new Error("first"), new Error("second")], "all"),
    );
    expect(text).toContain("one of its errors: Error: first\n");
    expect(text).toContain("one of its errors: Error: second\n");
  });

  test("stops at a loop, and at a number of errors", () => {
    const loop = new Error("around");
    loop.cause = loop;
    expect(errorText(loop).match(/caused by/g)).toHaveLength(10);
    const many = Array.from({ length: 500 }, (_, i) => new Error(`item ${i}`));
    expect(errorText(new AggregateError(many)).match(/one of/g)).toHaveLength(
      10,
    );
  });

  test("has the code of the database and the text that goes with it, once", () => {
    const thrown = (message: string, name: string, more: object) =>
      errorText(Object.assign(new Error(message), { name, ...more }));
    const cause = { originalCode: "40P01", originalMessage: "deadlock found" };
    const meta = { driverAdapterError: { cause } };
    const line = "\ndatabase error 40P01: deadlock found";
    const bare = thrown("TransactionWriteConflict", "DriverAdapterError", {
      cause,
    });
    expect(bare).toEndWith(line);
    expect(bare).not.toContain("an object");
    expect(
      thrown("a write conflict", "PrismaClientKnownRequestError", { meta }),
    ).toEndWith(line);
    expect(
      thrown("Code: `40P01`", "PrismaClientKnownRequestError", { meta }),
    ).not.toContain("database error");
    expect(
      thrown("ConnectionClosed", "DriverAdapterError", {
        cause: { kind: "ConnectionClosed" },
      }),
    ).not.toContain("database error");
  });

  test("does not write what an object thrown or given as a cause holds", () => {
    expect(errorText({ password: "Pw-1" })).toBe("an object");
  });
});
