import { afterAll, beforeAll, expect } from "bun:test";
import { type Subprocess, spawn } from "bun";
import { type Browser, type BrowserContext, chromium } from "playwright";
import { deadlineScope, deadlineTest } from "./deadline";

// NOTE: fullstack#794, ported in #1144. Run by layout-tests/deadline.test.ts in a `bun test` of its own, never collected by
// the layout root (no `.test.` in the name). Four tests run out of time: one with a Playwright
// call pending in the shared browser, one in a browser it launched itself, one with no budget of
// its own (#1144), and one awaiting something no close reaches (a poll that never ends). The last test checks that the shared
// browser, the context opened before them and a process spawned in `beforeAll` (the layout
// servers' stand-in) are still alive. Bun's own timeout would have killed the browser and the process.
const DEADLINE_MS = 2_000;
// NOTE: room for launching a browser on a loaded machine.
const LAUNCH_DEADLINE_MS = 10_000;

let browser: Browser;
let kept: BrowserContext;
let launched: Browser | undefined;
let server: Subprocess;
beforeAll(async () => {
  browser = await chromium.launch();
  kept = await browser.newContext();
  server = spawn(["sleep", "120"], { stdout: "ignore", stderr: "ignore" });
});
afterAll(async () => {
  server?.kill();
  await browser?.close();
});

const { scope, owns } = deadlineScope(() => browser);
const test = deadlineTest(scope);

test(
  "a call pending in the shared browser",
  async () => {
    const context = await browser.newContext();
    await browser.newContext();
    const page = await context.newPage();
    await page.setContent("<p>nothing</p>");
    await page.waitForSelector("#never", { timeout: 0 });
  },
  DEADLINE_MS,
);

test(
  "a call pending in a browser the test launched",
  async () => {
    const own = await owns(chromium.launch());
    launched = own;
    const page = await own.newPage();
    await page.setContent("<p>nothing</p>");
    await page.waitForSelector("#never", { timeout: 0 });
  },
  LAUNCH_DEADLINE_MS,
);

// NOTE: #1144. No budget of its own, so the deadline is the 30 s the `test:layout` script gives.
test("a call with no budget of its own", async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent("<p>nothing</p>");
  await page.waitForSelector("#never", { timeout: 0 });
});

test(
  "a wait no close reaches",
  async () => {
    await new Promise(() => {});
  },
  DEADLINE_MS,
);

test("after", async () => {
  expect(server.exitCode ?? server.signalCode ?? "alive").toBe("alive");
  expect(browser.isConnected()).toBe(true);
  expect(launched?.isConnected()).toBe(false);
  expect(browser.contexts()).toEqual([kept]);
  const page = await kept.newPage();
  await page.setContent("<p id=shown>shown</p>");
  expect(await page.locator("#shown").textContent()).toBe("shown");
});
