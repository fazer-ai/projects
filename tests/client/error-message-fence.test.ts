import { expect, test } from "bun:test";
import { Glob } from "bun";

// fazer-ai/projects#62: toasts on the board, the task panel, inline creation and the Kanban and Gantt
// drags printed a caught error's `.message` as is, which for a failed request with no message was a
// bare "HTTP 503" and for a 5xx was the English body ("Service temporarily unavailable", a stack
// trace in development). What a screen shows for a caught error goes through `errorMessage` or
// `apiErrorMessage` (src/client/lib/utils.ts), which decide whether the server's words are fit to
// show. This keeps a new call site from going back to reading `.message` itself.

const ROOT = new URL("../../", import.meta.url).pathname;
// NOTE: `err.message`, `error.message`, `e.message`, a resource's `x.error.message` and a cast's
// `(error as Error).message`.
const RAW_MESSAGE_RE =
  /(?:\b(?:err|error|e|\w+\.error)|\bas \w*Error\))\??\.message\b/g;

test("no client code shows a caught error's own message", async () => {
  const violations: string[] = [];
  for (const file of new Glob("src/client/**/*.{ts,tsx}").scanSync({
    cwd: ROOT,
  })) {
    const lines = (await Bun.file(`${ROOT}${file}`).text()).split("\n");
    lines.forEach((line, index) => {
      if (/^\s*\/\//.test(line)) return;
      if (RAW_MESSAGE_RE.test(line)) violations.push(`${file}:${index + 1}`);
      RAW_MESSAGE_RE.lastIndex = 0;
    });
  }
  expect(violations).toEqual([]);
});

// NOTE: #129: `projectErrorMessage` read Eden's `{ error }` string itself and showed it for any
// status, so a 500 in a project modal printed the raw "Internal Server Error". A screen that reads a
// raw `{ error }` passes it to `apiErrorMessage`; only it and `unwrap` (which hands the string to an
// `ApiError`, shown through `errorMessage`) pick the string out.
const RAW_ERROR_STRING_RE = /typeof [A-Za-z_][\w.?]*\??\.error === "string"/;
const READS_ERROR_STRING = new Set([
  "src/client/lib/utils.ts",
  "src/client/lib/tasks.ts",
]);

test("no client code picks the API's error string out of a response itself", async () => {
  const violations: string[] = [];
  for (const file of new Glob("src/client/**/*.{ts,tsx}").scanSync({
    cwd: ROOT,
  })) {
    if (READS_ERROR_STRING.has(file)) continue;
    const lines = (await Bun.file(`${ROOT}${file}`).text()).split("\n");
    lines.forEach((line, index) => {
      if (/^\s*\/\//.test(line)) return;
      if (RAW_ERROR_STRING_RE.test(line))
        violations.push(`${file}:${index + 1}`);
    });
  }
  expect(violations).toEqual([]);
});
