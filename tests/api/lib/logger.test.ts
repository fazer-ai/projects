import { describe, expect, test } from "bun:test";
import { createLogger, loggedStatus, loggedUrl } from "@/api/lib/logger";

// Regression: the request log used to read `set.status` directly. When a hook answers with a
// `Response` of its own (elysia-rate-limit's beforeHandle), `set.status` stays at 200 while the
// client receives 429, so the log went blind to rate limiting. Nothing about the response the
// client sees changes, which is why this needs its own test.
describe("loggedStatus", () => {
  test("prefers the status of a Response returned by a hook", () => {
    expect(
      loggedStatus(Response.json({ error: "x" }, { status: 429 }), 200),
    ).toBe(429);
  });

  test("falls back to set.status for an ordinary handler return", () => {
    expect(loggedStatus({ ok: true }, 201)).toBe(201);
    expect(loggedStatus(undefined, 404)).toBe(404);
    expect(loggedStatus("plain text", 500)).toBe(500);
  });
});

// NOTE: fazer-ai/projects#705 (a Web Push endpoint is a capability URL), #944 (the account lookup's
// `q` names a person) and #1217 (every other value too): the access line keeps the route and the
// parameter names and drops every value.
describe("loggedUrl", () => {
  test("every query value leaves the access line, and each name stays once", () => {
    const line = loggedUrl(
      "http://localhost/api/v1/me/push?endpoint=https%3A%2F%2Ffcm.googleapis.com%2Ffcm%2Fsend%2Fsecret&x=1&x=2",
    );
    expect(line).toBe("http://localhost/api/v1/me/push?endpoint=…&x=…");
    expect(loggedUrl("http://localhost/api/v1/tasks?q=ana")).toBe(
      "http://localhost/api/v1/tasks?q=…",
    );
  });

  test("the operator's account lookup leaves no handle or address in the access line", () => {
    expect(
      loggedUrl("http://localhost/api/admin/deletions/accounts/?q=%40ana"),
    ).not.toContain("ana");
  });

  test("a URL without a query is logged as it came, and one the parser refuses up to its query", () => {
    expect(loggedUrl("http://localhost/api/v1/tasks")).toBe(
      "http://localhost/api/v1/tasks",
    );
    expect(loggedUrl("not a url?token=segredo")).toBe("not a url");
  });
});

// NOTE: fazer-ai/projects#1223, from fullstack-master#934. A request that failed the schema may carry
// the rejected value in a path parameter.
test("loggedUrl with a route logs the registered path, not the one sent", () => {
  expect(
    loggedUrl(
      "http://localhost/api/admin/organizations/rejected/suspension?page=2",
      "/api/admin/organizations/:id/suspension",
    ),
  ).toBe("http://localhost/api/admin/organizations/:id/suspension?page=…");
});

// NOTE: fullstack#1139. The line of the caller went through a package that read a stack frame that
// may not be there, and logging threw inside the callback that was logging.
describe("the caller's line in development", () => {
  function devLogger() {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger("development", {
      write: (line: string) => lines.push(JSON.parse(line)),
    });
    return { log, lines };
  }

  test("names the file and line, from a child logger too, and keeps the record", () => {
    const { log, lines } = devLogger();
    log.error({ error: new Error("storage") }, "failed");
    log.child({ job: 7 }).info("child");
    // NOTE: a frame of the runtime itself comes before ours.
    ["each"].forEach(log.info.bind(log));
    expect(lines).toHaveLength(3);
    for (const line of lines)
      expect(line.caller).toMatch(/tests\/api\/lib\/logger\.test\.ts:\d+:\d+/);
    expect(lines[0]).toMatchObject({ error: { message: "storage" } });
    expect(lines[1]).toMatchObject({ job: 7, msg: "child" });
  });

  test("is left out when nothing of ours is in the stack", async () => {
    const { log, lines } = devLogger();
    await new Promise<void>((done) => {
      setTimeout(log.error.bind(log, { error: new Error("storage") }, "timer"));
      setTimeout(done, 5);
    });
    await Promise.resolve("promise").then(log.info.bind(log));
    expect(lines.map(({ msg }) => msg)).toEqual(["timer", "promise"]);
    for (const line of lines) expect(line).not.toHaveProperty("caller");
  });

  test.each([0, 1, 2])(
    "a stack cut at %d frames logs all the same",
    (limit) => {
      const { log, lines } = devLogger();
      const before = Error.stackTraceLimit;
      Error.stackTraceLimit = limit;
      try {
        log.error("short");
      } finally {
        Error.stackTraceLimit = before;
      }
      expect(lines).toMatchObject([{ msg: "short" }]);
    },
  );

  test("production has no such line", () => {
    const lines: string[] = [];
    createLogger("production", {
      write: (line: string) => lines.push(line),
    }).error("boom");
    expect(lines[0]).not.toContain('"caller"');
  });
});
