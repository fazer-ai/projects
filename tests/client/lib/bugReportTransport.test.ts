import { beforeEach, expect, test } from "bun:test";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#654 (Codex r1 on #1015). The treaty rejects when a request never completes
// (offline, a JSON body cut after its headers). The panel's transport answers that as a failure, so
// the preview stops waiting and a send says it failed instead of leaving the panel busy for good.
let answer: () => Promise<unknown> = async () => ({ data: null, error: null });
const calls: { query: unknown }[] = [];
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        "bug-reports": {
          post: (_payload: unknown, options: { query: unknown }) => {
            calls.push({ query: options.query });
            return answer();
          },
        },
      },
    },
  },
});
const { apiTransport } = await import("@/client/lib/bugReportTransport");

const payload = { description: "x", context: {}, attachments: [] };

beforeEach(() => {
  calls.length = 0;
});

test("a preview whose request never completes is a failure, not a promise left hanging", async () => {
  answer = () => Promise.reject(new SyntaxError("Unexpected end of JSON"));
  expect(await apiTransport.preview(payload, "1")).toEqual({
    ok: false,
    error: null,
  });
  expect(calls[0]?.query).toEqual({ preview: "true", account: "1" });
});

test("a send whose request never completes is a failure the panel can show and retry", async () => {
  answer = () => Promise.reject(new TypeError("Failed to fetch"));
  expect(await apiTransport.send(payload, "1")).toEqual({
    ok: false,
    error: null,
  });
});

test("an answer that arrives is read as before", async () => {
  answer = async () => ({ data: { report: { id: "1" } }, error: null });
  expect(await apiTransport.preview(payload, null)).toEqual({
    ok: true,
    value: { id: "1" },
  });
  answer = async () => ({ data: { deduplicated: false }, error: null });
  expect(await apiTransport.send(payload, null)).toEqual({
    ok: true,
    value: { deduplicated: false },
  });
});
