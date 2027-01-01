import { expect, test } from "bun:test";
import { Glob } from "bun";

// NOTE: docs/error-reporting.md. An unexpected error that is caught and not rethrown reaches the error
// service only if whoever caught it reports it, so each `logger.error` of the features is followed by a
// report, or by the throw that hands the error to who does.
const NOT_REPORTED = new Set([
  // NOTE: a setting said out loud, with no error at hand.
  "exports: DATABASE_POOL_MAX leaves requests no connection during a snapshot; set it to 3 or more",
]);

const FEATURES = "src/api/features/";

async function errorLogs() {
  const found: { file: string; message: string; settled: boolean }[] = [];
  for await (const name of new Glob("**/*.ts").scan(FEATURES)) {
    const source = await Bun.file(FEATURES + name).text();
    for (const { index } of source.matchAll(/logger\.error\(/g)) {
      const end = source.indexOf(");\n", index);
      const call = source.slice(index, end);
      found.push({
        file: name,
        message: /"([^"]{12,})"|`([^`]{12,})`/.exec(call)?.[1] ?? call,
        settled:
          /^\s*(?:\/\/[^\n]*\n\s*)*(?:report(?:Job)?Error\(|throw )/.test(
            source.slice(end + 2),
          ),
      });
    }
  }
  return found;
}

test("every error the features log and swallow is reported", async () => {
  const logs = await errorLogs();
  expect(logs.length).toBeGreaterThan(5);
  expect(
    logs.filter((log) => !log.settled && !NOT_REPORTED.has(log.message)),
  ).toEqual([]);
});
