import { afterEach, expect, spyOn, test } from "bun:test";
import logger from "@/api/lib/logger";
import { currentRequest } from "@/api/lib/request-scope";
import app from "@/app";

const warn = spyOn(logger, "warn");
afterEach(() => {
  warn.mockRestore();
});

// NOTE: what a request is identified by is proven in tests/api/error-reporting.test.ts, on an app of its own.
// This is the app itself having the scope, read from a line it logs while it refuses a body.
test("the app knows which request it is serving, and none once it answered", async () => {
  let serving: ReturnType<typeof currentRequest>;
  warn.mockImplementation(() => {
    serving = structuredClone(currentRequest());
  });
  const answer = await app.handle(
    new BunRequest("http://localhost/api/auth/login?private=1", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(answer.status).toBe(422);
  expect(serving).toMatchObject({ method: "POST", route: "/api/auth/login" });
  expect(currentRequest()).toBeUndefined();
});
