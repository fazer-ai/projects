import { expect, test } from "bun:test";
import pino from "pino";
import { reportError, reportJobError } from "@/api/lib/error-reporting";
import { AccountGoneError, ServiceUnavailableError } from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import { collectErrorEvents, eventsOf } from "@/tests/utils/error-events";

test("a database briefly away is reported only by work nothing runs again", async () => {
  const away = Object.assign(new Error("away"), {
    name: "PrismaClientKnownRequestError",
    code: "P1001",
  });
  const collected = await collectErrorEvents();
  reportError(away, { route: "photos sweep" });
  reportError(away, { route: "import_parse", lost: true });
  const events = await collected.stop();
  expect(events.map((event) => event.tags?.path)).toEqual(["import_parse"]);
});

test("a 503 and a 401 are answers, except where nobody gets one: work that is lost and a job given up on", async () => {
  for (const error of [new ServiceUnavailableError(), new AccountGoneError()]) {
    const events = await eventsOf(async () => {
      reportError(error, { route: "/api/v1/tasks", method: "GET" });
      reportError(error, { route: "import_parse", lost: true });
      reportJobError(error, { id: 7n, kind: "push" });
    });
    expect(events.map((event) => event.tags)).toEqual([
      { path: "import_parse" },
      { job: "push", jobId: "7" },
    ]);
  }
});

test("a Prisma error keeps its code, a network one too, and a code of no known form stays out", async () => {
  const codes = ["P2010", "ECONNREFUSED", "EAI_AGAIN", "ana@example.com", "e1"];
  const events = await eventsOf(async () => {
    for (const code of codes)
      reportError(
        Object.assign(new Error("private-row"), {
          name: "PrismaClientKnownRequestError",
          code,
        }),
        { route: "x", lost: true },
      );
  });
  expect(events.map((event) => event.exception?.values?.[0]?.value)).toEqual([
    "Prisma error P2010 (message withheld)",
    "Prisma error ECONNREFUSED (message withheld)",
    "Prisma error EAI_AGAIN (message withheld)",
    "(message withheld)",
    "(message withheld)",
  ]);
});

test("an error logged as `{ error }` keeps its message and its calls", () => {
  const serializers = (
    logger as unknown as Record<
      symbol,
      Record<string, (value: unknown) => unknown>
    >
  )[pino.symbols.serializersSym];
  expect(serializers?.error?.(new Error("kept"))).toMatchObject({
    message: "kept",
    stack: expect.stringContaining("report-error.test.ts"),
  });
});
