import { describe, expect, test } from "bun:test";
import { redactForReport } from "@/api/lib/error-copy";

const errorWith = (message: string, stack: string, name = "Error") =>
  Object.assign(new Error(message), { name, stack });

describe("the copy of an error for the error service", () => {
  // NOTE: lines the parsers of the browser's SDK take for a call: an address at the end is enough.
  const said =
    "failed\n    at note: private words\nSpoken words https://meet.example/abc\nAna said yes and/or no";

  test("carries the calls of V8 and no line of the message", () => {
    const calls = [
      "    at load (https://app.example/index-ab12.js:10:5)",
      "    at async Promise.all (index 0)",
      "    at new Promise (<anonymous>)",
      "    at https://app.example/index-ab12.js:3:1",
    ];
    const safe = redactForReport(
      errorWith(said, [`TypeError: ${said}`, ...calls].join("\n"), "TypeError"),
    );
    expect(safe.stack).toBe(["TypeError", ...calls].join("\n"));
  });

  test("carries the calls of Firefox and Safari, which leave the message out", () => {
    const calls = [
      "load@https://app.example/index-ab12.js:10:5",
      "@https://app.example/index-ab12.js:3:1",
      "global code@https://app.example/index-ab12.js:1:1",
      "map@[native code]",
    ];
    // NOTE: a line that is not read as a call, as an eval writes it, costs that line and not the ones above it.
    const stack = calls.toSpliced(
      2,
      0,
      "f@https://x.example line 3 > eval:1:1",
    );
    expect(redactForReport(errorWith(said, stack.join("\n"))).stack).toBe(
      ["Error", ...calls].join("\n"),
    );
  });

  test("carries only the last lines when the message changed after the stack was written", () => {
    const call = "    at load (https://app.example/index-ab12.js:10:5)";
    const stack = `Error: we met\n    at noon, room (Ana:10:5)\nand left\n${call}`;
    expect(redactForReport(errorWith("shorter", stack)).stack).toBe(
      `Error\n${call}`,
    );
  });

  test("a line of the old message shaped as a call is not one when the new message starts like it", () => {
    const call = "    at load (https://app.example/index-ab12.js:10:5)";
    const stack = `Error: we met: Ana\n    at noon, room (Ana:10:5)\nand left\n${call}`;
    expect(redactForReport(errorWith("we met", stack)).stack).toBe(
      `Error\n${call}`,
    );
  });

  test("keeps the calls of Safari that are only an address, and no such line of a V8 message", () => {
    const calls = [
      "outer@https://app.example/a.js:10:5",
      "https://app.example/a.js:20:7",
      "inner@https://app.example/a.js:30:9",
    ];
    expect(redactForReport(errorWith("x", calls.join("\n"))).stack).toBe(
      ["Error", ...calls].join("\n"),
    );
    const v8 = "Error: old\nhttps://meet.example/private:1:1";
    expect(redactForReport(errorWith("x", v8)).stack).toBe("Error");
  });

  test("a class that never sets its name goes by the name of the class", () => {
    class ImportRowError extends Error {}
    expect(redactForReport(new ImportRowError("Ana refused")).name).toBe(
      "ImportRowError",
    );
    expect(redactForReport(new (class extends Error {})("Ana")).name).toBe(
      "UnnamedError",
    );
  });

  test("copies the errors an AggregateError gathers, up to a limit", () => {
    const copied = (error: Error) =>
      (redactForReport(error) as { errors?: Error[] }).errors;
    const two = copied(
      new AggregateError([errorWith(said, `Error: ${said}`), "Spoken words"]),
    );
    expect(two?.map((e) => [e.message, e.stack])).toEqual([
      [said, "Error"],
      ["a value was thrown (string)", "Error"],
    ]);
    const many = Array.from({ length: 500 }, (_, i) => new Error(`item ${i}`));
    expect(copied(new AggregateError(many))).toHaveLength(5);
  });

  test("copies the causes the same way, and stops at a loop", () => {
    const cause = errorWith(said, `Error: ${said}\n    at run (/app/a.js:1:2)`);
    const error = new Error("outer", { cause });
    cause.cause = error;
    let safe: unknown = redactForReport(error);
    let depth = 0;
    for (; safe instanceof Error; depth++) {
      expect(safe.stack).not.toMatch(/private|Spoken|Ana/);
      safe = safe.cause;
    }
    expect(depth).toBe(6);
  });

  test("says only the type of a thrown value that is no error", () => {
    expect(redactForReport("Spoken words").message).toBe(
      "a value was thrown (string)",
    );
  });

  test("the only call of a thrown value is where the browser says it was thrown", () => {
    expect(redactForReport("Spoken words").stack).toBe("Error");
    const at = { filename: "https://app.example/a.js", lineno: 3, colno: 5 };
    expect(redactForReport("Spoken words", { at }).stack).toBe(
      "Error\n    at https://app.example/a.js:3:5",
    );
  });
});
