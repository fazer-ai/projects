import { Elysia } from "elysia";
import { inBackground } from "@/api/lib/background";
import { handleApiError } from "@/api/lib/error-handler";
import {
  closeErrorReporting,
  initErrorReporting,
  reportError,
} from "@/api/lib/error-reporting";
import { requestScope } from "@/api/lib/request-scope";
import { background } from "@/api/lib/shutdown";

// NOTE: Not a test of its own: tests/api/error-reporting.test.ts runs it in a child process. Handlers that
// catch the failure and answer 500 themselves, at the same time, and the work some of them leave behind, over
// a real server: Bun serves the routes itself there, and not through `app.handle`.
await initErrorReporting();

const caught = (text: string) => {
  reportError(new Error(text));
  return new Response("failed", { status: 500 });
};
const quickDone = Promise.withResolvers<void>();
const answerOut = Promise.withResolvers<void>();
let leftBehind: Promise<void> | undefined;
const routes = new Elysia({ prefix: "/api" })
  .get("/slow/:token", async () => {
    await quickDone.promise;
    return caught("slow caught");
  })
  .post("/quick/:token", async () => {
    await Promise.resolve();
    const answer = caught("quick caught");
    quickDone.resolve();
    return answer;
  })
  .put("/thrown/:token", () => {
    throw new Error("thrown");
  })
  .get("/left/:token", () => {
    leftBehind = answerOut.promise.then(() =>
      reportError(new Error("left behind failed")),
    );
    return "ok";
  })
  // NOTE: the jobs fail while their request is still being served.
  .get("/job/:token", async () => {
    for (const [start, text] of [
      [background, "job failed"],
      [inBackground, "later job failed"],
    ] as const) {
      const failed = Promise.withResolvers<void>();
      start(async () => {
        await Promise.resolve();
        reportError(new Error(text));
        failed.resolve();
      });
      await failed.promise;
    }
    return "ok";
  });
const app = new Elysia()
  .use(requestScope)
  .onError(({ path, route, request, error, code }) =>
    handleApiError({
      path,
      route: () => route,
      method: request.method,
      error,
      code,
    }),
  )
  .onRequest(({ request }) => {
    if (request.method === "PATCH") return caught("early caught");
  })
  .use(routes)
  .listen({ port: 0, hostname: "127.0.0.1" });

const call = (method: string, path: string) =>
  fetch(`http://127.0.0.1:${app.server?.port}${path}?key=private-query`, {
    method,
  });
const answers = await Promise.all([
  call("GET", "/api/slow/private-a"),
  call("POST", "/api/quick/private-b"),
  call("PUT", "/api/thrown/private-c"),
  call("PATCH", "/api/quick/private-d"),
  call("GET", "/api/left/private-e"),
  call("GET", "/api/job/private-f"),
]);
answerOut.resolve();
await leftBehind;
reportError(new Error("out of a request"));
await closeErrorReporting();
console.log(JSON.stringify(answers.map(({ status }) => status)));
process.exit(0);
