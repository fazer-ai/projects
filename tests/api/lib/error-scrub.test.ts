import { describe, expect, test } from "bun:test";
import { scrubErrorEvent, scrubFile, stripQuery } from "@/api/lib/error-scrub";

// NOTE: the shape the SDKs hand to beforeSend when every collector is on: what a future SDK
// version, or an integration someone turns back on, would put in an event.
const fullEvent = () => ({
  exception: {
    values: [
      {
        type: "Error",
        value: "boom",
        // NOTE: what a stackless browser error gets: the page URL as its only frame.
        stacktrace: {
          frames: [
            {
              filename: "https://app.example/oauth/consent?req=FrameReq",
              abs_path: "https://app.example/oauth/consent?req=FrameReq",
            },
          ],
        },
      },
    ],
  },
  release: "app@1.2.3",
  environment: "production",
  tags: { path: "/api/x" },
  request: {
    method: "POST",
    url: "https://app.example/api/x?token=QueryTok#frag",
    query_string: "token=QueryTok",
    headers: { Authorization: "Bearer BearerTok", Cookie: "session=CookieV" },
    cookies: { session: "CookieV" },
    data: { password: "Pw-1", email: "who@example.com" },
    env: { REMOTE_ADDR: "203.0.113.9" },
  },
  user: {
    id: "u_1",
    email: "who@example.com",
    username: "who",
    ip_address: "203.0.113.9",
  },
  breadcrumbs: [{ category: "console", message: "login who@example.com" }],
  // NOTE: where the SDK puts a rejected plain object's properties.
  extra: { __serialized__: { password: "Pw-1", token: "ExtraTok" } },
});

describe("scrubErrorEvent", () => {
  test("keeps the exception, release, environment and tags", () => {
    const out = scrubErrorEvent(fullEvent());
    expect(out.exception.values[0]?.value).toBe("boom");
    expect(out.release).toBe("app@1.2.3");
    expect(out.environment).toBe("production");
    expect(out.tags).toEqual({ path: "/api/x" });
  });

  test("no secret, cookie, email or client IP survives anywhere in the event", () => {
    const json = JSON.stringify(scrubErrorEvent(fullEvent()));
    for (const leak of [
      "QueryTok",
      "BearerTok",
      "CookieV",
      "Pw-1",
      "who@example.com",
      "203.0.113.9",
      "frag",
      "ExtraTok",
      "FrameReq",
    ]) {
      expect(json).not.toContain(leak);
    }
  });

  test("the request keeps only the method and the origin of the URL", () => {
    expect(scrubErrorEvent(fullEvent()).request as unknown).toEqual({
      method: "POST",
      url: "https://app.example",
    });
  });

  test("the user keeps only the id, and tells the service not to infer an IP", () => {
    expect(scrubErrorEvent(fullEvent()).user as unknown).toEqual({
      id: "u_1",
      ip_address: null,
    });
  });

  test("an event without a signed-in user still blocks IP inference", () => {
    const event: { user?: unknown } = {};
    expect(scrubErrorEvent(event).user).toEqual({ ip_address: null });
  });

  test("breadcrumbs and extra are dropped", () => {
    const out = scrubErrorEvent(fullEvent());
    expect("breadcrumbs" in out).toBe(false);
    expect("extra" in out).toBe(false);
  });
});

test("a frame with the address of the page keeps the origin, and one with a script its file", () => {
  const frame = scrubErrorEvent(fullEvent()).exception.values[0]?.stacktrace
    .frames[0];
  expect(frame).toEqual({
    filename: "https://app.example",
    abs_path: "https://app.example",
  });
  expect(scrubFile("https://app.example/build/index-ab12.js?v=1")).toBe(
    "https://app.example/build/index-ab12.js",
  );
  expect(scrubFile("/app/src/index.ts")).toBe("/app/src/index.ts");
});

describe("stripQuery", () => {
  test("cuts at the first ? or #", () => {
    expect(stripQuery("/a?b=1#c")).toBe("/a");
    expect(stripQuery("/a#c?b")).toBe("/a");
    expect(stripQuery("/a")).toBe("/a");
  });
});

describe("the message of an error", () => {
  const messageOf = (type: string, value: string) =>
    scrubErrorEvent({ exception: { values: [{ type, value }] } }).exception
      .values[0]?.value;

  test("is kept for the app's own throws, without the addresses in it", () => {
    expect(messageOf("Error", "no seat for Ana <ana@example.com>, retry")).toBe(
      "no seat for Ana <(email)>, retry",
    );
  });

  test("is kept, up to the detail, for a class the app wrote", () => {
    expect(messageOf("OidcSignInError", "Code exchange refused")).toBe(
      "Code exchange refused",
    );
    expect(messageOf("MailDeliveryError", "SMTP send failed: Ana")).toBe(
      "SMTP send failed: (withheld)",
    );
  });

  test("goes up to the first colon, quote or line, where the detail starts", () => {
    expect(messageOf("Error", 'cannot read "Spoken words"')).toBe(
      "cannot read: (withheld)",
    );
    expect(messageOf("Error", "failed\nSpoken words")).toBe(
      "failed: (withheld)",
    );
    expect(messageOf("Error", "no person 'Ana' here")).toBe(
      "no person: (withheld)",
    );
    expect(messageOf("Error", ": Spoken words")).toBe("(message withheld)");
  });

  test("goes up to a single quote, and an apostrophe is not one", () => {
    expect(
      messageOf(
        "TypeError",
        "Cannot create property 'x' on string 'I don't know Ana'",
      ),
    ).toBe("Cannot create property: (withheld)");
    expect(messageOf("Error", "refused 'Ana: secret'")).toBe(
      "refused: (withheld)",
    );
    expect(messageOf("Error", "the file can't be read")).toBe(
      "the file can't be read",
    );
  });

  test("keeps the name of the code the engine quotes", () => {
    const text = "Cannot read properties of undefined (reading 'id')";
    expect(messageOf("TypeError", text)).toBe(text);
    expect(messageOf("Error", "failed while reading 'Ana.pdf' now")).toBe(
      "failed while reading: (withheld)",
    );
  });

  test("is withheld for a thrown value that is no error, in every copy of it", () => {
    const out = scrubErrorEvent({
      message: "Spoken words",
      logentry: { message: "Spoken words" },
      exception: { values: [{ type: "Error", value: "Spoken words" }] },
    });
    expect(JSON.stringify(out)).not.toContain("Spoken");
    expect(out.exception.values[0]?.value).toBe("(message withheld)");
  });

  test("is withheld for any other class, a rejected string included", () => {
    for (const type of ["AI_APICallError", "error", "UnhandledRejection"])
      expect(messageOf(type, "Spoken words")).toBe("(message withheld)");
  });
});
