import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { type Browser, chromium, type Page } from "playwright";
import { deadlineScope, deadlineTest } from "./helpers/deadline";
import type { RaisedToast, ToastPageWindow } from "./helpers/toast-entry";

// NOTE: fazer-ai/projects#1417, from the template's own (fullstack#1084). Where a toast's button goes
// is CSS alone (it wraps under the message when both do not fit on one line), so it is proven here, in
// a real layout engine, on the app's own component and styles.
const browserInstalled = existsSync(chromium.executablePath());
let browser: Browser;
const test = deadlineTest(deadlineScope(() => browser).scope);

const ORIGIN = "http://toast.test";
let bundle: { js: string; css: string };
beforeAll(async () => {
  if (!browserInstalled) return;
  const child = spawn({
    cmd: [process.execPath, join(import.meta.dir, "helpers/toast-build.ts")],
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`toast bundle: ${code}\n${err}`);
  bundle = JSON.parse(out);
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

async function openPage(width: number): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html lang="en" data-theme="light"><link rel="stylesheet" href="/app.css"><div id="root"></div><script type="module" src="/app.js"></script>`,
      });
    if (path === "/app.js")
      return route.fulfill({
        contentType: "text/javascript",
        body: bundle.js,
      });
    if (path === "/app.css")
      return route.fulfill({ contentType: "text/css", body: bundle.css });
    return route.abort();
  });
  await page.goto(ORIGIN);
  await page.waitForFunction(() => "raise" in window);
  return page;
}

async function raise(page: Page, toast: RaisedToast): Promise<void> {
  await page.evaluate(
    (raised) => (window as unknown as ToastPageWindow).raise(raised),
    toast,
  );
  // NOTE: past the slide in, whose transform would move every box.
  await page.waitForFunction(() =>
    [...document.querySelectorAll("ol > li")].every(
      (card) => card.getAnimations().length === 0,
    ),
  );
}

// NOTE: the last toast raised. `lines` are the boxes of the message's text, one per line, and `text`
// is the box of message and description together.
const measure = (page: Page) =>
  page.evaluate(() => {
    const box = (r: DOMRect) => ({
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      center: (r.top + r.bottom) / 2,
    });
    const card = [...document.querySelectorAll("ol > li")].at(
      -1,
    ) as HTMLElement;
    const buttons = [...card.querySelectorAll("button")];
    const dismiss = buttons.pop() as HTMLElement;
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    const firstText = walker.nextNode() as Text;
    const range = document.createRange();
    range.selectNodeContents(firstText);
    const whole = (firstText.parentElement as Element).parentElement as Element;
    return {
      card: box(card.getBoundingClientRect()),
      icon: box((card.querySelector("svg") as Element).getBoundingClientRect()),
      text: box(whole.getBoundingClientRect()),
      lines: [...range.getClientRects()].map(box),
      action: buttons[0] ? box(buttons[0].getBoundingClientRect()) : null,
      dismiss: box(dismiss.getBoundingClientRect()),
    };
  });

const LONG =
  "Could not move the card to the other column because the server did not answer in time.";

describe.skipIf(!browserInstalled)("the toast's layout", () => {
  test("a short message keeps its button beside it, everything on one center line", async () => {
    const page = await openPage(1280);
    await raise(page, { message: "Report discarded", label: "Undo" });
    const { card, icon, lines, action, dismiss } = await measure(page);
    await page.close();
    expect(card.right - card.left).toBeCloseTo(384, 0);
    expect(lines).toHaveLength(1);
    expect(action?.left).toBeGreaterThan(lines[0]?.right ?? Infinity);
    for (const part of [icon, action, dismiss])
      expect(
        Math.abs((part?.center ?? 0) - (lines[0]?.center ?? 0)),
      ).toBeLessThan(1.5);
  });

  // NOTE: 430 and 440 px are the widest phones in portrait.
  for (const [width, expected] of [
    [360, 328],
    [440, 408],
    [1280, 384],
  ] as const) {
    test(`the card is ${expected} px wide at ${width}px, 16 px from the edge`, async () => {
      const page = await openPage(width);
      await raise(page, { message: "Report discarded" });
      const { card } = await measure(page);
      await page.close();
      expect(card.right).toBe(width - 16);
      expect(card.right - card.left).toBe(expected);
    });
  }

  for (const width of [360, 1280]) {
    test(`a long message keeps its whole width, with the button under it, at ${width}px`, async () => {
      const page = await openPage(width);
      await raise(page, { message: LONG });
      const plain = await measure(page);
      await raise(page, { message: `${LONG} `, label: "Report problem" });
      const { icon, lines, action, dismiss } = await measure(page);
      await page.close();
      const [first] = lines;
      const last = lines.at(-1);
      if (!first || !last || !action) throw new Error("nothing measured");
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.length).toBe(plain.lines.length);
      expect(action.top).toBeGreaterThanOrEqual(last.bottom);
      expect(Math.abs(action.left - first.left)).toBeLessThan(1.5);
      expect(Math.abs(icon.center - first.center)).toBeLessThan(1.5);
      expect(Math.abs(dismiss.center - first.center)).toBeLessThan(1.5);
    });

    test(`a message with its own line breaks has the button under its last line, at ${width}px`, async () => {
      const page = await openPage(width);
      for (const toast of [
        { message: "Line one\nLine two\nLine three" },
        { message: "Not saved", description: "Line one\nLine two" },
      ]) {
        await raise(page, { ...toast, label: "Undo" });
        const { text, action } = await measure(page);
        expect(action?.top).toBeGreaterThanOrEqual(text.bottom);
        expect(Math.abs((action?.left ?? 0) - text.left)).toBeLessThan(1.5);
      }
      await page.close();
    });

    test(`a word with no break wraps inside the card, at ${width}px`, async () => {
      const page = await openPage(width);
      await raise(page, { message: "x".repeat(120), label: "Undo" });
      const { card, lines, action, dismiss } = await measure(page);
      await page.close();
      expect(lines.length).toBeGreaterThan(1);
      for (const part of [...lines, action, dismiss])
        expect(part?.right).toBeLessThanOrEqual(card.right);
    });
  }

  test("only a primary action is filled", async () => {
    const page = await openPage(1280);
    const fill = (label: string) =>
      page
        .getByRole("button", { name: label })
        .evaluate((button) => getComputedStyle(button).backgroundColor);
    await raise(page, { message: "One", label: "Undo" });
    await raise(page, { message: "Two", label: "Reload", variant: "primary" });
    const accent = await page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.background = "var(--color-accent-solid)";
      document.body.append(probe);
      return getComputedStyle(probe).backgroundColor;
    });
    const fills = { quiet: await fill("Undo"), primary: await fill("Reload") };
    await page.close();
    expect(fills.primary).toBe(accent);
    expect(fills.quiet).not.toBe(accent);
  });

  // NOTE: Radix keeps the button on screen and clickable while the toast slides out.
  test("a second click while the toast leaves does not run the action again", async () => {
    const page = await openPage(1280);
    await raise(page, { message: "Report discarded", label: "Undo" });
    const leaving = await page
      .getByRole("button", { name: "Undo" })
      .evaluate(async (button) => {
        (button as HTMLElement).click();
        await new Promise((done) => requestAnimationFrame(done));
        const connected = button.isConnected;
        (button as HTMLElement).click();
        return connected;
      });
    const runs = await page.evaluate(
      () => (window as unknown as ToastPageWindow).runs.Undo,
    );
    await page.close();
    expect(leaving).toBe(true);
    expect(runs).toBe(1);
  });
});
