import { describe, expect, test } from "bun:test";
import { scrubErrorEvent, stripQuery } from "@/api/lib/error-scrub";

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

  test("the request keeps only the method and the URL without query or fragment", () => {
    expect(scrubErrorEvent(fullEvent()).request as unknown).toEqual({
      method: "POST",
      url: "https://app.example/api/x",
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

test("stack frames keep their path without the query", () => {
  const frame = scrubErrorEvent(fullEvent()).exception.values[0]?.stacktrace
    .frames[0];
  expect(frame).toEqual({
    filename: "https://app.example/oauth/consent",
    abs_path: "https://app.example/oauth/consent",
  });
});

describe("stripQuery", () => {
  test("cuts at the first ? or #", () => {
    expect(stripQuery("/a?b=1#c")).toBe("/a");
    expect(stripQuery("/a#c?b")).toBe("/a");
    expect(stripQuery("/a")).toBe("/a");
  });

  // NOTE: fazer-ai/projects#650. An invite's page keeps its token in the path, which a browser error
  // report would carry as the page's address.
  test("replaces an invite's token in the path it keeps", () => {
    const token = "x".repeat(43);
    expect(stripQuery(`https://app.example/convite/${token}?a=1`)).toBe(
      "https://app.example/convite/[token]",
    );
  });
});
