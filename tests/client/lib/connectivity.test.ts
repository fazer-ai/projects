/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  isNetworkFailing,
  onReconnect,
  onReconnectPaced,
  reportingFetch,
  reportNetworkFailure,
  reportResponse,
} from "@/client/lib/connectivity";

const realFetch = globalThis.fetch;

function stubFetch(impl: () => Promise<Response>) {
  globalThis.fetch = Object.assign(mock(impl), {
    preconnect: realFetch.preconnect,
  });
}

describe("reportingFetch", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
    reportResponse();
  });

  test("a request that never got a response marks the connection as failing", async () => {
    stubFetch(async () => {
      throw new TypeError("Load failed");
    });
    await expect(reportingFetch("/api/x")).rejects.toThrow("Load failed");
    expect(isNetworkFailing()).toBe(true);
  });

  // NOTE: the server answered, so the connection works; "server down" is the screen's call, made
  // from the status, never "no connection".
  test("an error status still counts as a working connection", async () => {
    stubFetch(async () => {
      throw new TypeError("Load failed");
    });
    await reportingFetch("/api/x").catch(() => undefined);
    stubFetch(async () => new Response("down", { status: 503 }));
    const response = await reportingFetch("/api/x");
    expect(response.status).toBe(503);
    expect(isNetworkFailing()).toBe(false);
  });

  test("an aborted request says nothing about the network", async () => {
    stubFetch(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    await reportingFetch("/api/x").catch(() => undefined);
    expect(isNetworkFailing()).toBe(false);
  });

  // NOTE: an app sitting on the connection screen may send nothing else, so the state has to clear
  // through its own probe once the network is back.
  test("clears on its own when the probe gets through", async () => {
    stubFetch(async () => {
      throw new TypeError("Load failed");
    });
    await reportingFetch("/api/x").catch(() => undefined);
    expect(isNetworkFailing()).toBe(true);
    stubFetch(async () => new Response("{}", { status: 200 }));
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((settle) => setTimeout(settle, 0));
    expect(isNetworkFailing()).toBe(false);
  });
});

// NOTE: Codex r9 on #437.
describe("onReconnect", () => {
  test("tells once when requests get through again after failing, and not otherwise", () => {
    let told = 0;
    const stop = onReconnect(() => {
      told += 1;
    });
    reportResponse();
    expect(told).toBe(0);
    reportNetworkFailure();
    reportResponse();
    reportResponse();
    expect(told).toBe(1);
    stop();
  });
});

// NOTE: Codex r16 on #437. A read failing beside one that answers flips the state over and over:
// a paced listener rereads once per window.
describe("onReconnectPaced", () => {
  test("runs once while the connection flips within its window", () => {
    let told = 0;
    const stop = onReconnectPaced(() => {
      told += 1;
    }, 60_000);
    for (let i = 0; i < 5; i++) {
      reportNetworkFailure();
      reportResponse();
    }
    expect(told).toBe(1);
    stop();
  });

  // NOTE: Codex r18 on #437.
  test("a reconnect held inside the window runs once the window ends", async () => {
    let told = 0;
    const stop = onReconnectPaced(() => {
      told += 1;
    }, 50);
    for (let i = 0; i < 3; i++) {
      reportNetworkFailure();
      reportResponse();
    }
    expect(told).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(told).toBe(2);
    stop();
  });
});

// NOTE: fazer-ai/projects#548. Whether requests fail is the module's, for the whole process, so a
// test whose last request got no answer (a move that fails with "Failed to fetch", its reread
// held) left the next test failing: that test's first answer then told every reconnect listener,
// and the board read its statuses twice on seed 424242. The fixtures run in a `bun test` process of
// their own, in the order given; `tests/setup.ts` puts the connection back after every test,
// without telling the reconnect listeners, since nothing reconnected.
describe("between tests", () => {
  test("a test left failing hands the next file a working connection, and reconnects nothing", async () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "./tests/fixtures/connectivity/1-fails.fixture.ts",
        "./tests/fixtures/connectivity/2-reads.fixture.ts",
      ],
      {
        cwd: root,
        env: { ...process.env, TEST_DATABASE_URL: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const output = stdout + stderr;
    expect(output).toContain(" 2 pass");
    expect(output).not.toContain("RECONNECTED_BY_THE_RESET");
    expect(code).toBe(0);
  });

  // NOTE: fazer-ai/projects#606. The reset after a test does not end the requests it left out. One
  // of them failing during the next test (seen: a TasksLiveProvider's counters read, 4 times in one
  // seeded run of tests/client) made that test's connection fail, and its first answer then
  // reconnected every live view, a full reread the test never asked for: the attachments-live test
  // counted a second counters read. A leftover tells the connection nothing, either way.
  test("a request left out by an earlier test fails or answers without touching the next one", async () => {
    const root = new URL("../../../", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "./tests/fixtures/connectivity/3-leaves-a-request.fixture.ts",
        "./tests/fixtures/connectivity/4-gets-a-leftover.fixture.ts",
      ],
      {
        cwd: root,
        env: { ...process.env, TEST_DATABASE_URL: "" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const output = stdout + stderr;
    expect(output).toContain(" 2 pass");
    expect(output).not.toContain("RECONNECTED_BY_A_LEFTOVER");
    expect(code).toBe(0);
  });
});
