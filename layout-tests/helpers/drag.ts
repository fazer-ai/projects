import type { BrowserContext, Locator, Page } from "playwright";

export interface Point {
  x: number;
  y: number;
}

export async function centerOf(locator: Locator): Promise<Point> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("the element to drag is not laid out");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// NOTE: a real pointer drag: press, a path of small moves (dnd-kit reads each move, a jump straight
// to the target skips the columns in between) and a release after the board has settled.
export async function mouseDrag(
  page: Page,
  from: Point,
  to: Point,
  steps = 24,
): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let step = 1; step <= steps; step++) {
    await page.mouse.move(
      from.x + ((to.x - from.x) * step) / steps,
      from.y + ((to.y - from.y) * step) / steps,
    );
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(250);
  await page.mouse.up();
}

// NOTE: a finger, through the DevTools protocol: Playwright's `touchscreen` only taps. `holdMs` is
// how long the finger rests before it moves, which is what tells a pick-up from a swipe.
export async function touchDrag(
  context: BrowserContext,
  page: Page,
  from: Point,
  to: Point,
  holdMs: number,
  steps = 20,
): Promise<void> {
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: from.x, y: from.y }],
    });
    await page.waitForTimeout(holdMs);
    for (let step = 1; step <= steps; step++) {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          {
            x: from.x + ((to.x - from.x) * step) / steps,
            y: from.y + ((to.y - from.y) * step) / steps,
          },
        ],
      });
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(250);
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await cdp.detach();
  }
}

// NOTE: resolves once the page has had no request in flight for `quietMs`. `waitForLoadState
// ("networkidle")` does not do this in an app that navigates without loading: it answers at once,
// the state having been reached by the first load. A test that ends with reads still running (a
// panel opening reads, and a first read may write the personal project) leaves them to meet the
// next test's TRUNCATE, which deadlocks.
export function trackRequests(page: Page): () => Promise<void> {
  let inFlight = 0;
  page.on("request", () => {
    inFlight++;
  });
  const done = () => {
    inFlight = Math.max(0, inFlight - 1);
  };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return async (quietMs = 500, timeoutMs = 10_000) => {
    let quietSince: number | null = null;
    for (let waited = 0; waited < timeoutMs; waited += 50) {
      if (inFlight === 0) {
        quietSince ??= waited;
        if (waited - quietSince >= quietMs) return;
      } else {
        quietSince = null;
      }
      await page.waitForTimeout(50);
    }
  };
}
