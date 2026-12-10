/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRoutesFromChildren, Route } from "react-router";
import { API_ROUTE_PATTERNS } from "@/client/lib/apiRoutes.generated";
import {
  type ContextSnapshot,
  contextItems,
  contextPayload,
  describeBrowser,
  takeContextSnapshot,
} from "@/client/lib/bugReportContext";
import {
  clearRecentActivity,
  ERROR_MESSAGE_MAX,
  ERROR_STACK_LINES_MAX,
  pauseRecentActivity,
  RECENT_ERRORS_MAX,
  RECENT_REQUESTS_MAX,
  REDACTED,
  type RecentError,
  recentErrors,
  recentRequests,
  recordException,
  recordingFetch,
  scrubText,
  stackLines,
} from "@/client/lib/recentActivity";
import {
  apiRoutePatternIn,
  routePatternIn,
  UNKNOWN_ROUTE,
} from "@/client/lib/routePattern";
import { routePattern } from "@/client/routes";

const FIXED = {
  route: "/settings/profile",
  appVersion: "1.2.3",
  locale: "pt-BR",
  theme: { choice: "auto", resolved: "dark" },
  density: "compact",
  viewport: { width: 1280, height: 800, pixelRatio: 2 },
  displayMode: "browser",
} as const;

const SNAPSHOT: ContextSnapshot = {
  v: 3,
  ...FIXED,
  theme: { ...FIXED.theme },
  viewport: { ...FIXED.viewport },
  browser: "Chrome 131 · macOS",
  timezone: "America/Sao_Paulo",
  errors: [
    {
      message: "TypeError: a",
      stack: ["at f (http://localhost/app.js:1:2)"],
      at: "2026-11-06T10:00:00.000Z",
    },
    { message: "TypeError: b", stack: [], at: "2026-11-06T10:00:01.000Z" },
  ],
  requests: [
    {
      method: "GET",
      route: "/api/admin/users/:id/role",
      status: 500,
      id: "req-1",
      at: "2026-11-06T10:00:02.000Z",
    },
    {
      method: "POST",
      route: "/api/auth/login",
      status: null,
      failure: "timeout",
      at: "2026-11-06T10:00:03.000Z",
    },
  ],
};

describe("contextPayload", () => {
  test("sends every item the person left checked, with the value shown", () => {
    expect(contextPayload(SNAPSHOT, new Set())).toEqual({
      ...FIXED,
      browser: "Chrome 131 · macOS",
      timezone: "America/Sao_Paulo",
      errors: [
        {
          message: "TypeError: a",
          stack: ["at f (http://localhost/app.js:1:2)"],
          at: "2026-11-06T10:00:00.000Z",
        },
        { message: "TypeError: b", stack: [], at: "2026-11-06T10:00:01.000Z" },
      ],
      // NOTE: a request with no status goes without one, saying how it failed instead.
      requests: [
        {
          method: "GET",
          route: "/api/admin/users/:id/role",
          status: 500,
          id: "req-1",
          at: "2026-11-06T10:00:02.000Z",
        },
        {
          method: "POST",
          route: "/api/auth/login",
          failure: "timeout",
          at: "2026-11-06T10:00:03.000Z",
        },
      ],
    });
  });

  // NOTE: #551. The error service's event id goes with its error, so the admin goes from the report
  // to the full event; an error with none goes without the key.
  test("an error's event id goes with it, and only with it", () => {
    const withEvent: ContextSnapshot = {
      ...SNAPSHOT,
      errors: [
        { ...(SNAPSHOT.errors[0] as RecentError), eventId: "0f8b4c2d9a1e4e7f" },
        SNAPSHOT.errors[1] as RecentError,
      ],
    };
    expect(contextPayload(withEvent, new Set()).errors).toEqual([
      {
        message: "TypeError: a",
        stack: ["at f (http://localhost/app.js:1:2)"],
        at: "2026-11-06T10:00:00.000Z",
        eventId: "0f8b4c2d9a1e4e7f",
      },
      { message: "TypeError: b", stack: [], at: "2026-11-06T10:00:01.000Z" },
    ]);
  });

  test("an unchecked item is absent, not sent empty, and one error can be dropped alone", () => {
    const payload = contextPayload(
      SNAPSHOT,
      new Set(["browser", "error:0", "request:0", "request:1"]),
    );
    expect(payload).toEqual({
      ...FIXED,
      timezone: "America/Sao_Paulo",
      errors: [
        { message: "TypeError: b", stack: [], at: "2026-11-06T10:00:01.000Z" },
      ],
    });
    expect("browser" in payload).toBe(false);
    expect("requests" in payload).toBe(false);
  });

  // NOTE: a draft stored before the page became fixed may still list "route" as unchecked.
  test("a fixed item goes even when its key is in the unchecked list", () => {
    const payload = contextPayload(
      SNAPSHOT,
      new Set([
        "route",
        "appVersion",
        "locale",
        "theme",
        "density",
        "viewport",
        "displayMode",
      ]),
    );
    expect(payload).toMatchObject(FIXED);
  });

  test("every item the payload can carry is listed for the person to see", () => {
    expect(contextItems(SNAPSHOT).map((item) => item.key)).toEqual([
      "appVersion",
      "route",
      "locale",
      "theme",
      "density",
      "viewport",
      "displayMode",
      "browser",
      "timezone",
      "error:0",
      "error:1",
      "request:0",
      "request:1",
    ]);
  });
});

describe("takeContextSnapshot", () => {
  // NOTE: window is shared by every file of the process; a ratio left behind moved another file's
  // menu by a fraction of a pixel.
  const realRatio = Object.getOwnPropertyDescriptor(window, "devicePixelRatio");
  const realLang = document.documentElement.lang;
  afterEach(() => {
    document.documentElement.lang = realLang;
    if (realRatio) Object.defineProperty(window, "devicePixelRatio", realRatio);
    else delete (window as { devicePixelRatio?: number }).devicePixelRatio;
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.density;
  });

  test("reads the page as a route pattern, and the theme, density, language and window as set now", () => {
    localStorage.setItem("@app:theme", "auto");
    document.documentElement.dataset.theme = "light";
    document.documentElement.dataset.density = "comfortable";
    document.documentElement.lang = "pt-BR";
    Object.defineProperty(window, "devicePixelRatio", {
      value: 1.100000023841858,
      configurable: true,
    });
    const snapshot = takeContextSnapshot("/users/42", (path) =>
      path === "/users/42" ? "/users/:id" : UNKNOWN_ROUTE,
    );
    expect(snapshot).toMatchObject({
      v: 3,
      route: "/users/:id",
      locale: "pt-BR",
      theme: { choice: "auto", resolved: "light" },
      density: "comfortable",
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        pixelRatio: 1.1,
      },
      displayMode: "browser",
    });
  });

  // NOTE: storage is shared by every tab, so another tab's choice can sit there while this tab still
  // shows its own; the provider passes what this tab's ThemeProvider holds.
  test("the theme and density come from the app's state when the provider passes it, not from storage", () => {
    localStorage.setItem("@app:theme", "dark");
    document.documentElement.dataset.density = "comfortable";
    const snapshot = takeContextSnapshot("/", undefined, {
      theme: { choice: "light", resolved: "light" },
      density: "compact",
    });
    expect(snapshot.theme).toEqual({ choice: "light", resolved: "light" });
    expect(snapshot.density).toBe("compact");
  });

  test("a theme chosen by hand is reported as chosen", () => {
    localStorage.setItem("@app:theme", "dark");
    document.documentElement.dataset.theme = "dark";
    expect(takeContextSnapshot("/").theme).toEqual({
      choice: "dark",
      resolved: "dark",
    });
  });
});

describe("routePattern", () => {
  const routes = createRoutesFromChildren(
    <>
      <Route path="/" />
      <Route path="/spaces/:spaceId">
        <Route index />
        <Route path="rooms/:roomId" />
      </Route>
      <Route path="/files/*" />
      <Route path="*" />
    </>,
  );

  test.each([
    ["/", "/"],
    ["/spaces/abc123", "/spaces/:spaceId"],
    ["/spaces/abc123/rooms/tok_9f8e7d", "/spaces/:spaceId/rooms/:roomId"],
    ["/files/a/b", "/files/*"],
    ["/nowhere/secret-token", UNKNOWN_ROUTE],
  ])("%s is reported as %s", (path, pattern) => {
    expect(routePatternIn(routes, path)).toBe(pattern);
  });

  test("no route at all is unknown", () => {
    expect(routePatternIn([], "/x")).toBe(UNKNOWN_ROUTE);
  });

  test("the app's own table names its routes and leaves the catch-all unknown", () => {
    expect(routePattern("/settings/profile")).toBe("/settings/profile");
    expect(routePattern("/admin/bug-reports/destinations")).toBe(
      "/admin/bug-reports/destinations",
    );
    expect(routePattern("/admin")).toBe("/admin");
    expect(routePattern("/reset/abcdef0123456789")).toBe(UNKNOWN_ROUTE);
  });
});

describe("describeBrowser", () => {
  test.each([
    [
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Chrome 131 · macOS",
    ],
    [
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      "Edge 131 · Windows",
    ],
    [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      "Safari 18 · iOS",
    ],
    [
      "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
      "Firefox 132 · Linux",
    ],
  ])("%s", (ua, expected) => {
    expect(describeBrowser(ua)).toBe(expected);
  });

  test("never returns the raw user agent", () => {
    const ua = "SomethingCustom/1.0 (private build 7f3a)";
    expect(describeBrowser(ua)).not.toContain("7f3a");
  });
});

describe("recent activity", () => {
  // NOTE: another file's module can poll the API through the real client at load, and with no
  // server those requests fail into the same buffer.
  beforeEach(clearRecentActivity);
  afterEach(() => {
    clearRecentActivity();
    pauseRecentActivity(false);
  });

  function answering(response: Response | Error): typeof fetch {
    return Object.assign(
      async () => {
        if (response instanceof Error) throw response;
        return response;
      },
      { preconnect: fetch.preconnect },
    ) as typeof fetch;
  }

  async function call(
    response: Response | Error,
    url: string,
    method = "GET",
  ): Promise<void> {
    await recordingFetch(answering(response))(`http://localhost${url}`, {
      method,
    }).catch(() => {});
  }

  // NOTE: Codex r5 on #1015. A request started before another account signed in (the buffer cleared)
  // that fails after it was the previous person's, answered or not.
  test("a request started before the recent activity was cleared is not recorded when it fails after", async () => {
    let answer: (response: Response) => void = () => {};
    const pendingAnswer = recordingFetch(
      (() =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })) as unknown as typeof fetch,
    )("http://localhost/api/admin/users", { method: "GET" });
    clearRecentActivity();
    answer(new Response(null, { status: 500 }));
    await pendingAnswer;
    let fail: (error: unknown) => void = () => {};
    const pendingFailure = recordingFetch(
      (() =>
        new Promise<Response>((_resolve, reject) => {
          fail = reject;
        })) as unknown as typeof fetch,
    )("http://localhost/api/admin/users", { method: "GET" });
    clearRecentActivity();
    fail(new TypeError("Failed to fetch"));
    await pendingFailure.catch(() => {});
    expect(recentRequests()).toEqual([]);
  });

  test("names a failed request by method and API route pattern, never by its path or query", async () => {
    await call(
      new Response(null, { status: 500, headers: { "x-request-id": "req-9" } }),
      "/api/admin/users/42/role?token=abc",
      "patch",
    );
    expect(recentRequests()).toEqual([
      {
        method: "PATCH",
        route: "/api/admin/users/:id/role",
        status: 500,
        id: "req-9",
        at: expect.any(String),
      },
    ]);
  });

  // NOTE: #556. Only the panel's own POST (preview and send) is left out; a 404 on the reports screen
  // is the app failing like any other route.
  test("a failed read of a report is kept, the panel's own post is not", async () => {
    const withId = (status: number) =>
      new Response(null, { status, headers: { "x-request-id": "req-r" } });
    await call(withId(404), "/api/v1/bug-reports/987654");
    await call(withId(500), "/api/v1/bug-reports");
    await call(withId(500), "/api/v1/bug-reports/42/messages", "POST");
    await call(withId(503), "/api/v1/bug-reports/", "POST");
    await call(withId(500), "/api/v1/bug-reports", "post");
    expect(recentRequests().map((r) => [r.method, r.route, r.status])).toEqual([
      ["GET", "/api/v1/bug-reports/:id", 404],
      ["GET", "/api/v1/bug-reports", 500],
      ["POST", "/api/v1/bug-reports/:id/messages", 500],
    ]);
  });

  test("a request with no answer is kept as such, a timeout apart, and one the app cancelled is not", async () => {
    await call(new TypeError("Failed to fetch"), "/api/auth/me");
    await call(
      new DOMException("signal timed out", "TimeoutError"),
      "/api/auth/me",
    );
    await call(new DOMException("aborted", "AbortError"), "/api/auth/me");
    expect(
      recentRequests().map(({ status, failure }) => ({ status, failure })),
    ).toEqual([
      { status: null, failure: "no_response" },
      { status: null, failure: "timeout" },
    ]);
  });

  test("ignores successful requests and the panel's own calls, and a path no route claims is unknown", async () => {
    await call(new Response(null, { status: 200 }), "/api/auth/me");
    await call(
      new Response(null, { status: 400 }),
      "/api/v1/bug-reports?preview=true",
      "POST",
    );
    await call(new Response(null, { status: 404 }), "/api/nowhere/abc");
    expect(recentRequests().map((r) => r.route)).toEqual([UNKNOWN_ROUTE]);
  });

  test("keeps only the latest requests and the latest errors", async () => {
    for (let i = 0; i < RECENT_REQUESTS_MAX + 2; i++) {
      await call(
        new Response(null, {
          status: 500,
          headers: { "x-request-id": `req-${i}` },
        }),
        "/api/auth/me",
      );
    }
    expect(recentRequests().map((r) => r.id)).toEqual(
      Array.from({ length: RECENT_REQUESTS_MAX }, (_, i) => `req-${i + 2}`),
    );
    for (let i = 0; i < RECENT_ERRORS_MAX + 2; i++) {
      recordException(new Error(`error ${i}`));
    }
    expect(recentErrors().map((e) => e.message)).toEqual(
      Array.from({ length: RECENT_ERRORS_MAX }, (_, i) => `error ${i + 2}`),
    );
  });

  test("nothing is recorded while the panel is open", async () => {
    pauseRecentActivity(true);
    recordException(new Error("from the panel"));
    await call(new Response(null, { status: 500 }), "/api/auth/me");
    expect(recentErrors()).toEqual([]);
    expect(recentRequests()).toEqual([]);
    pauseRecentActivity(false);
    recordException(new Error("from the page"));
    expect(recentErrors().map((e) => e.message)).toEqual(["from the page"]);
  });

  test("an exception keeps its message, scrubbed and cut short, and the first frames of its stack without queries", () => {
    const error = new Error(
      `Profile of ana.silva@example.com failed with token eyJhbGciOiJIUzI1NiJ9abc123 ${"x".repeat(400)}`,
    );
    error.stack = [
      `Error: ${error.message}`,
      ...Array.from(
        { length: ERROR_STACK_LINES_MAX + 3 },
        (_, i) =>
          `    at render${i} (http://localhost/index-a1b2.js?v=3f9a8b7c6d5e4f3a2b1c#x:${i}:7)`,
      ),
    ].join("\n");
    recordException(error);
    const [kept] = recentErrors();
    expect(kept?.message).toStartWith(
      `Profile of ${REDACTED} failed with token ${REDACTED} `,
    );
    expect(kept?.message).toHaveLength(ERROR_MESSAGE_MAX);
    expect(kept?.stack).toHaveLength(ERROR_STACK_LINES_MAX);
    expect(kept?.stack[0]).toBe(
      "at render0 (http://localhost/index-a1b2.js:0:7)",
    );
  });

  test("a string rejection and an object rejection are kept without a stack", () => {
    recordException("plain text failure");
    recordException({ some: "object" });
    expect(recentErrors()).toEqual([
      { message: "plain text failure", stack: [], at: expect.any(String) },
      {
        message: "Unhandled promise rejection",
        stack: [],
        at: expect.any(String),
      },
    ]);
  });
});

// NOTE: #556. The scrubbers backtrack, so a message of 100k characters with no "@" took seconds
// inside the global error handler before the cut; it is cut before them now.
describe("recordException on a huge message", () => {
  beforeEach(clearRecentActivity);
  test("keeps 300 characters and does not freeze the page", () => {
    const start = performance.now();
    recordException(new Error("a".repeat(100_000)));
    expect(performance.now() - start).toBeLessThan(500);
    expect(recentErrors()[0]?.message).toHaveLength(300);
  });

  // NOTE: the cut can split an email or a token, and redacting what comes before it pulls that head
  // inside the 300 characters kept.
  test.each([
    [`${"a1".repeat(995)} bob@example.com`, `${REDACTED} ${REDACTED}`],
    [`${"a1".repeat(995)},bob@example.com`, `${REDACTED},${REDACTED}`],
    [`${"a1".repeat(995)} ${"9f".repeat(20)}`, `${REDACTED} ${REDACTED}`],
    [
      `${"a1".repeat(995)} eyJhbGciOi.eyJzdWIi.abcdefgh`,
      `${REDACTED} ${REDACTED}`,
    ],
    [
      `${"a1".repeat(990)} very.private.person@example.com`,
      `${REDACTED} ${REDACTED}`,
    ],
  ])("a value the cut splits goes as removed (%#)", (message, expected) => {
    recordException(new Error(message));
    expect(recentErrors()[0]?.message).toBe(expected);
  });

  test("a word the cut splits that holds nothing to remove is kept", () => {
    recordException(new Error(`${"a1".repeat(995)} ${"x".repeat(5000)}`));
    expect(recentErrors()[0]?.message).toBe(`${REDACTED} ${"x".repeat(9)}`);
  });

  test("a message the cut does not reach keeps its last word", () => {
    recordException(new Error("Upload failed at step 3b"));
    expect(recentErrors()[0]?.message).toBe("Upload failed at step 3b");
  });

  test("a stack line the cut splits keeps no head of the value", () => {
    const [line] = stackLines(
      `Error: x\n    at f (http://localhost/${"a1".repeat(985)}/bob@example.com:1:2)`,
    );
    expect(line).not.toContain("bob");
  });
});

describe("scrubText", () => {
  test.each([
    ["mail to bob+x@mail.example.org now", `mail to ${REDACTED} now`],
    ["hex deadbeef0123456789abcdef01 end", `hex ${REDACTED} end`],
    [
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0 end",
      `jwt ${REDACTED} end`,
    ],
    // NOTE: #556. A payload and a signature shorter than 20 characters go with the header.
    [
      "com eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJhMTg3 e",
      `com ${REDACTED} e`,
    ],
  ])("%s", (input, expected) => {
    expect(scrubText(input)).toBe(expected);
  });

  // NOTE: Codex r7 on #1015. An invite's token goes even with no digit in it, in the page's path,
  // the API's and an encoded redirect.
  test("drops an invite's token wherever its link appears", () => {
    const token = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-";
    expect(scrubText(`failed at /convite/${token} now`)).toBe(
      "failed at /convite/[token] now",
    );
    expect(scrubText(`GET /api/auth/invites/${token} 404`)).toBe(
      "GET /api/auth/invites/[token] 404",
    );
    expect(
      scrubText(`login?redirect=%2Fconvite%2F${token}`).includes(token),
    ).toBe(false);
  });

  // NOTE: a long name with no digit is a function or a component, which the stack needs.
  test("keeps a long identifier with no digit and short ids", () => {
    const text = "at handleSubmitProfileFormValues (app.js:1:2) id 12345";
    expect(scrubText(text)).toBe(text);
  });
});

describe("stackLines", () => {
  test("Firefox and Safari frames are kept, the message line is not", () => {
    expect(
      stackLines(
        "TypeError: x is undefined\nrender@http://localhost/app.js?t=1:3:4\n@http://localhost/app.js:5:6",
      ),
    ).toEqual([
      "render@http://localhost/app.js:3:4",
      "@http://localhost/app.js:5:6",
    ]);
  });
});

// NOTE: Codex r14. A query can carry a colon (a URL in a parameter), and stopping there kept the rest.
describe("stack queries", () => {
  test.each([
    [
      "    at f (http://localhost/app.js?next=https://private.example/customer/alice:12:3:10:4)",
      "at f (http://localhost/app.js:10:4)",
    ],
    [
      "render@http://localhost/app.js?next=https://private.example/alice:7:2",
      "render@http://localhost/app.js:7:2",
    ],
    [
      "    at g (http://localhost/app.js#frag:with:colons:3:9)",
      "at g (http://localhost/app.js:3:9)",
    ],
    [
      "    at h (http://localhost/app.js?q=private:secret)",
      "at h (http://localhost/app.js)",
    ],
  ])("%s", (line, expected) => {
    expect(stackLines(line)).toEqual([expected]);
  });
});

describe("apiRoutePattern", () => {
  test("a fixed segment beats a parameter, and a different length never matches", () => {
    const patterns = ["/api/x/:id", "/api/x/new", "/api/x/:id/y"];
    expect(apiRoutePatternIn(patterns, "/api/x/new")).toBe("/api/x/new");
    expect(apiRoutePatternIn(patterns, "/api/x/abc")).toBe("/api/x/:id");
    expect(apiRoutePatternIn(patterns, "/api/x/abc/y")).toBe("/api/x/:id/y");
    expect(apiRoutePatternIn(patterns, "/api/x")).toBe(UNKNOWN_ROUTE);
  });

  test("the generated list carries the API's own routes", () => {
    expect(API_ROUTE_PATTERNS).toContain("/api/auth/me");
    expect(API_ROUTE_PATTERNS).toContain("/api/admin/users/:id/role");
  });
});
