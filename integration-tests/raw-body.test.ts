import { expect, test } from "bun:test";
import {
  describeIntegration,
  prisma,
  waitFor,
} from "@/tests/utils/integration-db";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
} from "./helpers/principals";

// NOTE: fazer-ai/projects#1173 (fullstack-master#809). `/api/mcp` reads the raw `Request` itself, so it
// is the route that loses its body when a global hook of the root app makes Elysia parse every body
// first. Here it is the second wall, not the first: the route declares `parse: "none"`, which keeps
// its stream unread even then, so this test goes red only when that option is gone AND a hook leaks
// the context (measured: 500 with both, 200 with either alone). The first wall is
// tests/api/app-body-inference.test.ts, which pins that the root app infers no body. Called through
// the root app, not a test instance, because the hooks that break it are the root app's. The odd
// spacing of the body is not a byte check: a route that parsed the body and serialized it again would
// answer the same, so this proves the body reaches the transport readable, not byte for byte.
describeIntegration(
  "a route that reads the raw request, through the root app",
  () => {
    test("receives a readable body: an MCP call is answered, not refused as invalid JSON", async () => {
      const person = await createHuman({
        email: "raw-body@example.com",
        handle: "rawbody",
        name: "Raw Body",
      });
      const key = await createKeyByCookie(await sessionCookieFor(person), {
        name: "raw body probe",
        scopes: ["read"],
      });
      const res = await api("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${key.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: ' { "params" : {}, "method":"tools/list", "id" : 809, "jsonrpc":"2.0" }\n',
      });
      const text = await res.text();
      expect(text).not.toContain("Parse error");
      expect(res.status).toBe(200);
      const body = JSON.parse(text) as {
        id: number;
        result?: { tools: unknown[] };
        error?: unknown;
      };
      expect(body.id).toBe(809);
      expect(body.error).toBeUndefined();
      expect(Array.isArray(body.result?.tools)).toBe(true);
      // NOTE: the call stamps `lastUsedAt` after the response; waited out so the write does not land
      // on the next test's reset.
      await waitFor(
        async () =>
          (
            await prisma.apiKey.findUniqueOrThrow({
              where: { id: BigInt(key.id) },
            })
          ).lastUsedAt,
        "lastUsedAt of the probe key",
      );
    });
  },
);
