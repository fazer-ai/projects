import { afterEach, describe, expect, test } from "bun:test";
import {
  setErrorReportingUser,
  startErrorReporting,
  stopErrorReporting,
  watchErrors,
} from "@/client/lib/errorReporting";
import {
  clearRecentActivity,
  pauseRecentActivity,
  recentErrors,
  recordException,
} from "@/client/lib/recentActivity";

// NOTE: the browser SDK sends with fetch; a stand-in fetch records what would have left the page.
const sent: { url: string; body: string; credentials?: RequestCredentials }[] =
  [];
const realFetch = globalThis.fetch;
const recordingFetch = (async (
  input: RequestInfo | URL,
  init?: RequestInit,
) => {
  sent.push({
    url: String(input),
    body: String(init?.body ?? ""),
    credentials: init?.credentials,
  });
  return new Response("{}", { status: 200 });
}) as typeof fetch;

const cfg = {
  dsn: "https://pubkey@errors.example/9",
  release: "app@1.2.3",
  environment: "production",
};

const events = () =>
  sent.flatMap(({ body }) => {
    const lines = body.split("\n").filter(Boolean);
    const out: Record<string, unknown>[] = [];
    for (let i = 1; i + 1 < lines.length; i += 2) {
      if (JSON.parse(lines[i] ?? "{}").type === "event")
        out.push(JSON.parse(lines[i + 1] ?? "{}"));
    }
    return out;
  });

// NOTE: the SDK takes the error from the event only when it is tagged [object ErrorEvent], as a
// browser tags it; happy-dom leaves the tag out.
const dispatchUncaught = (error: Error) => {
  const event = new ErrorEvent("error", { error, message: error.message });
  Object.defineProperty(event, Symbol.toStringTag, { value: "ErrorEvent" });
  window.dispatchEvent(event);
};
const throwUncaught = (message: string) => dispatchUncaught(new Error(message));

afterEach(async () => {
  await stopErrorReporting();
  globalThis.fetch = realFetch;
  sent.length = 0;
});

describe("client error reporting", () => {
  test("off (null config): an uncaught error sends nothing", async () => {
    globalThis.fetch = recordingFetch;
    await startErrorReporting(null);
    throwUncaught("probe client nodsn");
    // NOTE: a started SDK would deliver its queue here.
    await stopErrorReporting();
    expect(sent).toHaveLength(0);
  });

  test("on: an uncaught error is sent to the DSN with release, environment and only the user id", async () => {
    globalThis.fetch = recordingFetch;
    setErrorReportingUser("u_42");
    await startErrorReporting(cfg);
    throwUncaught("probe client boom");
    await stopErrorReporting();

    expect(sent[0]?.url).toStartWith("https://errors.example/api/9/envelope/");
    // NOTE: never the app's cookies, even when the collector sits under the app's origin.
    expect(sent[0]?.credentials).toBe("omit");
    const list = events();
    expect(list).toHaveLength(1);
    const event = list[0] as {
      exception: { values: { value: string }[] };
      release: string;
      environment: string;
      user: Record<string, unknown>;
      breadcrumbs?: unknown;
    };
    expect(event.exception.values.at(-1)?.value).toBe("(message withheld)");
    expect(event.release).toBe("app@1.2.3");
    expect(event.environment).toBe("production");
    expect(event.user).toEqual({ id: "u_42", ip_address: null });
    expect(event.breadcrumbs).toBeUndefined();
  });

  test("an error event with no error, as a script of another origin gives, sends nothing", async () => {
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg);
    window.dispatchEvent(new ErrorEvent("error", { message: "Script error." }));
    throwUncaught("probe client after");
    await stopErrorReporting();
    expect(events()).toHaveLength(1);
  });

  test("a built bundle reports its own release, not the one /me names", async () => {
    // NOTE: an old shell after a deploy: /me answers from the new server, the code is the old one.
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg, undefined, "app@1.2.2");
    throwUncaught("probe client old shell");
    await stopErrorReporting();
    expect(events().map((e) => e.release)).toEqual(["app@1.2.2"]);
  });

  const reject = (reason: unknown) =>
    window.dispatchEvent(
      Object.assign(new Event("unhandledrejection"), { reason }),
    );
  type Values = {
    exception: {
      values: {
        type: string;
        value: string;
        stacktrace?: { frames: { lineno: number }[] };
      }[];
    };
  };
  const sentValues = () =>
    (events() as Values[]).map(({ exception }) =>
      exception.values.map(({ type, value }) => `${type} ${value}`).sort(),
    );
  // NOTE: thrown from a line of its own, as the errors of different places are.
  const errorAt = (line: number, message = "boom") =>
    Object.assign(new Error(message), {
      stack: `Error: ${message}\n    at f (https://app.example/a.js:${line}:1)`,
    });
  const linesSent = () =>
    (events() as Values[]).map(
      ({ exception }) => exception.values[0]?.stacktrace?.frames[0]?.lineno,
    );

  test("what broke before the SDK arrived is sent when it does, once, up to a limit", async () => {
    globalThis.fetch = recordingFetch;
    watchErrors();
    dispatchUncaught(new TypeError("first render of Ana"));
    reject(new RangeError("effect of Ana"));
    dispatchUncaught(new SyntaxError("screen of Ana"));
    for (let line = 1; line <= 50; line++) dispatchUncaught(errorAt(line));
    await startErrorReporting(cfg);
    dispatchUncaught(new ReferenceError("later boom"));
    await stopErrorReporting();
    const list = sentValues();
    expect(list).toHaveLength(11);
    expect(list.slice(0, 3)).toEqual([
      ["TypeError (message withheld)"],
      ["RangeError (message withheld)"],
      ["SyntaxError (message withheld)"],
    ]);
    expect(list.at(-1)).toEqual(["ReferenceError (message withheld)"]);
  });

  test("no message of an error nothing caught leaves, whatever its class, and the recent error keeps it", async () => {
    globalThis.fetch = recordingFetch;
    clearRecentActivity();
    await startErrorReporting(cfg);
    const linked = (message: string) =>
      new TypeError(message, {
        cause: new AggregateError(
          [new RangeError("row of Ana refused")],
          "met Ana today",
        ),
      });
    const thrown = linked("no seat for Ana today");
    recordException(thrown);
    dispatchUncaught(thrown);
    reject(linked("no room for Ana today"));
    dispatchUncaught(
      Object.assign(new Error("where name is Ana"), {
        name: "PrismaClientKnownRequestError",
        code: "P2002",
      }),
    );
    await stopErrorReporting();
    expect(JSON.stringify(events())).not.toContain("Ana");
    const withheld = [
      "AggregateError (message withheld)",
      "RangeError (message withheld)",
      "TypeError (message withheld)",
    ];
    expect(sentValues()).toEqual([
      withheld,
      withheld,
      ["PrismaClientKnownRequestError Prisma error P2002 (message withheld)"],
    ]);
    expect(recentErrors().map((one) => one.message)).toContain(
      "TypeError: no seat for Ana today",
    );
  });

  test("an error in a loop is one event a minute, and is sent again later", async () => {
    globalThis.fetch = recordingFetch;
    let at = 0;
    watchErrors(() => at);
    await startErrorReporting(cfg);
    const loop = () => {
      for (let turn = 0; turn < 100; turn++) dispatchUncaught(errorAt(1));
    };
    loop();
    at = 59_999;
    loop();
    await Bun.sleep(0);
    expect(linesSent()).toEqual([1]);
    at = 60_000;
    loop();
    await stopErrorReporting();
    expect(linesSent()).toEqual([1, 1]);
  });

  test("two defects of one place are two events, although both leave with no message", async () => {
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg);
    dispatchUncaught(errorAt(1, "no seat"));
    dispatchUncaught(errorAt(1, "no room"));
    await stopErrorReporting();
    expect(linesSent()).toEqual([1, 1]);
  });

  test("a loop whose message changes at every turn leaves room for another error, before the SDK and after", async () => {
    globalThis.fetch = recordingFetch;
    let at = 0;
    watchErrors(() => at);
    const loop = () => {
      for (let turn = 0; turn < 100; turn++)
        dispatchUncaught(errorAt(1, `turn ${turn}`));
    };
    loop();
    dispatchUncaught(errorAt(2));
    await startErrorReporting(cfg);
    loop();
    dispatchUncaught(errorAt(3));
    at = 60_000;
    loop();
    await stopErrorReporting();
    expect(linesSent()).toEqual([1, 1, 1, 1, 1, 2, 3, 1, 1, 1, 1, 1]);
  });

  test("the page sends 20 errors a minute at most, wherever they come from", async () => {
    globalThis.fetch = recordingFetch;
    let at = 0;
    watchErrors(() => at);
    await startErrorReporting(cfg);
    for (let line = 1; line <= 50; line++) dispatchUncaught(errorAt(line));
    at = 60_000;
    dispatchUncaught(errorAt(51));
    await stopErrorReporting();
    expect(linesSent()).toEqual([
      ...Array.from({ length: 20 }, (_, i) => i + 1),
      51,
    ]);
  });

  test("what waited for the SDK carries who was signed in when it broke", async () => {
    globalThis.fetch = recordingFetch;
    watchErrors();
    setErrorReportingUser("u_1");
    dispatchUncaught(errorAt(1));
    setErrorReportingUser(null);
    dispatchUncaught(errorAt(2));
    setErrorReportingUser("u_2");
    dispatchUncaught(errorAt(3));
    setErrorReportingUser("u_3");
    await startErrorReporting(cfg);
    dispatchUncaught(errorAt(4));
    setErrorReportingUser(null);
    dispatchUncaught(errorAt(5));
    await stopErrorReporting();
    expect(linesSent()).toEqual([1, 2, 3, 4, 5]);
    expect(
      (events() as { user: { id?: string } }[]).map(({ user }) => user.id),
    ).toEqual(["u_1", undefined, "u_2", "u_3", undefined]);
  });

  test("what waited for the SDK counts in the minute it is sent", async () => {
    globalThis.fetch = recordingFetch;
    let at = 0;
    watchErrors(() => at);
    for (let line = 1; line <= 9; line++) dispatchUncaught(errorAt(line));
    at = 60_000;
    // NOTE: the same error a minute apart, both sent at once: one event.
    dispatchUncaught(errorAt(1));
    at = 110_000;
    await startErrorReporting(cfg);
    at = 169_999;
    for (let line = 1; line <= 50; line++) dispatchUncaught(errorAt(line));
    at = 170_000;
    dispatchUncaught(errorAt(1));
    await stopErrorReporting();
    expect(linesSent()).toEqual([
      ...Array.from({ length: 20 }, (_, i) => i + 1),
      1,
    ]);
  });

  test("what broke early is dropped when reporting is off", async () => {
    globalThis.fetch = recordingFetch;
    const limit = Error.stackTraceLimit;
    watchErrors();
    throwUncaught("first render boom");
    await startErrorReporting(null);
    expect(Error.stackTraceLimit).toBe(limit);
    throwUncaught("later boom");
    // NOTE: a started SDK would send what was still kept.
    await startErrorReporting(cfg);
    await stopErrorReporting();
    expect(events()).toHaveLength(0);
  });

  test("two thrown values that are no error are two events, each with where it was thrown", async () => {
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg);
    for (const lineno of [3, 9]) {
      const filename = "https://app.example/a.js";
      window.dispatchEvent(
        new ErrorEvent("error", { error: "Ana", filename, lineno, colno: 5 }),
      );
    }
    await stopErrorReporting();
    expect(
      (events() as Values[]).map(
        (e) => e.exception.values[0]?.stacktrace?.frames,
      ),
    ).toMatchObject([
      [{ filename: "https://app.example/a.js", lineno: 3, colno: 5 }],
      [{ filename: "https://app.example/a.js", lineno: 9, colno: 5 }],
    ]);
  });

  test("the calls of Safari arrive, the one of a function with no name included", async () => {
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg);
    dispatchUncaught(
      Object.assign(new Error("safari case"), {
        stack:
          "outer@https://app.example/a.js:10:5\nhttps://app.example/a.js:20:7\ninner@https://app.example/a.js:30:9",
      }),
    );
    await stopErrorReporting();
    expect(
      (events() as Values[])[0]?.exception.values[0]?.stacktrace?.frames,
    ).toMatchObject([
      { lineno: 30, function: "inner" },
      { lineno: 20, colno: 7 },
      { lineno: 10, function: "outer" },
    ]);
  });

  test("no line of a message leaves as a call, thrown or rejected", async () => {
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg);
    const said =
      "failed\nSpoken private words https://meet.example/abc\nAna said yes and/or no";
    throwUncaught(said);
    window.dispatchEvent(
      Object.assign(new Event("unhandledrejection"), {
        reason: new TypeError(said),
      }),
    );
    await stopErrorReporting();
    const list = events() as {
      exception: {
        values: { value: string; stacktrace?: { frames: unknown[] } }[];
      };
    }[];
    expect(list).toHaveLength(2);
    expect(JSON.stringify(list)).not.toMatch(/Spoken|meet\.example|Ana/);
    for (const event of list) {
      const value = event.exception.values.at(-1);
      expect(value?.value).toBe("(message withheld)");
      expect(value?.stacktrace?.frames.length).toBeGreaterThan(0);
    }
  });

  test("a download that fails leaves reporting off without throwing, and is not retried", async () => {
    globalThis.fetch = recordingFetch;
    const limit = Error.stackTraceLimit;
    watchErrors();
    throwUncaught("first render boom");
    let attempts = 0;
    const failing = async () => {
      attempts += 1;
      throw new TypeError("Failed to fetch dynamically imported module");
    };
    await startErrorReporting(cfg, failing);
    // NOTE: a second /me answer in the same page load, as a refresh produces.
    await startErrorReporting(cfg, failing);
    expect(Error.stackTraceLimit).toBe(limit);
    throwUncaught("probe client sdk down");
    await stopErrorReporting();
    expect(attempts).toBe(1);
    expect(sent).toHaveLength(0);
  });
  // NOTE: fazer-ai/projects#654 (Codex r1 on #1015). The SDK sees the error the way a browser
  // reports it, through the window's error event: since 11.28 its global handler is a listener on
  // that event, not `window.onerror` (fazer-ai/projects#1322). It takes the thrown object from the
  // event only when the event's tag reads `ErrorEvent`, as a browser's does and happy-dom's does
  // not, so the tag is set here. Either the SDK or the recent-errors capture can run first, and the
  // test records the error itself, in the order it names: the capture another test file installed on
  // this window is paused while the event goes out, so it does not record the error a second time.
  const browserOnError = (error: Error) => {
    const event = new ErrorEvent("error", {
      error,
      message: error.message,
      filename: "http://localhost/index.js",
      lineno: 1,
      colno: 1,
    });
    Object.defineProperty(event, Symbol.toStringTag, { value: "ErrorEvent" });
    pauseRecentActivity(true);
    try {
      window.dispatchEvent(event);
    } finally {
      pauseRecentActivity(false);
    }
  };

  test.each([
    ["after the error was recorded", "record-first"],
    ["before the error was recorded", "sdk-first"],
  ])(
    "the event's id lands on the recent error it was built from, sent %s",
    async (_name, order) => {
      globalThis.fetch = recordingFetch;
      clearRecentActivity();
      await startErrorReporting(cfg);
      const error = new Error(`probe client event id ${order}`);
      if (order === "record-first") {
        recordException(error);
        browserOnError(error);
      } else {
        browserOnError(error);
        recordException(error);
      }
      await stopErrorReporting();
      const [event] = events() as { event_id: string }[];
      expect(event?.event_id).toMatch(/^[0-9a-f]{32}$/);
      expect(recentErrors().at(-1)).toMatchObject({
        message: error.message,
        eventId: event?.event_id,
      });
    },
  );
});
