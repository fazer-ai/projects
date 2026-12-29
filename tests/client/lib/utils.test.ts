import { afterEach, describe, expect, test } from "bun:test";
import i18n from "@/client/lib/i18n";
import { ApiError, unwrap } from "@/client/lib/tasks";
import {
  apiErrorMessage,
  cn,
  errorMessage,
  failureParts,
  formatDate,
  formatDateTime,
  formatRelativeTime,
  generateId,
  isSafeHttpUrl,
} from "@/client/lib/utils";

describe("cn", () => {
  test("joins strings and drops falsy values", () => {
    expect(cn("a", undefined, null, false, "b")).toBe("a b");
  });

  test("keeps only the truthy keys of an object", () => {
    expect(cn("base", { active: true, disabled: false })).toBe("base active");
  });
});

const ISO = "2026-03-07T15:30:00.000Z";

describe("formatDate / formatDateTime", () => {
  test("formats in the given locale", () => {
    // Asserting the ordering of the parts rather than the exact glyphs: those
    // depend on the ICU data Bun ships, the locale rule does not.
    expect(formatDate(ISO, "en-US")).toMatch(/Mar/);
    expect(formatDate(ISO, "pt-BR")).toMatch(/mar/);
    expect(formatDate(ISO, "pt-BR")).not.toBe(formatDate(ISO, "en-US"));
  });

  test("formatDateTime includes a time, formatDate does not", () => {
    expect(formatDateTime(ISO, "en-US")).toMatch(/\d{1,2}:\d{2}/);
    expect(formatDate(ISO, "en-US")).not.toMatch(/\d{1,2}:\d{2}/);
  });

  // NOTE: Codex r3 on #1004. A zone this browser's time-zone data does not know threw in the middle of
  // a render; it falls back to the browser's own zone.
  test("formatDate reads the day in the zone it is given, and in the local one when it knows none", () => {
    const late = "2027-01-04T11:00:00.000Z";
    expect(formatDate(late, "en-US", "Pacific/Kiritimati")).toBe("Jan 5, 2027");
    expect(formatDate(late, "en-US", "Pacific/Pago_Pago")).toBe("Jan 4, 2027");
    expect(formatDate(late, "en-US", "Mars/Olympus_Mons")).toBe(
      formatDate(late, "en-US"),
    );
  });

  test("formatDateTime with a zone the runtime does not know falls back to the local zone, named", () => {
    const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(formatDateTime(ISO, "en-US", "Mars/Olympus_Mons")).toBe(
      `${formatDateTime(ISO, "en-US")} (${local})`,
    );
    expect(formatDateTime(ISO, "en-US", "Asia/Tokyo")).toMatch(/12:30/);
  });

  test("accepts a Date as well as an ISO string", () => {
    expect(formatDate(new Date(ISO), "en-US")).toBe(formatDate(ISO, "en-US"));
  });

  test.each([
    ["null", null],
    ["undefined", undefined],
    ["empty string", ""],
    ["garbage", "not-a-date"],
  ])("returns a dash for %s instead of Invalid Date", (_label, value) => {
    expect(formatDate(value, "en-US")).toBe("-");
    expect(formatDateTime(value, "en-US")).toBe("-");
    expect(formatRelativeTime(value, "en-US")).toBe("-");
  });
});

describe("formatRelativeTime", () => {
  const at = (ms: number) => new Date(Date.now() + ms);

  test.each([
    ["seconds in the past", -30_000, /30 seconds ago/],
    ["minutes in the past", -5 * 60_000, /5 minutes ago/],
    ["hours in the past", -3 * 3_600_000, /3 hours ago/],
    ["days in the past", -2 * 86_400_000, /2 days ago/],
    ["months in the past", -60 * 86_400_000, /2 months ago/],
    ["the future", 3 * 3_600_000, /in 3 hours/],
  ])("renders %s", (_label, offset, expected) => {
    expect(formatRelativeTime(at(offset), "en-US")).toMatch(expected);
  });

  test("uses the requested language", () => {
    expect(formatRelativeTime(at(-5 * 86_400_000), "pt-BR")).toMatch(/dias/);
  });

  test("picks the unit's own wording when the locale has one", () => {
    // numeric: "auto" is what turns "1 day ago" into "yesterday", and gives
    // pt-BR its own "anteontem" for two days back.
    expect(formatRelativeTime(at(-86_400_000), "en-US")).toBe("yesterday");
    expect(formatRelativeTime(at(-2 * 86_400_000), "pt-BR")).toBe("anteontem");
  });
});

describe("isSafeHttpUrl", () => {
  test.each([
    "http://example.com",
    "https://example.com/path?q=1",
    "https://sub.example.com:8443",
  ])("accepts %s", (value) => {
    expect(isSafeHttpUrl(value)).toBe(true);
  });

  test.each([
    // The reason this helper exists: a scheme that executes.
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    // Relative and protocol-relative hrefs are not absolute http(s).
    "/settings/profile",
    "//example.com",
    "example.com",
    "",
  ])("rejects %s", (value) => {
    expect(isSafeHttpUrl(value)).toBe(false);
  });

  test.each([
    ["null", null],
    ["undefined", undefined],
  ])("rejects %s", (_label, value) => {
    expect(isSafeHttpUrl(value)).toBe(false);
  });
});

// NOTE: fazer-ai/projects#62. A failed request whose body carried no message used to surface as a
// bare "HTTP 503" (or the English body a 5xx carries) in a toast. Checked in both languages, against
// the real catalogues, for every way the infrastructure fails a request.
const en = i18n.getFixedT("en");
const ptBR = i18n.getFixedT("pt-BR");
// NOTE: what Eden resolves for a request nobody answered: status 503, the fetch's TypeError.
const NETWORK = { status: 503, value: new TypeError("Failed to fetch") };
const UNAVAILABLE = {
  status: 503,
  value: { error: "Service temporarily unavailable" },
};
const RATE_LIMITED = {
  status: 429,
  value: { error: "Rate limit exceeded. Please try again later." },
};
const FAILURES: [label: string, error: { status: unknown; value: unknown }][] =
  [
    ["a 500", { status: 500, value: { error: "Something went wrong" } }],
    [
      "a 500 with a stack trace (development)",
      {
        status: 500,
        value: { error: "Error: boom\n    at handler (src/x.ts:1:1)" },
      },
    ],
    [
      "a proxy's 502 page",
      { status: 502, value: "<html>502 Bad Gateway</html>" },
    ],
    [
      "a 503",
      { status: 503, value: { error: "Service temporarily unavailable" } },
    ],
    ["an empty 503", { status: 503, value: "" }],
    ["an empty 504", { status: 504, value: "" }],
    ["a network failure", NETWORK],
  ];
const RAW =
  /HTTP \d{3}|Something went wrong$|Service temporarily|Rate limit exceeded|Bad Gateway|Failed to fetch|at handler/;

describe("apiErrorMessage", () => {
  test("uses the API's own message when the body carries one", () => {
    expect(
      apiErrorMessage(
        en,
        { status: 409, value: { error: "Handle is already taken" } },
        "x",
      ),
    ).toBe("Handle is already taken");
    expect(
      apiErrorMessage(
        ptBR,
        { status: 404, value: { error: "Tarefa não encontrada" } },
        "x",
      ),
    ).toBe("Tarefa não encontrada");
  });

  test.each([
    ["no error at all", null],
    [
      "a validation report",
      { status: 422, value: { type: "validation", on: "body" } },
    ],
    ["an empty message", { status: 400, value: { error: "" } }],
    ["a 400 with no body", { status: 400, value: "" }],
  ])("falls back on %s", (_label, error) => {
    expect(apiErrorMessage(en, error, "fallback")).toBe("fallback");
  });

  test.each(FAILURES)(
    "%s shows a translated line that says what to do, never the body",
    (_label, error) => {
      for (const t of [en, ptBR]) {
        const message = apiErrorMessage(t, error, "fallback");
        expect(message).not.toMatch(RAW);
        expect(message).not.toBe("fallback");
        expect(message).toMatch(/try again|tente de novo/i);
      }
      expect(apiErrorMessage(ptBR, error, "x")).not.toBe(
        apiErrorMessage(en, error, "x"),
      );
    },
  );

  test("tells a network failure from a server one", () => {
    expect(apiErrorMessage(en, NETWORK, "x")).toBe(
      "Could not reach the server. Check your connection and try again.",
    );
    expect(apiErrorMessage(ptBR, UNAVAILABLE, "x")).toBe(
      "O servidor está indisponível no momento. Tente de novo em alguns instantes.",
    );
  });
});

// NOTE: <GlobalApiToasts> already says "Too many requests. Wait a moment and try again." for every
// 429, so the screen says what failed in its own words instead of repeating that line, and never
// the server's English body.
test("a 429 gets the screen's own fallback, never the body", () => {
  let thrown: unknown;
  try {
    unwrap({ data: null, error: RATE_LIMITED });
  } catch (e) {
    thrown = e;
  }
  for (const t of [en, ptBR]) {
    expect(apiErrorMessage(t, RATE_LIMITED, "Could not save.")).toBe(
      "Could not save.",
    );
    expect(errorMessage(t, thrown, "Could not save.")).toBe("Could not save.");
  }
});

// NOTE: fazer-ai/projects#1417. The toast finds these texts by what they say, so a catalog whose parts
// drift from the whole sentence would put it back in one piece.
describe("failureParts", () => {
  test.each(FAILURES)(
    "%s is split in what happened and what to do, with nothing lost",
    (_label, error) => {
      for (const t of [en, ptBR]) {
        const whole = apiErrorMessage(t, error, "x");
        const { message, description } = failureParts(t, whole);
        expect(`${message} ${description}`).toBe(whole);
        expect(description).toMatch(/try again|tente de novo/i);
      }
    },
  );

  test("any other text is a message alone", () => {
    expect(failureParts(en, "Saved. Thank you.")).toEqual({
      message: "Saved. Thank you.",
    });
  });
});

describe("errorMessage", () => {
  // NOTE: what `unwrap` throws for each of the failures above.
  test.each(FAILURES)(
    "%s, thrown by `unwrap`, never shows the body",
    (_label, error) => {
      let thrown: unknown;
      try {
        unwrap({ data: null, error });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(ApiError);
      for (const t of [en, ptBR]) {
        const message = errorMessage(t, thrown, "fallback");
        expect(message).not.toMatch(RAW);
        expect(message).toMatch(/try again|tente de novo/i);
      }
    },
  );

  test("keeps the message a service wrote for a 422 or a 404", () => {
    const refuse = (status: number, text: string) => {
      try {
        unwrap({ data: null, error: { status, value: { error: text } } });
      } catch (e) {
        return e;
      }
    };
    expect(errorMessage(ptBR, refuse(422, "Título obrigatório"), "x")).toBe(
      "Título obrigatório",
    );
    expect(errorMessage(en, refuse(404, "Task not found"), "x")).toBe(
      "Task not found",
    );
  });

  test("uses the screen's own fallback for a 4xx with no message and for anything but an ApiError", () => {
    expect(errorMessage(en, new ApiError(400), "Could not save.")).toBe(
      "Could not save.",
    );
    expect(errorMessage(en, new ApiError(422, null), "Could not save.")).toBe(
      "Could not save.",
    );
    expect(
      errorMessage(en, new TypeError("x is undefined"), "Could not save."),
    ).toBe("Could not save.");
    expect(errorMessage(en, "boom", "Could not save.")).toBe("Could not save.");
  });

  // NOTE: fazer-ai/projects#124. An answer that ARRIVED and could not be read is the server's fault:
  // "check your connection" is only for a request nobody answered.
  test.each([
    ["an empty body", null],
    ["a plain-text body (Eden hands it over as a string)", "ok"],
    ["a proxy's HTML page", "<html>proxy</html>"],
    ["a JSON number", 42],
    ["a JSON boolean", true],
    ["an { error }", { error: "Unauthorized" }],
  ])("`unwrap` refuses %s on a 2xx as an unreadable answer", (_label, data) => {
    let thrown: unknown;
    try {
      unwrap({ data, error: null, status: 200 } as never);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).unreadable).toBe(true);
    expect((thrown as ApiError).status).toBe(200);
    for (const [t, server, connection] of [
      [
        en,
        "Something went wrong on the server. Try again in a few moments.",
        /connection/,
      ],
      [
        ptBR,
        "Algo deu errado no servidor. Tente de novo em alguns instantes.",
        /conexão/,
      ],
    ] as const) {
      const message = errorMessage(t, thrown, "fallback");
      expect(message).toBe(server);
      expect(message).not.toMatch(connection);
    }
  });

  test("`unwrap` still hands over a JSON object or array", () => {
    expect(
      unwrap({ data: { data: [] }, error: null } as never) as unknown,
    ).toEqual({
      data: [],
    });
    expect(unwrap({ data: [], error: null } as never) as unknown).toEqual([]);
  });

  test("a JSON body Eden could not parse (a SyntaxError) is the server's fault too", () => {
    const parse = new SyntaxError("Unexpected end of JSON input");
    expect(errorMessage(en, parse, "Could not save.")).toBe(
      "Something went wrong on the server. Try again in a few moments.",
    );
    expect(errorMessage(ptBR, parse, "x")).toBe(
      "Algo deu errado no servidor. Tente de novo em alguns instantes.",
    );
  });

  test("`unwrap` reports a request nobody answered as status 0, not Eden's 503", () => {
    let thrown: unknown;
    try {
      unwrap({ data: null, error: NETWORK });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).status).toBe(0);
  });
});

// NOTE: review found that ApiKeyCreateModal and the agent-creation form both called
// `crypto.randomUUID()` directly for their Idempotency-Key. It requires a secure context (HTTPS or
// localhost) and is simply absent otherwise (e.g. a dev server reached over plain HTTP by its LAN
// IP), so the call throws synchronously and, sitting outside any try/catch in a submit handler,
// left Create silently doing nothing. This is the fallback both were moved onto.
describe("generateId", () => {
  const original = crypto.randomUUID;
  afterEach(() => {
    crypto.randomUUID = original;
  });

  test("uses crypto.randomUUID when available", () => {
    crypto.randomUUID = (() =>
      "11111111-1111-4111-8111-111111111111") as typeof crypto.randomUUID;
    expect(generateId()).toBe("11111111-1111-4111-8111-111111111111");
  });

  test("falls back to a random string when randomUUID is unavailable, instead of throwing", () => {
    // @ts-expect-error simulating a non-secure context, where the method does not exist at all
    crypto.randomUUID = undefined;
    let id = "";
    expect(() => {
      id = generateId();
    }).not.toThrow();
    expect(id.length).toBeGreaterThan(0);
  });
});
