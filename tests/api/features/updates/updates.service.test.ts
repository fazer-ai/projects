import { describe, expect, spyOn, test } from "bun:test";
import {
  createUpdateChecker,
  getUpdateStatus,
  runningVersion,
  type UpdateCheckerOptions,
} from "@/api/features/updates/updates.service";
import logger from "@/api/lib/logger";
import config from "@/config";

const URL_ = "https://releases.example.com/latest.json";

// NOTE: a fake source and a fake clock: every call is counted and answered from `reply`, which a
// test swaps to take the source down or bring it back.
function setup(overrides: Partial<UpdateCheckerOptions> = {}) {
  let clock = 1_000_000;
  const calls: { url: string; init: RequestInit }[] = [];
  const state: { reply: () => Promise<Response> } = {
    reply: async () =>
      Response.json({
        latestVersion: "1.3.0",
        releaseUrl: "https://example.com/releases/v1.3.0",
      }),
  };
  const checker = createUpdateChecker({
    url: URL_,
    ttlMs: 3_600_000,
    currentVersion: "1.2.0",
    fetch: (url, init) => {
      calls.push({ url, init });
      return state.reply();
    },
    now: () => clock,
    ...overrides,
  });
  return {
    checker,
    calls,
    state,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("createUpdateChecker", () => {
  test("with no URL, the check is off and nothing is requested", async () => {
    const { checker, calls } = setup({ url: "" });
    const first = await checker.get();
    await checker.get();
    expect(calls).toHaveLength(0);
    expect(first).toEqual({
      enabled: false,
      available: false,
      currentVersion: "1.2.0",
      latestVersion: null,
      releaseUrl: null,
    });
  });

  test("a newer version on the source is an update, with its release link", async () => {
    const { checker } = setup();
    expect(await checker.get()).toEqual({
      enabled: true,
      available: true,
      currentVersion: "1.2.0",
      latestVersion: "1.3.0",
      releaseUrl: "https://example.com/releases/v1.3.0",
    });
  });

  // NOTE: the request carries the URL as configured and nothing else: no query, no body, no cookie.
  test("asks the configured URL as is, sending nothing about anyone", async () => {
    const { checker, calls } = setup();
    await checker.get();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_);
    expect(calls[0]?.init.body).toBeUndefined();
    expect(calls[0]?.init.method).toBeUndefined();
    expect(calls[0]?.init.headers).toEqual({ Accept: "application/json" });
  });

  test("the same or an older version is not an update", async () => {
    for (const latestVersion of ["1.2.0", "v1.2.0", "1.1.9", "0.9.0"]) {
      const { checker, state } = setup();
      state.reply = async () => Response.json({ latestVersion });
      expect((await checker.get()).available).toBe(false);
    }
  });

  // NOTE: the repository's 0.0.0 is behind every release: the check is off unless someone set a URL,
  // so a server pointed at a source while on 0.0.0 is told about it.
  test("a server on the repository's 0.0.0 is told about a release", async () => {
    const { checker } = setup({ currentVersion: "0.0.0" });
    expect((await checker.get()).available).toBe(true);
  });

  test("reuses the answer for the TTL, then asks again", async () => {
    const { checker, calls, advance } = setup({ ttlMs: 60_000 });
    await checker.get();
    advance(59_999);
    await checker.get();
    expect(calls).toHaveLength(1);
    advance(1);
    await checker.get();
    expect(calls).toHaveLength(2);
  });

  test("concurrent reads after the TTL share one request", async () => {
    const { checker, calls } = setup();
    await Promise.all([checker.get(), checker.get(), checker.get()]);
    expect(calls).toHaveLength(1);
  });

  test("a source that is down shows no notice, and the next answer after the short retry does", async () => {
    const { checker, calls, state, advance } = setup();
    state.reply = async () => {
      throw new TypeError("fetch failed");
    };
    expect((await checker.get()).available).toBe(false);
    // NOTE: still inside the failure window: no new request.
    advance(4 * 60_000);
    await checker.get();
    expect(calls).toHaveLength(1);
    state.reply = async () => Response.json({ latestVersion: "1.3.0" });
    advance(60_000);
    const back = await checker.get();
    expect(calls).toHaveLength(2);
    expect(back.available).toBe(true);
    expect(back.latestVersion).toBe("1.3.0");
  });

  test("the failure retry never waits longer than a short TTL", async () => {
    const { checker, calls, state, advance } = setup({ ttlMs: 10_000 });
    state.reply = async () => new Response("down", { status: 502 });
    await checker.get();
    advance(10_000);
    await checker.get();
    expect(calls).toHaveLength(2);
  });

  test("a failure after a good answer keeps the notice that was true", async () => {
    const { checker, state, advance } = setup();
    await checker.get();
    state.reply = async () => new Response("down", { status: 503 });
    advance(3_600_000);
    const after = await checker.get();
    expect(after.available).toBe(true);
    expect(after.latestVersion).toBe("1.3.0");
  });

  test("an answer that is not a version is a failure, never a notice", async () => {
    const bodies = [
      "not json",
      "null",
      "[]",
      JSON.stringify({}),
      JSON.stringify({ latestVersion: 2 }),
      JSON.stringify({ latestVersion: "latest" }),
      JSON.stringify({ latestVersion: "1..2" }),
      JSON.stringify({ latestVersion: "1.2.3.4" }),
    ];
    for (const body of bodies) {
      const { checker, state } = setup();
      state.reply = async () => new Response(body);
      const result = await checker.get();
      expect(result.available).toBe(false);
      expect(result.latestVersion).toBeNull();
    }
  });

  test("an oversized answer is not read", async () => {
    const { checker, state } = setup();
    state.reply = async () =>
      new Response(
        JSON.stringify({ latestVersion: "9.0.0", pad: "x".repeat(70_000) }),
      );
    expect((await checker.get()).available).toBe(false);
  });

  // NOTE: a source with no Content-Length that never stops sending: reading is cut at 64 KiB and the
  // stream cancelled, instead of buffering until the server runs out of memory.
  test("a body with no length that keeps coming is cut off, not buffered", async () => {
    const { checker, state } = setup();
    let pulled = 0;
    let cancelled = false;
    state.reply = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(4096).fill(32));
          },
          cancel() {
            cancelled = true;
          },
        }),
      );
    expect((await checker.get()).available).toBe(false);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40);
  });

  // NOTE: a private source may carry its credential in the URL, and Bun puts the full URL in a fetch
  // error. What is logged about a failure is the origin, never the URL nor the error object.
  test("a failure logs the origin and never the URL", async () => {
    const secretUrl = "https://releases.example.com/latest.json?token=s3cr3t";
    const { checker, state } = setup({ url: secretUrl });
    state.reply = async () => {
      throw Object.assign(new TypeError(`fetch failed: ${secretUrl}`), {
        path: secretUrl,
        code: "ConnectionRefused",
      });
    };
    const warn = spyOn(logger, "warn");
    try {
      await checker.get();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain("https://releases.example.com");
      expect(logged).toContain("ConnectionRefused");
      expect(logged).not.toContain("s3cr3t");
    } finally {
      warn.mockRestore();
    }
  });

  test("a release link that is not http(s) is dropped, the version stays", async () => {
    const { checker, state } = setup();
    state.reply = async () =>
      Response.json({
        latestVersion: "1.3.0",
        releaseUrl: "javascript:alert(1)",
      });
    const result = await checker.get();
    expect(result.available).toBe(true);
    expect(result.releaseUrl).toBeNull();
  });
});

// NOTE: fazer-ai/projects#739. This tree is the Cloud (docs/editions.md), which updates its own
// servers: it ships UPDATE_CHECK_URL unset (an empty value, the same as tests/setup.ts pins), and the
// app's own checker then sends nothing at all.
test("with UPDATE_CHECK_URL unset, the app's own checker never asks the network", async () => {
  expect(config.updateCheck.url).toBe("");
  const outbound = spyOn(globalThis, "fetch");
  try {
    const status = await getUpdateStatus();
    await getUpdateStatus();
    expect(status.enabled).toBe(false);
    expect(status.available).toBe(false);
    expect(outbound).not.toHaveBeenCalled();
  } finally {
    outbound.mockRestore();
  }
});

// NOTE: verifier on #744. The banner said "this instance runs v0.0.0" beside an About page saying
// 1.0.0, and announced 1.0.0 to a server that already ran it, because the build's stamp
// (BUN_PUBLIC_APP_VERSION) never reached the comparison.
describe("runningVersion", () => {
  test("the build's stamp wins when it is a release number", () => {
    expect(runningVersion("1.0.0", "0.0.0")).toBe("1.0.0");
    expect(runningVersion(" v1.0.0 ", "0.0.0")).toBe("1.0.0");
  });

  test("a stamp that is no version, or none, leaves package.json's", () => {
    expect(runningVersion("3f2a9c1", "1.2.0")).toBe("1.2.0");
    // NOTE: Codex r4 on #744. A short sha of digits alone is not major 1234567.
    expect(runningVersion("1234567", "1.2.0")).toBe("1.2.0");
    expect(runningVersion("1.2", "1.2.0")).toBe("1.2.0");
    expect(runningVersion("", "v1.2.0")).toBe("1.2.0");
  });

  test("a server stamped 1.0.0 is not told about 1.0.0 nor 0.9.0", async () => {
    for (const latestVersion of ["1.0.0", "v1.0.0", "0.9.0"]) {
      const { checker, state } = setup({
        currentVersion: runningVersion("1.0.0", "0.0.0"),
      });
      state.reply = async () => Response.json({ latestVersion });
      expect((await checker.get()).available).toBe(false);
    }
  });
});

test("a release number given with a v is announced without it", async () => {
  const { checker, state } = setup();
  state.reply = async () => Response.json({ latestVersion: "v1.3.0" });
  expect((await checker.get()).latestVersion).toBe("1.3.0");
});
