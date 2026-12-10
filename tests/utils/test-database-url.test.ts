import { describe, expect, test } from "bun:test";
import {
  describeDatabaseUrl,
  testDatabaseName,
} from "@/tests/utils/test-database-url";

const base = "postgres://postgres:postgres@localhost:5432";

describe("testDatabaseName", () => {
  test("accepts a database whose name ends in _test", () => {
    expect(testDatabaseName(`${base}/projects_test`)).toBe("projects_test");
    expect(testDatabaseName(`${base}/my_app_test`)).toBe("my_app_test");
  });

  // NOTE: The case the substring check this replaced would have let through:
  // "contest_db" contains "test", and is a plausible development database for
  // a project named "contest". The suite empties whatever it is handed.
  test("refuses a development database that merely contains 'test'", () => {
    expect(() => testDatabaseName(`${base}/contest_db`)).toThrow(
      /must end in "_test"/,
    );
    expect(() => testDatabaseName(`${base}/latest_db`)).toThrow(
      /must end in "_test"/,
    );
    expect(() => testDatabaseName(`${base}/projects_db`)).toThrow(
      /must end in "_test"/,
    );
  });

  test("refuses a URL with no database name", () => {
    expect(() => testDatabaseName(base)).toThrow(/no database name/);
    expect(() => testDatabaseName(`${base}/`)).toThrow(/no database name/);
  });

  test("refuses a value that is not a URL", () => {
    expect(() => testDatabaseName("projects_test")).toThrow(/not a valid URL/);
  });

  // NOTE: These messages reach CI job logs, which outlive the run and are
  // readable by more people than the password is meant for.
  test("never echoes credentials in an error", () => {
    const withSecret = "postgres://admin:hunter2@db.example.com:5432/prod_db";
    expect(() => testDatabaseName(withSecret)).toThrow(/must end in "_test"/);
    expect(() => testDatabaseName(withSecret)).not.toThrow(/hunter2/);
    expect(describeDatabaseUrl(withSecret)).toBe(
      "postgres://db.example.com:5432/prod_db",
    );
    expect(describeDatabaseUrl("not a url")).toBe("<unparseable URL>");
  });

  test("decodes a percent-encoded database name", () => {
    expect(testDatabaseName(`${base}/my%20app_test`)).toBe("my app_test");
  });
});
