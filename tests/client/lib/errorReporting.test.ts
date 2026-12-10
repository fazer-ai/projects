import { afterEach, describe, expect, test } from "bun:test";
import {
  setErrorReportingUser,
  startErrorReporting,
  stopErrorReporting,
} from "@/client/lib/errorReporting";
import {
  clearRecentActivity,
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

const throwUncaught = (message: string) => {
  const error = new Error(message);
  window.dispatchEvent(new ErrorEvent("error", { error, message }));
};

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
    expect(event.exception.values.at(-1)?.value).toBe("probe client boom");
    expect(event.release).toBe("app@1.2.3");
    expect(event.environment).toBe("production");
    expect(event.user).toEqual({ id: "u_42", ip_address: null });
    expect(event.breadcrumbs).toBeUndefined();
  });

  test("a built bundle reports its own release, not the one /me names", async () => {
    // NOTE: an old shell after a deploy: /me answers from the new server, the code is the old one.
    globalThis.fetch = recordingFetch;
    await startErrorReporting(cfg, undefined, "app@1.2.2");
    throwUncaught("probe client old shell");
    await stopErrorReporting();
    expect(events().map((e) => e.release)).toEqual(["app@1.2.2"]);
  });

  test("a download that fails leaves reporting off without throwing, and is not retried", async () => {
    globalThis.fetch = recordingFetch;
    let attempts = 0;
    const failing = async () => {
      attempts += 1;
      throw new TypeError("Failed to fetch dynamically imported module");
    };
    await startErrorReporting(cfg, failing);
    // NOTE: a second /me answer in the same page load, as a refresh produces.
    await startErrorReporting(cfg, failing);
    throwUncaught("probe client sdk down");
    await stopErrorReporting();
    expect(attempts).toBe(1);
    expect(sent).toHaveLength(0);
  });
  // NOTE: fazer-ai/projects#654 (Codex r1 on #1015). The SDK's global handler is called the way a
  // browser calls it. Either it or the recent-errors listener can run first.
  const browserOnError = (error: Error) =>
    (
      window.onerror as unknown as (
        message: string,
        source: string,
        line: number,
        column: number,
        error: Error,
      ) => void
    )?.(error.message, "http://localhost/index.js", 1, 1, error);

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
