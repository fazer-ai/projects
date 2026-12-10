import { describe, expect, test } from "bun:test";
import {
  type InstallMethod,
  type PlatformInfo,
  resolveInstallMethod,
} from "@/client/lib/pwa";

const UA = {
  iPhoneSafari:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  iPhoneChrome:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
  // NOTE: iPadOS asks for the desktop site by default and sends a Mac user agent.
  iPadDesktopMode:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  macSafari17:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
  macSafari16:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Safari/605.1.15",
  macChrome:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
  macFirefox:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:140.0) Gecko/20100101 Firefox/140.0",
  androidChrome:
    "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
};

const info = (overrides: Partial<PlatformInfo>): PlatformInfo => ({
  userAgent: UA.macChrome,
  maxTouchPoints: 0,
  standalone: false,
  hasInstallPrompt: false,
  ...overrides,
});

describe("resolveInstallMethod", () => {
  test.each([
    [
      "iPhone Safari",
      info({ userAgent: UA.iPhoneSafari, maxTouchPoints: 5 }),
      "ios",
    ],
    [
      "iPhone Chrome",
      info({ userAgent: UA.iPhoneChrome, maxTouchPoints: 5 }),
      "ios",
    ],
    [
      "iPad in desktop mode",
      info({ userAgent: UA.iPadDesktopMode, maxTouchPoints: 5 }),
      "ios",
    ],
    ["Safari 17 on a Mac", info({ userAgent: UA.macSafari17 }), "safari-mac"],
    [
      "Safari 16 on a Mac (no Add to Dock)",
      info({ userAgent: UA.macSafari16 }),
      null,
    ],
    ["Firefox on a Mac (no install)", info({ userAgent: UA.macFirefox }), null],
    [
      "Chrome before its prompt is ready",
      info({ userAgent: UA.macChrome }),
      null,
    ],
    ["Chrome with its prompt", info({ hasInstallPrompt: true }), "prompt"],
    [
      "Android Chrome with its prompt",
      info({ userAgent: UA.androidChrome, hasInstallPrompt: true }),
      "prompt",
    ],
  ] as [string, PlatformInfo, InstallMethod | null][])(
    "%s",
    (_label, platform, expected) => {
      expect(resolveInstallMethod(platform)).toBe(expected);
    },
  );

  test("offers nothing once running installed", () => {
    for (const userAgent of [UA.iPhoneSafari, UA.macSafari17, UA.macChrome]) {
      expect(
        resolveInstallMethod(
          info({ userAgent, standalone: true, hasInstallPrompt: true }),
        ),
      ).toBeNull();
    }
  });
});

// NOTE: fazer-ai/projects#548. An announced update is the module's, for the whole process, and an
// updater mounted after one shows its toast, as it should in the app; so "shows nothing before an
// update" in ServiceWorkerUpdater.test.tsx passed only when it ran first. The fixtures run in a
// `bun test` process of their own, in the order given; `tests/setup.ts` puts the count back after
// every test.
describe("between tests", () => {
  test("an update a test announced is not announced to the next file", async () => {
    const child = Bun.spawn(
      [
        "bun",
        "test",
        "./tests/fixtures/pwa-update/1-announces.fixture.ts",
        "./tests/fixtures/pwa-update/2-reads.fixture.ts",
      ],
      {
        cwd: new URL("../../../", import.meta.url).pathname,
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
    expect(stdout + stderr).toContain(" 2 pass");
    expect(code).toBe(0);
  });
});
