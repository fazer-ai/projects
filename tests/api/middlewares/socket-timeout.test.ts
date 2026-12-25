import { beforeEach, expect, test } from "bun:test";
import Elysia from "elysia";
import {
  API_SOCKET_TIMEOUT_SECONDS,
  socketTimeoutMiddleware,
} from "@/api/middlewares/socket-timeout";

const given: [string, number][] = [];
const app = new Elysia()
  .use(socketTimeoutMiddleware)
  .get("/api/slow", () => "ok")
  .post("/api/slow", () => "ok")
  .get("/page", () => "ok");
// NOTE: `app.handle()` has no server of its own, and this is the one call the middleware makes on it.
app.server = {
  timeout: (request: Request, seconds: number) => {
    given.push([`${request.method} ${new URL(request.url).pathname}`, seconds]);
  },
} as unknown as typeof app.server;
beforeEach(() => {
  given.length = 0;
});

// NOTE: Bun's own Request: happy-dom's drops the body headers, which a page may not set.
const send = (path: string, init?: RequestInit) =>
  app.handle(new BunRequest(`http://localhost${path}`, init));

test("an API request with no body may wait for the database longer than the server's 30 s (#1052)", async () => {
  await send("/api/slow");
  await send("/api/slow", {
    method: "POST",
    headers: { "content-length": "0" },
  });
  expect(given).toEqual([
    ["GET /api/slow", API_SOCKET_TIMEOUT_SECONDS],
    ["POST /api/slow", API_SOCKET_TIMEOUT_SECONDS],
  ]);
});

test("a request with a body, which Bun never cuts, gets no limit it did not have, and a page keeps the server's", async () => {
  await send("/api/slow", {
    method: "POST",
    headers: { "content-length": "1" },
    body: "x",
  });
  await send("/api/slow", {
    method: "POST",
    headers: { "transfer-encoding": "chunked" },
    body: "x",
  });
  await send("/page");
  expect(given).toEqual([]);
});
