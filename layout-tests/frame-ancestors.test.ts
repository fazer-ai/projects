import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { type Subprocess, spawn } from "bun";
import { type Browser, chromium, type Page } from "playwright";
import { deadlineScope, deadlineTest } from "./helpers/deadline";
import { FRAME_COOKIE, FRAME_MARKER } from "./helpers/frame-servers";

// NOTE: FRAME_ANCESTORS in a real browser. The unit test (`tests/api/lib/frame-ancestors.test.ts`)
// pins the header text; this one proves what Chromium does with it. The framed page is served with
// exactly the options `src/app.ts` hands helmet, enforced as in production (the dev server's
// document carries no helmet headers and its CSP is Report-Only, so booting it would prove nothing
// about framing), by `helpers/frame-servers.ts`. Origins, all on this machine:
// - the app, at http://localhost:<port>, allowing the listed parent and the cross-site one;
// - a listed parent, http://localhost:<port>: another origin of the same site, as collab.fazer.ai
//   is to projects.fazer.ai;
// - a parent left out of the list, http://localhost:<port>;
// - a listed parent of ANOTHER site, http://127.0.0.1:<port>, for the session cookie;
// - the same app with FRAME_ANCESTORS unset, framed by a page of its own site.
// Without Chromium the file skips locally and fails in CI, like the layout check.
const browserInstalled = existsSync(chromium.executablePath());
if (!browserInstalled && process.env.CI) {
  throw new Error(
    "Chromium is not installed (bunx playwright install --with-deps chromium). In CI this is a hard failure: a skipped browser check proves nothing.",
  );
}

interface FrameServers {
  listed: string;
  unlisted: string;
  crossSite: string;
  toBare: string;
}

let child: Subprocess | null = null;
let urls: FrameServers;
let browser: Browser;
// NOTE: #1144, the same deadline as layout.test.ts (helpers/deadline.ts): a test that runs out of
// time would otherwise take this browser and the frame servers down with it.
const test = deadlineTest(deadlineScope(() => browser).scope);

async function bootServers(): Promise<FrameServers> {
  child = spawn({
    cmd: ["bun", "layout-tests/helpers/frame-servers.ts"],
    stdout: "pipe",
    stderr: "pipe",
  });
  let output = "";
  return await new Promise<FrameServers>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`servers did not start:\n${output.slice(-2000)}`)),
      30_000,
    );
    const scan = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) {
        output += new TextDecoder().decode(chunk);
        const match = output.match(/FRAME_SERVERS (\{.*\})/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(JSON.parse(match[1]) as FrameServers);
        }
      }
    };
    void scan(child?.stdout as ReadableStream<Uint8Array>);
    void scan(child?.stderr as ReadableStream<Uint8Array>);
  });
}

beforeAll(async () => {
  if (!browserInstalled) return;
  urls = await bootServers();
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  child?.kill();
});

async function framed(
  url: string,
  withSession = false,
): Promise<{ page: Page; text: string; consoleLines: string[] }> {
  const context = await browser.newContext();
  if (withSession) {
    // NOTE: the session cookie as `setAuthCookie` writes it outside production: host-only on the
    // app's host, SameSite=Lax, HttpOnly. A cookie is keyed by host, not port, so it belongs to
    // every localhost origin here.
    await context.addCookies([
      {
        name: FRAME_COOKIE,
        value: "signed",
        domain: "localhost",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
  }
  const page = await context.newPage();
  const consoleLines: string[] = [];
  page.on("console", (message) => consoleLines.push(message.text()));
  await page.goto(url, { waitUntil: "load" });
  const frame = page
    .frames()
    .find((candidate) => candidate !== page.mainFrame());
  const text = frame
    ? await frame
        .evaluate(() => document.body?.textContent ?? "")
        .catch(() => "")
    : "";
  return { page, text, consoleLines };
}

describe.skipIf(!browserInstalled)("FRAME_ANCESTORS in Chromium", () => {
  test("a listed origin frames the app and the app loads in it", async () => {
    const { page, text } = await framed(urls.listed);
    expect(text).toContain(FRAME_MARKER);
    await page.context().close();
  });

  test("an origin left out of the list is blocked by frame-ancestors", async () => {
    const { page, text, consoleLines } = await framed(urls.unlisted);
    expect(text).not.toContain(FRAME_MARKER);
    expect(consoleLines.some((line) => line.includes("frame-ancestors"))).toBe(
      true,
    );
    await page.context().close();
  });

  test("without FRAME_ANCESTORS another origin of the same site is blocked, as before the change", async () => {
    const { page, text } = await framed(urls.toBare);
    expect(text).not.toContain(FRAME_MARKER);
    await page.context().close();
  });

  test("the SameSite=Lax session cookie reaches the frame under a page of the same site, and not under another site", async () => {
    const sameSite = await framed(urls.listed, true);
    expect(sameSite.text).toContain(FRAME_MARKER);
    expect(sameSite.text).toContain("with session");
    await sameSite.page.context().close();

    const otherSite = await framed(urls.crossSite, true);
    expect(otherSite.text).toContain(FRAME_MARKER);
    expect(otherSite.text).toContain("no session");
    await otherSite.page.context().close();
  });
});
